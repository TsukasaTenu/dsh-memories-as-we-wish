import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../lib/db.js'
import {
  FACT_STATEMENT_MAX, factSegments, findQuoteSeq, insertFact, migrateFactsV2,
  normalizeFact, parseFactsResponse, recognizeFacts, extractAllFacts,
  factsBackfillPass, factBacklog, factRetryKey, factRetryState,
} from '../lib/facts.js'
import { applyScene } from '../lib/extract.js'
import { migrate } from '../lib/store.js'

async function withDb(fn) {
  const handle = openDb(':memory:')
  try { migrate(handle.db); return await fn(handle) } finally { handle.close() }
}

function seedOne(handle) {
  const db = handle.db
  db.prepare('INSERT INTO messages(seq,session_id,role,time,text) VALUES(?,?,?,?,?)')
    .run(650017544, 's1', 'assistant', 1_700_000_000_000, '对方说以前养过一只兔子，名字真的叫雪球。')
  db.prepare(`INSERT INTO episodes_v2(session_id,start_seq,end_seq,start_at,end_at,title,body,quote,quote_seq)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    's1', 650017544, 650017544, 1_700_000_000_000, 1_700_000_000_000,
    '对方养过兔子', '对方说以前养过一只兔子，名字真的叫雪球。', '对方说以前养过一只兔子，名字真的叫雪球。', 650017544,
  )
  db.prepare(`INSERT INTO episode_aggregates(session_id,start_seq,end_seq,title,summary,quote,kind,first,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    's1', 650017544, 650017544, '对方养过兔子', '对方说过养过一只叫雪球的兔子。',
    '对方说以前养过一只兔子，名字真的叫雪球。', 'fact', 0, 1_700_000_000_000,
  )
  return db
}

function seedTwoFactSegments(handle) {
  const db = seedOne(handle)
  db.prepare('INSERT INTO messages(seq,session_id,role,time,text) VALUES(?,?,?,?,?)')
    .run(650017545, 's1', 'assistant', 1_700_000_001_000, '对方说住在海边。')
  db.prepare(`INSERT INTO episodes_v2(session_id,start_seq,end_seq,start_at,end_at,title,body,quote,quote_seq)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    's1', 650017545, 650017545, 1_700_000_001_000, 1_700_000_001_000,
    '对方住在海边', '对方说住在海边。', '对方说住在海边。', 650017545,
  )
  db.prepare(`INSERT INTO episode_aggregates(session_id,start_seq,end_seq,title,summary,quote,kind,first,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(
    's1', 650017545, 650017545, '对方住在海边', '对方住在海边。',
    '对方说住在海边。', 'fact', 0, 1_700_000_001_000,
  )
  return db
}

function fakeLlm(outputs) {
  let i = 0
  return {
    calls: 0,
    stream() {
      this.calls++
      const value = outputs[Math.min(i++, outputs.length - 1)]
      return (async function* () {
        yield { type: 'text-delta', text: value }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

test('parse facts response supports facts array and array root', () => {
  assert.deepEqual(parseFactsResponse('{"facts":[{"subject":"对方"}]}'), [{ subject: '对方' }])
  assert.deepEqual(parseFactsResponse('[{"subject":"我"}]'), [{ subject: '我' }])
  assert.equal(parseFactsResponse('not json'), null)
})

test('normalizeFact rejects invalid subject or overlong statement', () => {
  assert.equal(normalizeFact({ subject: '他', predicate: '养过', object: '兔子', statement: '他养过兔子', quote: '兔子' }), null)
  assert.equal(normalizeFact({ subject: '对方', predicate: '养过', object: '兔子', statement: 'x'.repeat(FACT_STATEMENT_MAX + 1), quote: '兔子' }), null)
  assert.equal(normalizeFact({ subject: '对方', predicate: '养过', object: '兔子', statement: '对方养过兔子', quote: '兔子' }).object, '兔子')
})

test('findQuoteSeq only accepts a quote contained verbatim in a message', async () => await withDb((handle) => {
  seedOne(handle)
  const segment = factSegments(handle.db)[0]
  assert.equal(findQuoteSeq(handle.db, segment, '名字真的叫雪球'), 650017544)
  assert.equal(findQuoteSeq(handle.db, segment, '名字叫雪球'), null)
}))

test('extract facts from fact segment and store verified quote', async () => await withDb(async (handle) => {
  seedOne(handle)
  const llm = fakeLlm([JSON.stringify({ facts: [{
    subject: '对方', predicate: '养过', object: '兔子雪球',
    statement: '对方养过一只叫雪球的兔子',
    quote: '名字真的叫雪球',
  }] })])
  const events = []
  const r = await extractAllFacts(handle.db, llm, { journal: (kind, detail) => events.push([kind, detail]) })
  assert.equal(r.facts, 1)
  const row = handle.db.prepare('SELECT * FROM facts').get()
  assert.equal(row.subject, '对方')
  assert.equal(row.source_seq, 650017544)
  assert.equal(row.quote_text, '名字真的叫雪球')
  assert.equal(row.version, 1)
  assert.ok(events.some(([kind]) => kind === 'fact-extract-done'))
}))

test('extract rejects a quote that is not verbatim in the source message', async () => await withDb(async (handle) => {
  seedOne(handle)
  handle.db.prepare('UPDATE episode_aggregates SET quote = ?').run('并不存在于原文的引语')
  handle.db.prepare('UPDATE episodes_v2 SET quote = ?').run('也不存在于原文')
  const llm = fakeLlm([JSON.stringify({ facts: [{
    subject: '对方', predicate: '养过', object: '兔子', statement: '对方养过兔子', quote: '完全编的引语',
  }] })])
  const r = await extractAllFacts(handle.db, llm)
  assert.equal(r.facts, 0)
  assert.equal(r.rejected, 1)
  assert.equal(handle.db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, 0)
}))

test('invalid JSON is retried once, then a valid response is accepted', async () => await withDb(async (handle) => {
  seedOne(handle)
  const llm = fakeLlm([
    'not json',
    JSON.stringify({ facts: [{
      subject: '对方', predicate: '养过', object: '兔子', statement: '对方养过兔子',
      quote: '名字真的叫雪球',
    }] }),
  ])
  const r = await extractAllFacts(handle.db, llm)
  assert.equal(r.facts, 1)
  assert.equal(llm.calls, 2)
}))

test('both invalid JSON writes fact-extract-failed journal and skips', async () => await withDb(async (handle) => {
  seedOne(handle)
  const events = []
  const llm = fakeLlm(['not json', 'still not json'])
  const r = await extractAllFacts(handle.db, llm, { journal: (kind, detail) => events.push([kind, detail]) })
  assert.equal(r.failed, 1)
  assert.equal(r.facts, 0)
  assert.ok(events.some(([kind, detail]) => kind === 'fact-extract-failed' && detail.startSeq === 650017544))
}))

test('old facts rows are readable with default version 1', async () => await withDb((handle) => {
  handle.db.prepare(`INSERT INTO facts(subject,category,attribute,value,valid_from,status,source_seq,quote_text)
    VALUES('对方','person','api_provider','继续使用DeepSeek',1700000000000,'active',650017544,'继续使用DeepSeek')`).run()
  const row = handle.db.prepare('SELECT * FROM facts').get()
  assert.equal(row.version, 1)
  assert.equal(recognizeFacts(handle.db, {}), '- 2023-11-15 · 对方 · api_provider：继续使用DeepSeek · 第1版 · 自 2023-11-15 · #650017544「继续使用DeepSeek」')
}))

test('same fact is NOOP and does not add a second row', async () => await withDb((handle) => {
  const db = handle.db
  const a = insertFact(db, { subject: '对方', predicate: '养过', object: '兔子', quote: '兔子', quoteSeq: 1 })
  const b = insertFact(db, { subject: '对方', predicate: '养过', object: '兔子', quote: '兔子', quoteSeq: 1 })
  assert.equal(a.action, 'ADD')
  assert.equal(b.action, 'NOOP')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, 1)
}))

test('single cardinality UPDATE supersedes old row and points superseded_by', async () => await withDb((handle) => {
  const db = handle.db
  const a = insertFact(db, { subject: '对方', predicate: '用', object: 'DeepSeek', quote: '以前用 DeepSeek', quoteSeq: 1, validFrom: 1_700_000_000_000 })
  const b = insertFact(db, { subject: '对方', predicate: '用', object: 'Claude', quote: '现在用 Claude', quoteSeq: 2, validFrom: 1_700_100_000_000 })
  assert.equal(a.version, 1)
  assert.equal(b.version, 2)
  const old = db.prepare('SELECT * FROM facts WHERE id = ?').get(a.id)
  assert.equal(old.status, 'superseded')
  assert.ok(old.valid_to > 0)
  assert.equal(old.superseded_by, b.id)
  const hist = db.prepare('SELECT * FROM fact_history WHERE fact_id = ?').all(a.id)
  assert.equal(hist.length, 1)
  assert.equal(hist[0].version, 1)
}))

test('unknown cardinality inserts conflicts and does not write a fact', async () => await withDb((handle) => {
  const db = handle.db
  insertFact(db, { subject: '对方', predicate: '住在', object: 'A城', quote: 'A城', quoteSeq: 1 })
  const r = insertFact(db, { subject: '对方', predicate: '住在', object: 'B城', quote: 'B城', quoteSeq: 2, cardinality: 'conflict' })
  assert.equal(r.action, 'CONFLICT')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conflicts WHERE status='open'").get().n, 1)
}))

test('many updates preserve every intermediate snapshot and history view', async () => await withDb((handle) => {
  const db = handle.db
  let first = null
  let last = null
  for (let i = 1; i <= 10; i++) {
    last = insertFact(db, { subject: '我', predicate: '住在', object: `城${i}`, quote: `现在住在城${i}`, quoteSeq: i })
    if (i === 1) first = last
    assert.equal(last.version, i)
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fact_history').get().n, 9)
  assert.match(recognizeFacts(db, { history: first.id }), /v1 · \d{4}-\d{2}-\d{2} · 住在：城1/)
}))

test('facts_v2 is migrated into facts and dropped', async () => await withDb((handle) => {
  const db = handle.db
  db.exec(`CREATE TABLE facts_v2(
    id INTEGER PRIMARY KEY, subject TEXT, predicate TEXT, object TEXT, statement TEXT,
    quote_seq INTEGER, quote TEXT, day TEXT, status TEXT, conflict_group INTEGER,
    created_at INTEGER, updated_at INTEGER, version INTEGER, valid_from INTEGER, valid_to INTEGER,
    superseded_by INTEGER
  )`)
  db.prepare('INSERT INTO facts_v2(subject,predicate,object,quote_seq,quote,status,version) VALUES(?,?,?,?,?,?,?)')
    .run('对方', '养过', '兔子雪球', 10, '雪球', 'active', 2)
  const events = []
  const moved = migrateFactsV2(db, { journal: (kind, detail) => events.push([kind, detail]) })
  assert.equal(moved, 1)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='facts_v2'").get().n, 0)
  assert.equal(db.prepare('SELECT * FROM facts').get().version, 2)
  assert.ok(events.some(([kind, detail]) => kind === 'facts-v2-migrated' && detail.rows === 1))
}))

test('recognize filters by query/subject and has empty state', async () => await withDb((handle) => {
  const db = handle.db
  assert.equal(recognizeFacts(db, {}), '（没有确认过的事实）')
  insertFact(db, { subject: '对方', predicate: '养过', object: '兔子', quote: '兔子', quoteSeq: 1 })
  insertFact(db, { subject: '我', predicate: '喜欢', object: '星空', quote: '星空', quoteSeq: 2 })
  assert.match(recognizeFacts(db, { query: '兔子' }), /对方 · 养过：兔子/)
  assert.doesNotMatch(recognizeFacts(db, { query: '兔子' }), /我喜欢星空/)
  assert.match(recognizeFacts(db, { subject: '我' }), /我 · 喜欢：星空/)
  assert.equal(recognizeFacts(db, { query: '不存在' }), '（没有确认过的事实）')
}))

test('factsBackfillPass processes at most limit and journals facts-backfill, then goes idle', async () => await withDb(async (handle) => {
  seedTwoFactSegments(handle)
  const llm = fakeLlm([
    JSON.stringify({ facts: [{ subject: '对方', predicate: '养过', object: '兔子雪球', statement: '对方养过兔子', quote: '名字真的叫雪球' }] }),
    JSON.stringify({ facts: [{ subject: '对方', predicate: '住在', object: '海边', statement: '对方住在海边', quote: '住在海边' }] }),
  ])
  const events = []
  const first = await factsBackfillPass(handle.db, llm, { limit: 1, journal: (k, d) => events.push([k, d]) })
  assert.equal(first.processed, 1)
  assert.equal(first.facts, 1)
  assert.equal(first.seen, 1)
  assert.equal(llm.calls, 1)
  const backfillEvent = events.find(([kind]) => kind === 'facts-backfill')
  assert.equal(backfillEvent[1].processed, 1)
  assert.equal(backfillEvent[1].seen, 1)

  const second = await factsBackfillPass(handle.db, llm, { limit: 1, journal: (k, d) => events.push([k, d]) })
  assert.equal(second.processed, 1)
  assert.equal(second.seen, 0)
  assert.equal(llm.calls, 2)

  const idle = await factsBackfillPass(handle.db, llm, { limit: 1, journal: (k, d) => events.push([k, d]) })
  assert.equal(idle.skipped, 'idle')
  assert.equal(llm.calls, 2)
  assert.ok(events.some(([kind]) => kind === 'facts-backfill-idle'))
  assert.deepEqual(factBacklog(handle.db), { total: 2, unseen: 0, cooling: 0, parked: 0 })
}))

test('promise segments are included in factSegments and factsBackfillPass', async () => await withDb(async (handle) => {
  seedOne(handle)
  handle.db.prepare("UPDATE episode_aggregates SET kind = 'promise'").run()
  const segments = factSegments(handle.db)
  assert.equal(segments.length, 1)
  const llm = fakeLlm([JSON.stringify({ facts: [{
    subject: '对方', predicate: '约定', object: '下周继续', statement: '对方说好下周继续',
    quote: '名字真的叫雪球',
  }] })])
  const events = []
  const r = await factsBackfillPass(handle.db, llm, { limit: 1, journal: (k, d) => events.push([k, d]) })
  assert.equal(r.processed, 1)
  assert.equal(r.facts, 1)
  assert.equal(llm.calls, 1)
  assert.ok(events.some(([kind, detail]) => kind === 'facts-backfill' && detail.seen === 0))
}))

test('factsBackfillPass with factsBackfillEnabled=false does not call llm', async () => await withDb(async (handle) => {
  seedOne(handle)
  const llm = fakeLlm([JSON.stringify({ facts: [] })])
  const events = []
  const r = await factsBackfillPass(handle.db, llm, { enabled: false, journal: (k, d) => events.push([k, d]) })
  assert.equal(r.skipped, 'disabled')
  assert.equal(llm.calls, 0)
  assert.equal(events.length, 0)
}))

test('applyScene counts facts and locates missing source_seq from quote', async () => await withDb((handle) => {
  const db = handle.db
  const seq = 700000001
  db.prepare('INSERT INTO messages(seq,session_id,role,time,text) VALUES(?,?,?,?,?)')
    .run(seq, 's2', 'assistant', 1_700_200_000_000, '他说他养过一只叫雪球的兔子。')
  const fact = {
    subject: '对方', category: 'person', attribute: 'pet',
    value: '养过一只叫雪球的兔子', quote: '养过一只叫雪球的兔子',
    source_seq: null, cardinality: 'single',
  }
  const events = []
  const out = applyScene(db, { facts: [fact] }, {
    sessionId: 's2', from: seq, to: seq, journal: (kind, detail) => events.push([kind, detail]), now: 1_700_200_000_000,
  })
  assert.equal(out.facts, 1)
  assert.equal(out.factRejected, 0)
  assert.equal(out.factNoop, 0)
  assert.equal(db.prepare('SELECT source_seq FROM facts WHERE attribute=?').get('pet').source_seq, seq)

  const again = applyScene(db, { facts: [fact] }, {
    sessionId: 's2', from: seq, to: seq, journal: (kind, detail) => events.push([kind, detail]), now: 1_700_200_000_000,
  })
  assert.equal(again.facts, 1)
  assert.equal(again.factNoop, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, 1)
}))

test('a failing fact segment backs off instead of being retried every tick', async () => await withDb(async (handle) => {
  seedOne(handle)
  const llm = fakeLlm(['not json'])
  const t0 = 1_700_000_000_000
  const r1 = await factsBackfillPass(handle.db, llm, { limit: 2, now: t0, journal: () => {} })
  assert.equal(r1.failed, 1)
  assert.equal(llm.calls, 2) // 第一次 + JSON 修复重试
  const state = factRetryState(handle.db, factRetryKey('s1', 650017544, 650017544))
  assert.equal(state.attempts, 1)
  assert.ok(state.nextAt > t0, 'should schedule a future retry')
  const r2 = await factsBackfillPass(handle.db, llm, { limit: 2, now: t0 + 1_000, journal: () => {} })
  assert.equal(r2.skipped, 'idle')
  assert.equal(llm.calls, 2, 'cooling segment must not be retried')
}))

test('a segment that keeps failing is parked after five attempts', async () => await withDb(async (handle) => {
  seedOne(handle)
  const llm = fakeLlm(['not json'])
  let now = 1_700_000_000_000
  for (let i = 0; i < 5; i++) {
    await factsBackfillPass(handle.db, llm, { limit: 2, now, journal: () => {} })
    now += 24 * 3_600_000
  }
  const state = factRetryState(handle.db, factRetryKey('s1', 650017544, 650017544))
  assert.equal(state.parked, true)
  assert.equal(state.attempts, 5)
  const backlog = factBacklog(handle.db, { now })
  assert.equal(backlog.unseen, 0)
  assert.equal(backlog.parked, 1)
  const before = llm.calls
  const r = await factsBackfillPass(handle.db, llm, { limit: 2, now, journal: () => {} })
  assert.equal(r.skipped, 'idle')
  assert.equal(llm.calls, before, 'parked segment must never be retried automatically')
}))

test('six consecutive failures pause facts backfill for a cooldown', async () => await withDb(async (handle) => {
  seedTwoFactSegments(handle)
  const llm = fakeLlm(['not json'])
  let now = 1_700_000_000_000
  for (let i = 0; i < 3; i++) {
    await factsBackfillPass(handle.db, llm, { limit: 2, now, journal: () => {} })
    if (i < 2) now += 24 * 3_600_000
  }
  const until = Number(handle.db.prepare("SELECT value FROM meta WHERE key = 'facts:cooldownUntil'").get()?.value ?? 0)
  assert.ok(until > now, 'cooldown should be set')
  const events = []
  const before = llm.calls
  const r = await factsBackfillPass(handle.db, llm, { limit: 2, now, journal: (k) => events.push(k) })
  assert.equal(r.skipped, 'cooldown')
  assert.ok(events.includes('facts-backfill-cooldown'))
  assert.equal(llm.calls, before, 'cooldown must not call the model')
}))

