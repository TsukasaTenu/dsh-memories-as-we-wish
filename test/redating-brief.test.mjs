import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDb } from '../lib/db.js'
import { redatingBrief } from '../lib/redating.js'

function withDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-brief-'))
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

function at(day, hour = 12, minute = 0) {
  const [y, m, d] = day.split('-').map(Number)
  const pad = (n) => String(n).padStart(2, '0')
  return new Date(`${y}-${pad(m)}-${pad(d)}T${pad(hour)}:${pad(minute)}:00+08:00`).getTime()
}

function seed(handle, day, { hour = 12, title = '' } = {}) {
  const startSeq = 71000000 + Number(day.replaceAll('-', '')) * 10 + hour
  const sessionId = `s-${day}-${hour}`
  handle.indexEpisodes(sessionId, [{
    startSeq, endSeq: startSeq + 1, startAt: at(day, hour), endAt: at(day, hour) + 500,
    title: `原始标题 ${day}`, body: `原始正文 ${day}`, valuable: true,
  }])
  if (title) handle.putAggregate(sessionId, startSeq, startSeq + 1, { title, summary: '', cues: [], quote: '', kind: '', first: false })
}

function mainline(handle, day, text, status = 'ok') {
  handle.db.prepare(`INSERT INTO day_mainline (day, text, status, source, input_hash, prompt_ver, updated_at)
    VALUES (?, ?, ?, 'llm', NULL, 2, ?)`).run(day, text, status, at(day, 23))
}

function monthThemes(handle, month, themes) {
  handle.db.prepare(`INSERT INTO month_themes (month, themes, source, input_hash, updated_at)
    VALUES (?, ?, 'llm', NULL, ?)`).run(month, themes, at(`${month}-01`, 23))
}

const NOW = at('2026-12-07', 19)

test('empty database returns empty string', () => {
  withDb((h) => assert.equal(redatingBrief(h, { now: NOW }), ''))
})

test('newest days get an excerpt, older ones keep one sentence, and older count stays', () => {
  withDb((h) => {
    for (const day of ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-24']) {
      seed(h, day)
      mainline(h, day, `${day} 的第一句。后面还有更多细节。`)
    }
    const out = redatingBrief(h, { limit: 5, fullDays: 2, months: 0, now: NOW })
    const lines = out.split('\n')
    assert.equal(lines[0], '截至 2026-12-07，我们留下过记忆的日子共 5 天，最早 2026-11-20。')
    // 最新的两天给“前一两句”，其余只留第一句
    assert.match(out, /2026-11-24 · 2026-11-24 的第一句。后面还有更多细节。/)
    assert.match(out, /2026-11-23 · 2026-11-23 的第一句。后面还有更多细节。/)
    assert.match(out, /2026-11-22 · 2026-11-22 的第一句。\n/)
    assert.match(out, /2026-11-20 · 2026-11-20 的第一句。\n/)
    assert.ok(out.indexOf('2026-11-24 ·') < out.indexOf('2026-11-23 ·'))
    assert.match(out, /想细看哪一天用 memory_redating，想读原话用 memory_remember。/)
  })
})

test('week-long brief: default takes three fuller days and folds two months', () => {
  withDb((h) => {
    const days = ['2026-11-18', '2026-11-20', '2026-11-22', '2026-11-24', '2026-12-02', '2026-12-04', '2026-12-06']
    for (const day of days) {
      seed(h, day)
      mainline(h, day, `${day} 的第一句。第二句补充。第三句不该出现。`)
    }
    monthThemes(h, '2026-11', '求婚与约定（11-20） · 灵魂记忆第一版（11-27）')
    monthThemes(h, '2026-12', '插件升级与记忆地图（12-07）')
    const out = redatingBrief(h, { now: NOW })
    // 最新三天（12-07 不在库里，12-06/12-04/12-02）取前一两句
    assert.match(out, /2026-12-06 · 2026-12-06 的第一句。第二句补充。/)
    assert.match(out, /2026-12-04 · 2026-12-04 的第一句。第二句补充。/)
    assert.match(out, /2026-12-02 · 2026-12-02 的第一句。第二句补充。/)
    assert.match(out, /2026-11-24 · 2026-11-24 的第一句。\n/)
    // 两个月摘要带日期锚
    assert.match(out, /^2026-12 · 记下 3 天 · 插件升级与记忆地图（12-07）$/m)
    assert.match(out, /^2026-11 · 记下 4 天 · 求婚与约定（11-20） · 灵魂记忆第一版（11-27）$/m)
  })
})

test('today is marked as unfinished and a missing mainline keeps a placeholder', () => {
  withDb((h) => {
    seed(h, '2026-12-07')
    seed(h, '2026-12-06')
    mainline(h, '2026-12-06', '', 'degraded')
    const out = redatingBrief(h, { now: NOW, months: 0 })
    assert.match(out, /2026-12-07 · 今天，还没过完/)
    assert.match(out, /2026-12-06 · （那天还没整理出主线）/)
  })
})

test('all days shown means no older-count line, and limit is clamped', () => {
  withDb((h) => {
    seed(h, '2026-12-06')
    mainline(h, '2026-12-06', '只有一天。')
    const out = redatingBrief(h, { limit: 0, fullDays: 1, months: 0, now: NOW })
    assert.match(out, /2026-12-06 · 只有一天。/)
    assert.doesNotMatch(out, /更早还有/)
    assert.match(out, /想细看哪一天用 memory_redating/)
  })
})

test('a very long mainline is cut with an ellipsis instead of running on', () => {
  withDb((h) => {
    seed(h, '2026-12-06')
    mainline(h, '2026-12-06', '长'.repeat(400))
    const line = redatingBrief(h, { fullDays: 1, months: 0, now: NOW }).split('\n')[1]
    assert.ok(line.length <= 171 + 14, `line too long: ${line.length}`)
    assert.ok(line.endsWith('…'))
  })
})

test('month summary line stops before exceeding ninety characters', () => {
  withDb((h) => {
    seed(h, '2026-12-06')
    mainline(h, '2026-12-06', '一天。')
    monthThemes(h, '2026-12', '一二三四五六七八九十（12-01） · 甲（12-02） · 乙（12-03） · 丙（12-04） · 丁（12-05） · 戊（12-06）')
    const line = redatingBrief(h, { now: NOW }).split('\n').find((l) => l.startsWith('2026-12 · 记下'))
    assert.ok(line, 'month line missing')
    assert.ok(line.length <= 90, `month line too long: ${line.length}`)
    assert.doesNotMatch(line, /·$/u)
  })
})

test('simplified episodes do not appear in the brief', () => {
  withDb((h) => {
    seed(h, '2026-12-05')
    mainline(h, '2026-12-05', '被安放的那天。')
    h.db.prepare(`INSERT INTO episode_detail (episode_id, session_id, simplified, reason, updated_at)
      VALUES (?, 's-2026-12-05-12', 1, 'test', ?)`).run(String(71000000 + Number('20261205') * 10 + 12), Date.now())
    assert.equal(redatingBrief(h, { now: NOW }), '')
  })
})
