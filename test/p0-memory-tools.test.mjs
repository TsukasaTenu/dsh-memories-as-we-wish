import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openDb } from '../lib/db.js'
import { readView, searchView } from '../lib/memory-tools.js'
import { rankEpisodes } from '../lib/pipeline.js'
import { preStepTurnSeen } from '../index.js'

function seed() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-mem-p0-'))
  const handle = openDb(join(root, 'index.sqlite'))
  const sessionId = 'session-p0'
  const mk = (rawSeq, text, role = 'user') => handle.insert({ seq: rawSeq, sessionId, role, time: 1_700_000_000_000 + rawSeq, text })
  const s1 = mk(1, '第一句前文')
  const s2 = mk(2, '锚点这句')
  const s3 = mk(3, '锚点后的第一句')
  const s4 = mk(4, '摘要没有写到的蓝莓暗号')
  handle.indexEpisodes(sessionId, [
    { startSeq: s1, endSeq: s1, startAt: 1_700_000_001_000, endAt: 1_700_000_001_000, title: '前文', body: '第一句前文', summary: '第一句前文。', cues: '前文' },
    { startSeq: s2, endSeq: s3, startAt: 1_700_000_002_000, endAt: 1_700_000_003_000, title: '锚点', body: '锚点这句 锚点后的第一句', summary: '锚点摘要。', cues: '锚点' },
    { startSeq: s4, endSeq: s4, startAt: 1_700_000_004_000, endAt: 1_700_000_004_000, title: '婚礼约定', body: '婚礼约定摘要', summary: '婚礼约定摘要。', cues: '婚礼 约定' },
  ])
  return { root, handle, s1, s2, s3, s4 }
}

test('触发候选过滤已安放、meta 和已浮现', () => {
  const { root, handle, s4 } = seed()
  try {
    handle.setEpisodeDetail({ episodeId: String(s4), sessionId: 'session-p0', simplified: true })
    handle.db.prepare(`INSERT OR REPLACE INTO episode_aggregates(session_id,start_seq,end_seq,title,summary,cues,quote,kind,first,updated_at)
      VALUES('session-p0',? ,?,'婚礼约定','婚礼约定摘要。','婚礼','','meta',0,?)`).run(s4, s4, Date.now())
    assert.equal(rankEpisodes(handle, '婚礼', { excludeSimplified: true }).rows.some(r => r.start_seq === s4), false)
    assert.equal(rankEpisodes(handle, '婚礼', { excludeMeta: true }).rows.some(r => r.start_seq === s4), false)
    assert.equal(rankEpisodes(handle, '婚礼', { excludeSeqs: new Set([s4]) }).rows.some(r => r.start_seq === s4), false)
  } finally { handle.close(); rmSync(root, { recursive: true, force: true }) }
})

test('pre-step 同一会话同一句话只注入一次，换话重新放行', () => {
  const { root, handle } = seed()
  try {
    assert.equal(preStepTurnSeen(handle, 'session-p0', '同一句', 1000), false)
    assert.equal(preStepTurnSeen(handle, 'session-p0', '同一句', 2000), true)
    assert.equal(preStepTurnSeen(handle, 'session-p0', '换了一句', 3000), false)
    assert.equal(preStepTurnSeen(handle, 'session-p0', '同一句', 2000 + 11 * 60 * 1000), false)
  } finally { handle.close(); rmSync(root, { recursive: true, force: true }) }
})

test('memory_remember before 读取同会话前文并标注锚点', () => {
  const { root, handle, s1, s2 } = seed()
  try {
    const out = readView(handle, { seq: String(s2), before: '1', span: '1' })
    assert.match(out, new RegExp(`^${s1} · 你：第一句前文\\n${s2} · 你：锚点这句 ← 锚点`))
    assert.doesNotMatch(out, /锚点后的第一句/)
  } finally { handle.close(); rmSync(root, { recursive: true, force: true }) }
})

test('memory_recall 用 messages_fts 补出摘要未覆盖的原话', () => {
  const { root, handle, s4 } = seed()
  try {
    const out = searchView(handle, { query: '婚礼 蓝莓', limit: 5, tail: 0 })
    assert.match(out, /原话落点：#\d+（可用 memory_remember 带 before 回读上下文）/)
    assert.match(out, new RegExp(`#${s4}\\n`))
    assert.match(out, /蓝莓暗号/)
  } finally { handle.close(); rmSync(root, { recursive: true, force: true }) }
})
