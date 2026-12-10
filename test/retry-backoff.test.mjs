import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDb } from '../lib/db.js'
import {
  pendingDayMainlines, scheduleDayRetry, dayRetryState, clearDayRetry,
} from '../lib/day-mainline.js'
import {
  pendingMonthThemes, monthHasPendingSegments, scheduleMonthRetry, monthRetryState,
} from '../lib/month-themes.js'
import { migrateAggRetries } from '../index.js'

function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-retry-'))
  const handle = openDb(join(dir, 'index.sqlite'))
  const cleanup = () => {
    try { handle.close() } catch {}
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  const result = fn(handle)
  if (result && typeof result.then === 'function') return result.finally(cleanup)
  cleanup()
  return result
}

function dayAt(day, hour = 12) {
  const pad = (n) => String(n).padStart(2, '0')
  return new Date(`${day}T${pad(hour)}:00:00+08:00`).getTime()
}

function seedDay(handle, day, hour, { aggregate = true, title = `事情${hour}` } = {}) {
  const startSeq = 80000000 + Number(day.replaceAll('-', '')) * 10 + hour
  const sid = `s-${day}-${hour}`
  handle.indexEpisodes(sid, [{
    startSeq, endSeq: startSeq + 1, startAt: dayAt(day, hour), endAt: dayAt(day, hour) + 500,
    title, body: '那天的一段正文。', valuable: true,
  }])
  if (aggregate) {
    handle.putAggregate(sid, startSeq, startSeq + 1, { title, summary: '', cues: [], quote: '', kind: 'feeling', first: false })
  }
  return { sessionId: sid, startSeq }
}

const DAY = '2026-10-11'
const NOW = new Date('2026-12-10T12:00:00+08:00').getTime()

test('日主线失败退避：到期前不再入队，到期后才重试', () => withDb((handle) => {
  seedDay(handle, DAY, 9)
  const [first] = pendingDayMainlines(handle.db, { limit: 3, now: NOW })
  assert.equal(first.day, DAY)

  scheduleDayRetry(handle.db, DAY, { hash: first.hash, reason: 'empty', now: NOW })
  const st = dayRetryState(handle.db, DAY)
  assert.equal(st.attempts, 1)
  assert.equal(st.parked, false)
  assert.equal(st.nextAt, NOW + 10 * 60 * 1000)
  assert.deepEqual(pendingDayMainlines(handle.db, { limit: 3, now: NOW + 60_000 }), [])
  assert.equal(pendingDayMainlines(handle.db, { limit: 3, now: st.nextAt + 1 }).length, 1)

  clearDayRetry(handle.db, DAY)
  assert.equal(dayRetryState(handle.db, DAY), null)
}))

test('日主线第 5 次失败封存，输入不变不再重试；内容变了才解封', () => withDb((handle) => {
  const { sessionId, startSeq } = seedDay(handle, DAY, 9)
  let hash = pendingDayMainlines(handle.db, { limit: 3, now: NOW })[0].hash
  let t = NOW
  for (let i = 0; i < 5; i++) {
    const r = scheduleDayRetry(handle.db, DAY, { hash, reason: 'empty', now: t })
    t += 6 * 60 * 60 * 1000
    if (r.parked) break
  }
  const st = dayRetryState(handle.db, DAY)
  assert.equal(st.parked, true)
  assert.deepEqual(pendingDayMainlines(handle.db, { limit: 3, now: t + 365 * 24 * 3600 * 1000 }), [])

  // 同一天聚合内容变了 → hash 变 → 解封重算。
  handle.putAggregate(sessionId, startSeq, startSeq + 1, { title: '换了一件更重的事', summary: '', cues: [], quote: '', kind: 'promise', first: false })
  const after = pendingDayMainlines(handle.db, { limit: 3, now: t + 365 * 24 * 3600 * 1000 })
  assert.equal(after.length, 1)
  assert.equal(dayRetryState(handle.db, DAY), null)
}))

test('回填门禁：这一天还有没聚合的段时，先不写日主线', () => withDb((handle) => {
  seedDay(handle, DAY, 9, { aggregate: false })
  assert.deepEqual(pendingDayMainlines(handle.db, { limit: 3, now: NOW }), [])
  assert.equal(pendingDayMainlines(handle.db, { limit: 3, now: NOW }).length, 0)

  // 段落地后才入队。
  seedDay(handle, DAY, 9, { aggregate: true })
  assert.equal(pendingDayMainlines(handle.db, { limit: 3, now: NOW }).length, 1)
}))

test('月主题门禁与退避：本月有欠账先不归纳；失败退避到期前不入队', () => withDb((handle) => {
  handle.db.prepare(`INSERT INTO day_mainline(day, text, status, source, input_hash, prompt_ver, updated_at)
    VALUES (?,?,?,?,?,?,?)`).run(`${DAY}`, '那天发生了一件事。', 'ok', 'llm', 'h1', 6, NOW)
  seedDay(handle, DAY, 9, { aggregate: false })
  assert.equal(monthHasPendingSegments(handle.db, '2026-10'), 1)
  assert.deepEqual(pendingMonthThemes(handle.db, { limit: 1, now: NOW }), [])

  seedDay(handle, DAY, 9, { aggregate: true })
  assert.equal(monthHasPendingSegments(handle.db, '2026-10'), 0)
  const [item] = pendingMonthThemes(handle.db, { limit: 1, now: NOW })
  assert.equal(item.month, '2026-10')

  scheduleMonthRetry(handle.db, '2026-10', { hash: item.hash, reason: 'bad-themes', now: NOW })
  assert.equal(monthRetryState(handle.db, '2026-10').attempts, 1)
  assert.deepEqual(pendingMonthThemes(handle.db, { limit: 1, now: NOW + 60_000 }), [])
  assert.equal(pendingMonthThemes(handle.db, { limit: 1, now: NOW + 11 * 60 * 1000 }).length, 1)
}))

test('migrateAggRetries 不再把 no-value 洗回重试', () => withDb((handle) => {
  handle.setMeta('aggSkipped:s1:1:2', 'no-value')
  handle.setMeta('aggSkipped:s1:3:4', 'no-episodes')
  handle.setMeta('aggSkipped:s1:5:6', 'llm-error')
  const r = migrateAggRetries(handle, { now: NOW })
  assert.equal(r.count, 1)
  assert.equal(handle.getMeta('aggSkipped:s1:1:2'), 'no-value')
  assert.equal(handle.getMeta('aggSkipped:s1:5:6') ?? null, null)
  assert.ok(handle.getMeta('aggRetryAt:s1:5:6'))
}))

test('messages_fts 旧 external-content 表迁移后，覆盖写入清掉旧词', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-msgfts-'))
  const file = join(dir, 'index.sqlite')
  try {
    // 先造一个 0.x 时代的老库：external content 表 + 一行消息。
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const raw = new DatabaseSync(file)
    raw.exec(`
      CREATE TABLE messages(seq INTEGER PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, time INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE journal(at INTEGER, kind TEXT, detail TEXT);
      CREATE VIRTUAL TABLE messages_fts USING fts5(tokens, content='messages', content_rowid='seq', tokenize='unicode61');
      INSERT INTO meta VALUES('seq-base','10000000'),('ordinal:s','1'),('ordinal-next','1');
      INSERT INTO messages VALUES(10000001,'s','user',1,'alpha beta');
      INSERT INTO messages_fts(rowid, tokens) VALUES(10000001,'alpha beta');
    `)
    raw.close()

    const handle = openDb(file)
    try {
      const hit = Number(handle.db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'alpha'").get().n)
      assert.equal(hit, 1)
      // 同一 seq 覆盖写入（index-fallback 重扫）不应残留旧词。
      handle.insert({ seq: 1, sessionId: 's', role: 'user', time: 2, text: 'gamma delta' })
      const oldHit = Number(handle.db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'alpha'").get().n)
      const newHit = Number(handle.db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'gamma'").get().n)
      assert.equal(oldHit, 0)
      assert.equal(newHit, 1)
      // 删除也必须真的可用（external-content 时代这里会抛 no such column: T.tokens）。
      handle.removeBySession('s')
      assert.equal(Number(handle.db.prepare("SELECT COUNT(*) n FROM messages_fts WHERE messages_fts MATCH 'gamma'").get().n), 0)
    } finally {
      handle.close()
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
})
