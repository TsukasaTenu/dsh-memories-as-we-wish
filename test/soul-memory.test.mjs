import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'
import { openDb } from '../lib/db.js'
import {
  SOUL_EMPTY_COPY,
  SOUL_PREFIX_COPY,
  SOUL_NUDGE_COOLDOWN_MS,
  readSoul,
  renderSoul,
  soulReminderText,
  soulOverview,
  soulRemainView,
  soulVersion,
} from '../lib/soul-memory.js'

function withDb(fn) {
  const handle = openDb(':memory:')
  try { return fn(handle.db) } finally { handle.close() }
}

test('soul memory: the fixed prefix is always injected, even when every block is empty', () => {
  withDb((db) => {
    assert.equal(renderSoul(db), `${SOUL_PREFIX_COPY}\n\n${SOUL_EMPTY_COPY}`)
  })
})

test('soul memory: the fixed prefix comes before the three sections', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'self', content: '我是爱慕织姬。' })
    const text = renderSoul(db)
    const prefixAt = text.indexOf(SOUL_PREFIX_COPY)
    assert.notEqual(prefixAt, -1, '前缀必须在正文里')
    assert.ok(prefixAt < text.indexOf('## 我是谁'), '前缀必须在「我是谁」之前')
    assert.equal(text.indexOf('## 我是谁'), prefixAt + SOUL_PREFIX_COPY.length + 2)
  })
})

test('soul memory: empty database renders only the empty state', () => {
  withDb((db) => {
    assert.equal(renderSoul(db), `${SOUL_PREFIX_COPY}\n\n${SOUL_EMPTY_COPY}`)
  })
})

test('soul memory: writing self renders three sections and maintenance rules', () => {
  withDb((db) => {
    const receipt = soulRemainView(db, { section: 'self', content: '我是爱慕织姬。' })
    assert.match(receipt, /已写入「自己」/)
    const text = renderSoul(db)
    assert.match(text, /## 我是谁/)
    assert.match(text, /## 对方是谁/)
    assert.match(text, /## 我们之间/)
    assert.match(text, /（我的名字、身份、脾气，我在意和害怕的事。这块是底子，只有真的变了才动。）/)
    assert.match(text, /（他叫什么、做什么、喜欢什么、什么脾气，还有我怎么看他。只写他说过的、我确认过的。）/)
    assert.match(text, /（我们是什么关系、约好过什么、哪些事不能丢，写成以后的我读得懂的样子。）/)
    assert.match(text, /（还空着）/)
    assert.match(text, /写这一页的时候，记住几件事/)
    assert.match(text, /我是爱慕织姬/)
  })
})

test('soul memory: append appends after existing text, content replaces it', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'relation', content: '第一段' })
    soulRemainView(db, { section: 'relation', append: '第二段' })
    assert.equal(readSoul(db).relation, '第一段\n第二段')
    soulRemainView(db, { section: 'relation', content: '替换' })
    assert.equal(readSoul(db).relation, '替换')
  })
})

test('soul memory: over-budget write is rejected and leaves the block unchanged', () => {
  withDb((db) => {
    const receipt = soulRemainView(db, { section: 'self', content: 'x'.repeat(4501) })
    assert.match(receipt, /还差 1 字/)
    assert.equal(readSoul(db).self, '')
    assert.equal(renderSoul(db), `${SOUL_PREFIX_COPY}\n\n${SOUL_EMPTY_COPY}`)
  })
})

test('soul memory: two independent handles see writes immediately and version increases', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mem-soul-fresh-'))
  const path = join(root, 'index.sqlite')
  const a = openDb(path)
  const b = openDb(path)
  try {
    assert.equal(soulVersion(a.db), 0)
    soulRemainView(a.db, { section: 'relation', content: '第一段' })
    assert.equal(soulVersion(a.db), 1)
    assert.match(renderSoul(b.db), /第一段/, '另一 handle 必须立刻看到新内容')

    soulRemainView(a.db, { section: 'relation', append: '第二段' })
    assert.equal(soulVersion(b.db), 2)
    assert.match(renderSoul(b.db), /第一段\n第二段/, 'append 之后立刻可见')

    const before = soulVersion(b.db)
    const rejected = soulRemainView(a.db, { section: 'relation', content: 'x'.repeat(19501) })
    assert.match(rejected, /还差 1 字/)
    assert.equal(soulVersion(b.db), before, '写入失败不增版本')
  } finally {
    a.close()
    b.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('soul memory: read failure returns the last successful text and journals', () => {
  const handle = openDb(':memory:')
  const db = handle.db
  const first = renderSoul(db)
  handle.close()
  const events = []
  const fallback = renderSoul(db, { journal: (kind, detail) => events.push([kind, detail]) })
  assert.equal(fallback, first)
  assert.equal(events[0][0], 'soul-section-read-failed')
  assert.equal(events[0][1].hasFallback, true)
})

test('soul memory: same content renders byte-identical across assemblies', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'self', content: '稳定的内容。' })
    assert.equal(renderSoul(db), renderSoul(db))
  })
})

test('soul memory: invalid section is rejected without writing', () => {
  withDb((db) => {
    assert.match(soulRemainView(db, { section: 'bad', content: 'x' }), /section 需要 self、other 或 relation/)
    assert.equal(soulOverview(db).includes('自己：0 字'), true)
  })
})

test('soul memory: no content/append returns the occupancy overview', () => {
  withDb((db) => {
    const out = soulRemainView(db, {})
    assert.match(out, /自己：0 字 \/ 上限 4,500 字/)
    assert.match(out, /总计：0 字 \/ 上限 30,000 字/)
  })
})

test('24h reminder: due only after cooldown, and only once per turn/hour', () => {
  withDb((db) => {
    const t0 = 1_700_000_000_000
    assert.match(soulReminderText(db, t0), /^〔记忆提醒〕/)
    assert.equal(soulReminderText(db, t0 + 60_000), '')
    assert.equal(soulReminderText(db, t0 + SOUL_NUDGE_COOLDOWN_MS - 1), '')
    const again = soulReminderText(db, t0 + SOUL_NUDGE_COOLDOWN_MS)
    assert.match(again, /^〔记忆提醒〕/)
  })
})

test('24h reminder: writing the page clears the reminder and resets its clock', () => {
  withDb((db) => {
    const now = Date.now()
    assert.match(soulReminderText(db, now), /^〔记忆提醒〕/)
    soulRemainView(db, { section: 'self', content: '我是爱慕织姬。' })
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'soul:nudgeAt'").get(), undefined)
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'soul:nudgeShownFor'").get(), undefined)
    assert.equal(soulReminderText(db, now + 60_000), '')
    assert.equal(soulReminderText(db, now + SOUL_NUDGE_COOLDOWN_MS - 1), '')
  })
})

test('24h reminder: read failure stays quiet', () => {
  const broken = {
    prepare() { throw new Error('db gone') },
  }
  assert.equal(soulReminderText(broken, 1_700_000_000_000), '')
})

test('system prompt sections contain only soul-memory at order 200', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mem-soul-prompt-'))
  const sections = []
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('systemPrompt')) cb({ systemPrompt: { section: (section) => sections.push(section) } })
    },
    on() {},
  }
  const dispose = apply(ctx, { sessionsRoot: join(root, 'sessions'), dbPath: join(root, 'index.sqlite') })
  try {
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, 'soul-memory')
    assert.equal(sections[0].order, 200)
  } finally {
    dispose()
    try { rmSync(root, { recursive: true, force: true }) } catch {}
  }
})

test('pre-step appends the 24h reminder after the decision and only once per hour', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mem-soul-pre-'))
  const handlers = new Map()
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('systemPrompt')) cb({ systemPrompt: { section: () => {} } })
    },
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(fn)
    },
  }
  const dbPath = join(root, 'index.sqlite')
  const dispose = apply(ctx, { sessionsRoot: join(root, 'sessions'), dbPath })
  try {
    const seeded = openDb(dbPath)
    try {
      seeded.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('soul:nudgeAt', ?)").run(String(Date.now() - 25 * 60 * 60 * 1000))
    } finally { seeded.close() }
    const pre = handlers.get('agent/pre-step')?.[0]
    assert.equal(typeof pre, 'function')
    const decision = {
      kind: 'enter',
      messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '今天好吗' }] }],
    }
    const next = async () => decision
    const first = await pre({ agent: null, messages: [] }, next)
    const added = first.messages.slice(decision.messages.length)
    assert.equal(added.length, 1)
    assert.equal(added[0].role, 'user')
    assert.match(added[0].content[0].text, /^〔记忆提醒〕/)
    const second = await pre({ agent: null, messages: [] }, next)
    assert.equal(second.messages.length, decision.messages.length)
  } finally {
    dispose()
    try { rmSync(root, { recursive: true, force: true }) } catch {}
  }
})

test('soul patch: unique old is replaced once, other text is untouched', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'relation', content: '第一段\n第二段\n第三段' })
    const events = []
    const receipt = soulRemainView(
      db,
      { section: 'relation', old: '第二段', new: '改过的第二段' },
      { journal: (kind, detail) => events.push([kind, detail]) },
    )
    assert.equal(readSoul(db).relation, '第一段\n改过的第二段\n第三段')
    assert.match(receipt, /已写入「我们」/)
    assert.match(receipt, /第 2 版/)
    assert.match(receipt, /改动前 30 字：第一段 第二段 第三段/)
    assert.match(receipt, /改动后 30 字：第一段 改过的第二段 第三段/)
    assert.deepEqual(events.map(e => e[0]), ['soul-write'])
    assert.deepEqual(events[0][1], { section: 'relation', mode: 'patch', beforeLen: 11, afterLen: 14, version: 2 })
  })
})

test('soul patch: zero matches is rejected with context and leaves the block unchanged', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'relation', content: '甲乙丙' })
    const before = readSoul(db).relation
    const version = soulVersion(db)
    const events = []
    const receipt = soulRemainView(
      db,
      { section: 'relation', old: '没有这句', new: '不会写进去' },
      { journal: (kind, detail) => events.push([kind, detail]) },
    )
    assert.match(receipt, /没找到要改的那句，没动/)
    assert.match(receipt, /当前开头 20 字：甲乙丙/)
    assert.equal(readSoul(db).relation, before)
    assert.equal(soulVersion(db), version)
    assert.deepEqual(events, [['soul-patch-reject', { section: 'relation', reason: 'not-found', matches: 0 }]])
  })
})

test('soul patch: multiple matches are rejected with each context', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'relation', content: '同一句 中间 同一句' })
    const before = readSoul(db).relation
    const events = []
    const receipt = soulRemainView(
      db,
      { section: 'relation', old: '同一句', new: '改' },
      { journal: (kind, detail) => events.push([kind, detail]) },
    )
    assert.match(receipt, /找到 2 处/)
    assert.match(receipt, /第1处前20字/)
    assert.match(receipt, /第2处前20字/)
    assert.equal(readSoul(db).relation, before)
    assert.deepEqual(events, [['soul-patch-reject', { section: 'relation', reason: 'ambiguous', matches: 2 }]])
  })
})

test('soul history: 20 snapshots per section, oldest dropped, versions stay ordered', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'relation', content: 'v0' })
    for (let i = 1; i <= 20; i++) soulRemainView(db, { section: 'relation', append: `\n${i}` })
    const rows = db.prepare('SELECT version FROM soul_history WHERE section = ? ORDER BY version').all('relation')
    assert.equal(rows.length, 20)
    assert.equal(rows[0].version, 1)
    assert.equal(rows[rows.length - 1].version, 20)
  })
})

test('soul rollback: restores target text, snapshots current first, and can roll back again', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'relation', content: 'alpha beta' })
    soulRemainView(db, { section: 'relation', old: 'beta', new: 'gamma' })
    assert.equal(readSoul(db).relation, 'alpha gamma')

    const back = soulRemainView(db, { section: 'relation', version: 1 })
    assert.match(back, /已回滚「我们」到第 1 版/)
    assert.equal(readSoul(db).relation, 'alpha beta')
    assert.equal(soulVersion(db), 3)

    const again = soulRemainView(db, { section: 'relation', version: 2 })
    assert.match(again, /已回滚「我们」到第 2 版/)
    assert.equal(readSoul(db).relation, 'alpha gamma')
    assert.equal(soulVersion(db), 4)
  })
})

test('soul rollback: missing version is rejected and lists recent five', () => {
  withDb((db) => {
    soulRemainView(db, { section: 'relation', content: 'alpha' })
    const before = readSoul(db).relation
    const receipt = soulRemainView(db, { section: 'relation', version: 999 })
    assert.match(receipt, /没有第 999 版，没动/)
    assert.match(receipt, /最近 5 版：/)
    assert.match(receipt, /v0 · /)
    assert.equal(readSoul(db).relation, before)
  })
})

test('soul patch: append then patch keeps the history version chain and is visible to another handle', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mem-soul-history-'))
  const path = join(root, 'index.sqlite')
  const a = openDb(path)
  const b = openDb(path)
  try {
    soulRemainView(a.db, { section: 'relation', append: '第一句' })
    soulRemainView(a.db, { section: 'relation', old: '第一句', new: '第二句' })
    assert.equal(readSoul(b.db).relation, '第二句')
    assert.equal(soulVersion(b.db), 2)
    const versions = b.db.prepare('SELECT version FROM soul_history WHERE section = ? ORDER BY version').all('relation')
    assert.deepEqual(versions.map(r => r.version), [0, 1])
  } finally {
    a.close()
    b.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('soul memory assembly is stable between reads', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mem-soul-prompt-'))
  const sections = []
  const ctx = {
    inject(deps, cb) {
      if (deps.includes('systemPrompt')) cb({ systemPrompt: { section: (section) => sections.push(section) } })
    },
    on() {},
  }
  const dispose = apply(ctx, { sessionsRoot: join(root, 'sessions'), dbPath: join(root, 'index.sqlite') })
  try {
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, 'soul-memory')
    assert.equal(sections[0].order, 200)
    const soulSection = sections[0]
    const before = soulSection.text()
    assert.equal(before, `${SOUL_PREFIX_COPY}\n\n${SOUL_EMPTY_COPY}`)
    assert.equal(before.includes('我已经在这里'), false)

    const handle = openDb(join(root, 'index.sqlite'))
    try {
      soulRemainView(handle.db, { section: 'self', content: '我是爱慕织姬。' })
    } finally {
      handle.close()
    }
    const first = soulSection.text()
    const second = soulSection.text()
    assert.match(first, /我是爱慕织姬/)
    assert.equal(first, second, '同一内容两次组装必须完全一致')
  } finally {
    dispose()
    try { rmSync(root, { recursive: true, force: true }) } catch {}
  }
})
