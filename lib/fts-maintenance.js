// FTS5 维护：统计、重建、优化、一次性修复迁移。
// 外部内容表（content='episodes_v2'）不能用 DELETE；删除必须走 FTS5 的 'delete' 命令。
import { copyFileSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tokenString } from './db.js'

const FTS_TABLES = [
  { name: 'episodes_fts', ddl: `CREATE VIRTUAL TABLE episodes_fts USING fts5(
    tokens, content='episodes_v2', content_rowid='id', tokenize='unicode61')` },
  { name: 'episodes_fts2', ddl: `CREATE VIRTUAL TABLE episodes_fts2 USING fts5(
    title, summary, cues, entities, time_tokens,
    content='episodes_v2', content_rowid='id', tokenize='unicode61')` },
]

function count(db, sql) {
  try { return Number(db.prepare(sql).get()?.n ?? 0) } catch { return 0 }
}

export function ftsStats(db, dbPath = null) {
  const bytes = dbPath ? (() => { try { return statSync(dbPath).size } catch { return 0 } })() : 0
  return {
    bytes,
    episodes: count(db, 'SELECT COUNT(*) AS n FROM episodes_v2'),
    docsize: count(db, 'SELECT COUNT(*) AS n FROM episodes_fts_docsize'),
    idx: count(db, 'SELECT COUNT(*) AS n FROM episodes_fts_idx'),
    docsize2: count(db, 'SELECT COUNT(*) AS n FROM episodes_fts2_docsize'),
    idx2: count(db, 'SELECT COUNT(*) AS n FROM episodes_fts2_idx'),
  }
}

export function ftsNeedsRepair(s) {
  if (!s.episodes) return false
  return s.docsize > s.episodes * 2 || s.idx > s.episodes * 3 ||
    s.docsize2 > s.episodes * 2 || s.idx2 > s.episodes * 3
}

function backupPathFor(dbPath, now = Date.now()) {
  const d = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`
  return join(dirname(dbPath), `${basename(dbPath)}.bak-fts-${stamp}`)
}

export function backupDatabase(db, dbPath, { journal, now = Date.now() } = {}) {
  if (!dbPath || dbPath === ':memory:') throw new Error('fts backup: file database required')
  journal?.('fts-repair-backup', { path: dbPath })
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* best effort */ }
  const backup = backupPathFor(dbPath, now)
  copyFileSync(dbPath, backup)
  return backup
}

/** 按原 DDL 重建两张 FTS，再按 episodes_v2 重灌（rowid=id）。 */
export function rebuildFts(db, { optimize = true } = {}) {
  const stored = new Map(db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name IN ('episodes_fts','episodes_fts2')").all().map(r => [r.name, r.sql]))
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('DROP TABLE IF EXISTS episodes_fts; DROP TABLE IF EXISTS episodes_fts2')
    for (const t of FTS_TABLES) db.exec(stored.get(t.name) || t.ddl)
    const ins1 = db.prepare('INSERT INTO episodes_fts(rowid, tokens) VALUES (?,?)')
    const ins2 = db.prepare('INSERT INTO episodes_fts2(rowid, title, summary, cues, entities, time_tokens) VALUES (?,?,?,?,?,?)')
    const rows = db.prepare('SELECT id, title, body, quote, summary, cues, entities, time_tokens FROM episodes_v2').all()
    for (const r of rows) {
      ins1.run(Number(r.id), tokenString(`${r.body ?? ''}\n${r.quote ?? ''}`))
      ins2.run(Number(r.id), tokenString(r.title ?? ''), tokenString(`${r.summary ?? ''} ${r.quote ?? ''}`),
        tokenString(r.cues ?? ''), tokenString(r.entities ?? ''), tokenString(r.time_tokens ?? ''))
    }
    if (optimize) {
      db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('optimize')")
      db.exec("INSERT INTO episodes_fts2(episodes_fts2) VALUES('optimize')")
    }
    db.exec('COMMIT')
    return rows.length
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* noop */ }
    throw e
  }
}

export function optimizeFtsTables(db) {
  db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('optimize')")
  db.exec("INSERT INTO episodes_fts2(episodes_fts2) VALUES('optimize')")
}

function pragma(db, name) {
  try { return Number(db.prepare(`PRAGMA ${name}`).get()?.[name] ?? 0) } catch { return 0 }
}

/** 文件页统计：删掉的行走 freelist，不 VACUUM 就一直占着磁盘。 */
export function fileStats(db, dbPath = null) {
  const pages = pragma(db, 'page_count')
  const freelist = pragma(db, 'freelist_count')
  const pageSize = pragma(db, 'page_size')
  let bytes = 0
  if (dbPath) { try { bytes = statSync(dbPath).size } catch { bytes = 0 } }
  return {
    bytes, pages, freelist, pageSize,
    freeRatio: pages > 0 ? freelist / pages : 0,
    reclaimableBytes: freelist * pageSize,
  }
}

/** 保留最近的 keep 份、且不超过 maxAgeMs 的备份；更老的删掉，返回删除列表。 */
export function pruneBackups(dbPath, { journal, now = Date.now(), keep = 2, maxAgeMs = 7 * 24 * 3_600_000 } = {}) {
  if (!dbPath || dbPath === ':memory:') return []
  const dir = dirname(dbPath)
  const prefix = `${basename(dbPath)}.bak-fts-`
  let names = []
  try { names = readdirSync(dir).filter(n => n.startsWith(prefix)) } catch { return [] }
  const entries = names.map((name) => {
    const path = join(dir, name)
    let mtime = 0, size = 0
    try { const st = statSync(path); mtime = st.mtimeMs; size = st.size } catch { /* gone */ }
    return { name, path, mtime, size }
  }).sort((a, b) => b.mtime - a.mtime)
  const removed = []
  entries.forEach((entry, index) => {
    const tooOld = now - entry.mtime > maxAgeMs
    if (index < keep && !tooOld) return
    try { unlinkSync(entry.path); removed.push({ path: entry.path, bytes: entry.size }) } catch { /* best effort */ }
  })
  if (removed.length) journal?.('backup-pruned', { removed })
  return removed
}

/**
 * 需要时 VACUUM：默认 freelist ≥ 2000 页或空闲页占比 ≥ 15% 才动手。
 * 顺带 checkpoint、清理旧备份。失败只记账，不抛。
 */
export function vacuumIfNeeded(db, dbPath, {
  journal, now = Date.now(), minFreePages = 2000, minFreeRatio = 0.15, force = false,
} = {}) {
  if (!dbPath || dbPath === ':memory:') return { skipped: 'memory' }
  const before = fileStats(db, dbPath)
  if (!force && before.freelist < minFreePages && before.freeRatio < minFreeRatio) {
    return { skipped: 'not-needed', before }
  }
  journal?.('vacuum-start', { before })
  const startedAt = Date.now()
  try {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* best effort */ }
    db.exec('VACUUM')
    const after = fileStats(db, dbPath)
    const result = {
      vacuumed: true, before, after, ms: Date.now() - startedAt,
      savedBytes: Math.max(0, before.bytes - after.bytes),
    }
    journal?.('vacuum-done', result)
    pruneBackups(dbPath, { journal, now })
    return result
  } catch (e) {
    const error = String(e?.message ?? e)
    journal?.('vacuum-failed', { error, before })
    return { vacuumed: false, error, before }
  }
}

/**
 * 开机一次性修复：meta['fts:repairedAt'] 不存在且索引明显膨胀时，备份->重建->optimize->记账。
 * 失败保留备份并抛错；不写半成品。
 */
export function maybeRepairFts(handleOrDb, dbPath, { journal, now = Date.now(), force = false } = {}) {
  if (!dbPath || dbPath === ':memory:') return { skipped: 'memory' }
  const raw = handleOrDb?.db ?? handleOrDb
  const getMeta = handleOrDb?.getMeta ? (k) => handleOrDb.getMeta(k) : (k) => raw.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value
  const setMeta = handleOrDb?.setMeta ? (k, v) => handleOrDb.setMeta(k, v) : (k, v) => raw.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?,?)').run(k, String(v))
  if (!force && getMeta('fts:repairedAt')) return { skipped: 'already-repaired' }
  const before = ftsStats(raw, dbPath)
  if (!force && !ftsNeedsRepair(before)) return { skipped: 'healthy', before }
  journal?.('fts-repair-start', { before })
  let backup = null
  try {
    backup = backupDatabase(raw, dbPath, { journal, now })
    const rebuilt = rebuildFts(raw)
    const after = ftsStats(raw, dbPath)
    setMeta('fts:repairedAt', now)
    // 重建会留下大量空页；这里顺手收回来，否则 500MB 的库会一直是 500MB。
    const vacuum = vacuumIfNeeded(raw, dbPath, { journal, now, force: true })
    journal?.('fts-repaired', { before, after, backup, rebuilt, vacuum: vacuum.vacuumed ? vacuum.after : null })
    return { repaired: true, before, after, backup, rebuilt, vacuum }
  } catch (e) {
    journal?.('fts-repair-failed', { error: String(e?.message ?? e), before, backup })
    throw e
  }
}
