import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../lib/db.js'
import { ftsStats, maybeRepairFts, optimizeFtsTables, fileStats, vacuumIfNeeded } from '../lib/fts-maintenance.js'

function tmpDb() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-fts-'))
  return { dir, path: join(dir, 'index.sqlite'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function ep(startSeq, body, extra = {}) {
  return {
    startSeq, endSeq: startSeq + 1, startAt: 1_700_000_000_000 + startSeq, endAt: 1_700_000_001_000 + startSeq,
    title: `title ${startSeq}`, body, quote: 'quote', quoteSeq: startSeq, valuable: true,
    summary: `summary ${startSeq}`, cues: 'cue', entities: 'entity', timeTokens: '2026 11 27', ...extra,
  }
}

function countDoc(handle) {
  return Number(handle.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_docsize').get().n)
}

function match(handle, token) {
  return handle.db.prepare('SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH ?').all(`"${token}"`)
}

test('external-content FTS delete actually removes docsize and old hits', () => {
  const { path, cleanup } = tmpDb()
  const h = openDb(path)
  try {
    h.indexEpisodes('s1', [ep(1, 'alpha uniqueword')])
    assert.equal(countDoc(h), 1)
    h.indexEpisodes('s1', [])
    assert.equal(countDoc(h), 0)
    assert.equal(match(h, 'uniqueword').length, 0)
  } finally { h.close(); cleanup() }
})

test('same segment indexed twice does not grow docsize', () => {
  const { path, cleanup } = tmpDb()
  const h = openDb(path)
  try {
    const e = ep(1, 'stable alpha')
    h.indexEpisodes('s1', [e])
    const before = countDoc(h)
    h.indexEpisodes('s1', [e])
    assert.equal(countDoc(h), before)
    assert.equal(countDoc(h), 1)
  } finally { h.close(); cleanup() }
})

test('content change keeps rowid/docsize and makes new words searchable', () => {
  const { path, cleanup } = tmpDb()
  const h = openDb(path)
  try {
    h.indexEpisodes('s1', [ep(1, 'alpha oldword')])
    const id = Number(h.db.prepare("SELECT id FROM episodes_v2 WHERE session_id='s1'").get().id)
    h.indexEpisodes('s1', [ep(1, 'beta newword')])
    const id2 = Number(h.db.prepare("SELECT id FROM episodes_v2 WHERE session_id='s1'").get().id)
    assert.equal(id2, id)
    assert.equal(countDoc(h), 1)
    assert.equal(match(h, 'newword').length, 1)
    assert.equal(match(h, 'oldword').length, 0)
  } finally { h.close(); cleanup() }
})

test('repair migration removes 100 ghost docs and leaves a backup', () => {
  const { dir, path, cleanup } = tmpDb()
  const h = openDb(path)
  try {
    h.indexEpisodes('s1', [ep(1, 'alpha'), ep(3, 'beta')])
    const ins = h.db.prepare('INSERT INTO episodes_fts(rowid, tokens) VALUES (?,?)')
    for (let i = 0; i < 100; i++) ins.run(10_000 + i, `ghost${i}`)
    assert.equal(countDoc(h), 102)
    const result = maybeRepairFts(h, path, { journal: (k, d) => h.journal(k, d) })
    assert.equal(result.repaired, true)
    assert.equal(ftsStats(h.db, path).docsize, 2)
    assert.ok(result.backup && existsSync(result.backup))
    assert.equal(Number(h.db.prepare("SELECT COUNT(*) AS n FROM episodes_fts WHERE episodes_fts MATCH 'ghost1'").get().n), 0)
    assert.ok(result.backup.startsWith(join(dir, 'index.sqlite.bak-fts-')))
  } finally { h.close(); cleanup() }
})

test('optimize merges FTS segments', () => {
  const { path, cleanup } = tmpDb()
  const h = openDb(path)
  try {
    h.indexEpisodes('s1', [ep(1, 'alpha')])
    const ins = h.db.prepare('INSERT INTO episodes_fts(rowid, tokens) VALUES (?,?)')
    for (let i = 0; i < 200; i++) ins.run(20_000 + i, `seg${i}`)
    const before = Number(h.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_idx').get().n)
    optimizeFtsTables(h.db)
    const after = Number(h.db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_idx').get().n)
    assert.ok(after < before, `idx did not drop: ${before} -> ${after}`)
  } finally { h.close(); cleanup() }
})

test('vacuum reclaims free pages left by deleted rows', () => {
  const { path, cleanup } = tmpDb()
  const h = openDb(path)
  try {
    const rows = []
    for (let i = 0; i < 400; i++) rows.push(ep(i * 2 + 1, `word${i} ${'x'.repeat(400)}`))
    h.indexEpisodes('s1', rows)
    // 软删：只留一段，其余全删（走 FTS delete 命令，页进 freelist）
    h.indexEpisodes('s1', [rows[0]])
    const dirty = fileStats(h.db, path)
    assert.ok(dirty.freelist > 0, `expected freelist > 0, got ${dirty.freelist}`)
    const result = vacuumIfNeeded(h.db, path, { journal: () => {}, force: true })
    assert.equal(result.vacuumed, true)
    const clean = fileStats(h.db, path)
    assert.equal(clean.freelist, 0)
    assert.ok(clean.pages < dirty.pages, `pages did not drop: ${dirty.pages} -> ${clean.pages}`)
    assert.ok(result.savedBytes >= 0)
  } finally { h.close(); cleanup() }
})

test('vacuum is skipped when free pages are low', () => {
  const { path, cleanup } = tmpDb()
  const h = openDb(path)
  try {
    h.indexEpisodes('s1', [ep(1, 'alpha')])
    const r = vacuumIfNeeded(h.db, path, { journal: () => {} })
    assert.equal(r.skipped, 'not-needed')
  } finally { h.close(); cleanup() }
})

test('repair leaves no freelist behind', () => {
  const { path, cleanup } = tmpDb()
  const h = openDb(path)
  try {
    h.indexEpisodes('s1', [ep(1, 'alpha'), ep(3, 'beta')])
    const ins = h.db.prepare('INSERT INTO episodes_fts(rowid, tokens) VALUES (?,?)')
    for (let i = 0; i < 100; i++) ins.run(10_000 + i, `ghost${i}`)
    const result = maybeRepairFts(h, path, { journal: () => {} })
    assert.equal(result.repaired, true)
    assert.equal(result.vacuum?.vacuumed, true)
    assert.equal(fileStats(h.db, path).freelist, 0)
  } finally { h.close(); cleanup() }
})
