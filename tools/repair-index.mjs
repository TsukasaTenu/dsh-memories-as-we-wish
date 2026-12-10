#!/usr/bin/env node
// 已装用户手动修复索引膨胀：备份 -> 重建两张 episodes FTS -> optimize -> VACUUM -> 冒烟。
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { openDb, tokenString } from '../lib/db.js'
import { backupDatabase, fileStats, ftsStats, optimizeFtsTables, pruneBackups, rebuildFts } from '../lib/fts-maintenance.js'

function parseArgs(argv) {
  const out = {
    db: join(homedir(), '.dsh', 'dsh-memories-as-we-wish', 'index.sqlite'),
    dryRun: false, vacuum: true, resetFactRetries: false, resetRetries: false, stats: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--db') out.db = argv[++i]
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--vacuum') out.vacuum = true
    else if (a === '--no-vacuum') out.vacuum = false
    else if (a === '--reset-fact-retries') out.resetFactRetries = true
    else if (a === '--reset-retries') out.resetRetries = true
    else if (a === '--stats') out.stats = true
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`unknown argument: ${a}`)
  }
  return out
}

function printStats(label, s) {
  console.log(`${label}: bytes=${s.bytes} episodes=${s.episodes} docsize=${s.docsize} idx=${s.idx} docsize2=${s.docsize2} idx2=${s.idx2}`)
}

function printFiles(label, s) {
  console.log(`${label}: bytes=${s.bytes} pages=${s.pages} freelist=${s.freelist} freeRatio=${(s.freeRatio * 100).toFixed(1)}% reclaimable=${s.reclaimableBytes}`)
}

function smoke(db) {
  const rows = db.prepare("SELECT id, body FROM episodes_v2 WHERE length(COALESCE(body,'')) > 0 ORDER BY RANDOM() LIMIT 3").all()
  const results = []
  for (const row of rows) {
    const tokens = tokenString(row.body ?? '').split(' ').filter(t => t.length >= 2).slice(0, 3)
    if (!tokens.length) { results.push({ id: row.id, hit: false, reason: 'no-tokens' }); continue }
    const q = tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')
    try {
      const n = Number(db.prepare('SELECT COUNT(*) AS n FROM episodes_fts WHERE episodes_fts MATCH ?').get(q)?.n ?? 0)
      results.push({ id: row.id, hit: n > 0, tokens: tokens.length })
    } catch (e) {
      results.push({ id: row.id, hit: false, error: String(e?.message ?? e) })
    }
  }
  return results
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log('usage: node tools/repair-index.mjs [--db <path>] [--dry-run] [--no-vacuum] [--reset-fact-retries] [--reset-retries] [--stats]')
    return 0
  }
  if (args.dryRun || args.stats) {
    const db = new DatabaseSync(args.db, { readOnly: true })
    try {
      printStats('before', ftsStats(db, args.db))
      printFiles('files ', fileStats(db, args.db))
      const parked = Number(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'factRetryAt:%' AND value LIKE '%\"parked\":true%'").get()?.n ?? 0)
      const cooling = Number(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'factRetryAt:%' AND value NOT LIKE '%\"parked\":true%'").get()?.n ?? 0)
      console.log(`fact retries: cooling=${cooling} parked=${parked}`)
      for (const [label, like] of [['aggregate', 'aggRetryAt:%'], ['day', 'dayRetryAt:%'], ['month', 'monthRetryAt:%']]) {
        const n = Number(db.prepare('SELECT COUNT(*) AS n FROM meta WHERE key LIKE ?').get(like)?.n ?? 0)
        console.log(`${label} retries: ${n}`)
      }
    } finally { db.close() }
    console.log(args.dryRun ? 'dry-run: no writes' : 'stats: no writes')
    return 0
  }

  const handle = openDb(args.db)
  const db = handle.db
  let backup = null
  try {
    const before = ftsStats(db, args.db)
    printStats('before', before)
    printFiles('files ', fileStats(db, args.db))
    if (args.resetFactRetries) {
      const cooling = db.prepare("DELETE FROM meta WHERE key LIKE 'factRetryAt:%'").run().changes
      db.prepare("DELETE FROM meta WHERE key IN ('facts:cooldownUntil', 'facts:failStreak')").run()
      console.log(`reset fact retries: ${cooling} segments`)
    }
    if (args.resetRetries) {
      const counts = {}
      for (const [label, like] of [['aggregate', 'aggRetryAt:%'], ['day', 'dayRetryAt:%'], ['month', 'monthRetryAt:%'], ['fact', 'factRetryAt:%']]) {
        counts[label] = db.prepare('DELETE FROM meta WHERE key LIKE ?').run(like).changes
      }
      db.prepare("DELETE FROM meta WHERE key IN ('facts:cooldownUntil', 'facts:failStreak')").run()
      console.log(`reset retries: ${JSON.stringify(counts)}`)
    }
    backup = backupDatabase(db, args.db, { journal: (kind, detail) => handle.journal(kind, detail) })
    console.log(`backup: ${backup}`)
    const rebuilt = rebuildFts(db)
    console.log(`rebuilt episodes: ${rebuilt}`)
    handle.setMeta('fts:repairedAt', Date.now())
    handle.setMeta('fts:optimizeAt', Date.now())
    optimizeFtsTables(db)
    const t0 = Date.now()
    if (args.vacuum) db.exec('VACUUM')
    const vacuumMs = Date.now() - t0
    pruneBackups(args.db, { journal: (kind, detail) => handle.journal(kind, detail) })
    const after = ftsStats(db, args.db)
    printStats('after ', after)
    printFiles('files ', fileStats(db, args.db))
    console.log(`vacuumMs: ${vacuumMs}`)
    const smokeResults = smoke(db)
    for (const r of smokeResults) console.log(`smoke #${r.id}: ${r.hit ? 'HIT' : 'MISS'}${r.error ? ` error=${r.error}` : ''}`)
    handle.journal('repair-index-done', { before, after, backup, rebuilt, vacuumMs, smoke: smokeResults })
    const ok = smokeResults.every(r => r.hit)
    console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL (smoke)')
    return ok ? 0 : 2
  } catch (e) {
    try { handle.journal('repair-index-failed', { error: String(e?.message ?? e), backup }) } catch { /* noop */ }
    console.error(`RESULT: FAIL ${String(e?.message ?? e)}`)
    return 2
  } finally {
    try { handle.close() } catch { /* noop */ }
  }
}

main().then((code) => process.exit(code)).catch((e) => { console.error(e?.stack ?? String(e)); process.exit(2) })
