import { createHash } from 'node:crypto'
import { callExtractWithRetry } from './extract.js'
import { beijingDayStart } from './time.js'

const PROMPT_VER = 3
const MAX_THEMES = 4
const MAX_THEME_CHARS = 8
const MAX_LINE_CHARS = 70
const ANCHOR_RE = /^(.+)[（(](\d{2}-\d{2})[）)]$/

/** 失败退避：10min → 30min → 2h → 6h；第 5 次封存，等日主线输入变化再解封。 */
const MONTH_RETRY_PREFIX = 'monthRetryAt:'
const MONTH_RETRY_BACKOFF_MS = [10 * 60 * 1000, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000]
const MONTH_RETRY_MAX_ATTEMPTS = 5

function metaGet(db, key) {
  try { return String(db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? '') } catch { return '' }
}
function metaSet(db, key, value) {
  try { db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?,?)').run(key, String(value)) } catch { /* noop */ }
}
function metaDel(db, key) {
  try { db.prepare('DELETE FROM meta WHERE key = ?').run(key) } catch { /* noop */ }
}

function monthRange(month) {
  const [y, m] = String(month).split('-').map(Number)
  const start = beijingDayStart(`${month}-01`)
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`
  return [start, beijingDayStart(next)]
}

/** 这个月还有没聚合的段时先别归纳——日主线会随着回填一变再变，月主题会跟着反复重算。 */
export function monthHasPendingSegments(db, month) {
  const [start, end] = monthRange(month)
  try {
    return Number(db.prepare(`
      SELECT COUNT(*) n FROM episodes_v2 e
      WHERE e.start_at >= ? AND e.start_at < ?
        AND COALESCE(e.valuable, 1) = 1
        AND NOT EXISTS (
          SELECT 1 FROM episode_aggregates a
          WHERE a.session_id = e.session_id AND a.start_seq = e.start_seq AND a.end_seq = e.end_seq
        )
        AND NOT EXISTS (
          SELECT 1 FROM meta m
          WHERE m.key = 'aggSkipped:' || e.session_id || ':' || e.start_seq || ':' || e.end_seq
        )
        AND NOT EXISTS (
          SELECT 1 FROM meta m
          WHERE m.key = 'aggRetryAt:' || e.session_id || ':' || e.start_seq || ':' || e.end_seq
            AND m.value LIKE '%"parked":true%'
        )
    `).get(start, end).n)
  } catch { return 0 }
}

export function monthRetryState(db, month) {
  const raw = metaGet(db, `${MONTH_RETRY_PREFIX}${month}`)
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    if (!v || typeof v !== 'object') return null
    return { attempts: Number(v.attempts) || 0, nextAt: Number(v.nextAt) || 0, hash: String(v.hash ?? ''), parked: Boolean(v.parked), lastReason: String(v.lastReason ?? '') }
  } catch { return null }
}

export function scheduleMonthRetry(db, month, { hash = '', reason = '', now = Date.now(), journal = () => {} } = {}) {
  const prev = monthRetryState(db, month)
  const attempts = Math.max(1, Number(prev?.attempts) || 0) + (prev ? 1 : 0)
  const lastReason = String(reason || 'unknown')
  if (attempts >= MONTH_RETRY_MAX_ATTEMPTS) {
    metaSet(db, `${MONTH_RETRY_PREFIX}${month}`, JSON.stringify({ attempts, hash, parked: true, lastReason }))
    try { journal('month-themes-parked', { month, attempts, reason: lastReason }) } catch { /* noop */ }
    return { attempts, parked: true, lastReason }
  }
  const nextAt = Number(now) + MONTH_RETRY_BACKOFF_MS[Math.min(attempts - 1, MONTH_RETRY_BACKOFF_MS.length - 1)]
  metaSet(db, `${MONTH_RETRY_PREFIX}${month}`, JSON.stringify({ attempts, nextAt, hash, lastReason }))
  try { journal('month-retry-scheduled', { month, attempts, nextAt, reason: lastReason }) } catch { /* noop */ }
  return { attempts, nextAt, parked: false, lastReason }
}

export function clearMonthRetry(db, month) {
  metaDel(db, `${MONTH_RETRY_PREFIX}${month}`)
}


function clean(text) {
  return String(text ?? '').replace(/^```[\s\S]*?\n/, '').replace(/```$/, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ').trim()
}
function unwrapThemes(text) {
  let value = clean(text)
  if (value.startsWith('{')) {
    try {
      const obj = JSON.parse(value)
      value = typeof obj?.themes === 'string' ? obj.themes : ''
    } catch { value = '' }
  }
  return value
}
function partsOf(text) {
  return unwrapThemes(text).split(/\s*[·|]\s*/).map(s => s.trim()).filter(Boolean)
}
function normalizeAnchor(part) {
  const m = String(part || '').trim().match(ANCHOR_RE)
  return m ? `${m[1].trim()}（${m[2]}）` : String(part || '').trim()
}
function themeWidth(text) {
  // 中文按 1 字计；连续的英文/数字词按 1 个单位计（例如 MeloTTS 算一个词）。
  return String(text || '').replace(/[A-Za-z0-9_]+/g, 'x').length
}
export function validThemes(text) {
  const parts = partsOf(text)
  if (parts.length < 2 || parts.length > MAX_THEMES) return false
  if (parts.some(s => {
    const m = s.match(ANCHOR_RE)
    return !m || themeWidth(m[1]) > MAX_THEME_CHARS
  })) return false
  // 总行宽由 monthLine 按 70 字预算渲染时再裁；这里只校验主题和日期锚，避免模型多写一个字就整段丢弃。
  return true
}
function normalize(text) {
  const parts = partsOf(text).slice(0, MAX_THEMES).map(normalizeAnchor)
  return parts.join(' · ')
}
function hash16(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 16)
}
function monthContent(month, days) {
  return `${month}|${days.map(d => `${d.day}:${d.text ?? ''}`).join('|')}`
}
function monthHash(month, days) {
  return hash16(monthContent(month, days))
}
/** 旧 month_hash 含 day_mainline.updated_at；剥掉它再和当前 day+text 比对。 */
function legacyMonthHashMatches(stored, month, days) {
  if (!stored || !String(stored).startsWith(`${month}|`)) return false
  const parts = String(stored).split('|')
  if (parts.length !== days.length + 1 || parts[0] !== month) return false
  for (let i = 0; i < days.length; i++) {
    const m = /^(\d{4}-\d{2}-\d{2}):(\d*):(.*)$/.exec(parts[i + 1])
    if (!m || m[1] !== days[i].day || m[3] !== String(days[i].text ?? '')) return false
  }
  return true
}
export function monthDays(db, month) {
  return db.prepare('SELECT day, text, status, updated_at FROM day_mainline WHERE day LIKE ? ORDER BY day').all(`${month}-%`)
}
export function monthInputHash(month, days) {
  return monthHash(month, days)
}

export async function generateMonthThemes(db, llm, month, { timeoutMs = 90_000, signal = null } = {}) {
  const days = monthDays(db, month).filter(d => d.status === 'ok' && String(d.text || '').trim())
  if (!days.length) return { month, themes: '', hash: monthHash(month, monthDays(db, month)) }
  const material = days.map(d => `${d.day}：${d.text}`).join('\n')
  const prompt = `从下面这个月的日主线里归纳 2–4 个主题，用于月份折叠行。规则：
- 每个主题不超过 8 个汉字，具体、有信息量，不要「日常」「生活」「工作」这类空词；
- 每个主题后面必须统一挂它对应的日期锚，格式「主题（MM-DD）」；日期锚必须来自该月日主线的日期；
- 用「 · 」连接，整行（含日期锚）不超过 70 字；
- 优先写 2–3 个；4 个会超过 70 字时就删到 3 个，不要硬凑；
- 主题必须能在该月日主线里找到依据，找不到依据就不要写；
- 只输出主题串本身，不要解释、不要编号、不要引号。
月份：${month}
${material}`
  try {
    const r = await callExtractWithRetry(llm, { prompt, maxTokens: 600, timeoutMs, signal })
    if (signal?.aborted) throw new Error('cancelled')
    if (!r?.ok || !r.text) throw new Error(r?.error || 'empty')
    let themes = normalize(r.text)
    if (!validThemes(themes)) {
      const retry = `${prompt}\n\n上一次输出是：${themes}\n它超过 70 字或主题数/日期锚不合格。请只输出 2–3 个主题，整行含日期锚严格不超过 70 字。`
      const r2 = await callExtractWithRetry(llm, { prompt: retry, maxTokens: 500, timeoutMs, signal })
      if (signal?.aborted) throw new Error('cancelled')
      if (!r2?.ok || !r2.text) throw new Error(r2?.error || 'empty-retry')
      themes = normalize(r2.text)
    }
    if (!validThemes(themes)) throw new Error(`bad-themes:${themes}`)
    return { month, themes, hash: monthHash(month, monthDays(db, month)), source: 'llm' }
  } catch (error) {
    if (signal?.aborted) throw error
    return { month, themes: '', hash: monthHash(month, monthDays(db, month)), source: 'fallback', error: String(error?.message ?? error) }
  }
}

export function pendingMonthThemes(db, { limit = 1, now = Date.now() } = {}) {
  const months = db.prepare('SELECT name FROM (SELECT DISTINCT substr(day,1,7) AS name FROM day_mainline) ORDER BY name').all().map(r => r.name)
  const existing = new Map(db.prepare('SELECT month, themes, source, input_hash FROM month_themes').all().map(r => [r.month, r]))
  const out = []
  for (const month of months) {
    const days = monthDays(db, month)
    if (!days.some(d => d.status === 'ok' && String(d.text || '').trim())) continue
    // 门禁：本月还有段没聚合，日主线还会变，先不归纳。
    if (monthHasPendingSegments(db, month)) continue
    const hash = monthHash(month, days)
    const retry = monthRetryState(db, month)
    if (retry) {
      if (retry.parked) {
        if (retry.hash && retry.hash === hash) continue
        clearMonthRetry(db, month)
      } else if (retry.nextAt > Number(now)) continue
    }
    const old = existing.get(month)
    if (old && old.input_hash === hash && String(old.themes || '').trim()) continue
    // 旧 hash 含 updated_at；内容没变就原地升级，避免只因时间戳重算。
    if (old && String(old.themes || '').trim() && legacyMonthHashMatches(old.input_hash, month, days)) {
      try { db.prepare('UPDATE month_themes SET input_hash = ? WHERE month = ?').run(hash, month) } catch { /* noop */ }
      continue
    }
    out.push({ month, hash })
    if (out.length >= Math.max(1, Number(limit) || 1)) break
  }
  return out
}

export async function ensureMonthThemes(dbHandle, llm, { limit = 1, timeoutMs = 90_000, journal = () => {}, log = () => {}, signal = null } = {}) {
  if (!dbHandle?.db || !llm) return { done: 0 }
  let done = 0
  for (const item of pendingMonthThemes(dbHandle.db, { limit })) {
    if (signal?.aborted) throw new Error('cancelled')
    const r = await generateMonthThemes(dbHandle.db, llm, item.month, { timeoutMs, signal })
    dbHandle.db.prepare(`INSERT INTO month_themes(month, themes, source, input_hash, updated_at)
      VALUES (?,?,?,?,?)
      ON CONFLICT(month) DO UPDATE SET themes=excluded.themes, source=excluded.source,
        input_hash=excluded.input_hash, updated_at=excluded.updated_at`)
      .run(r.month, r.themes || '', r.source || 'fallback', r.hash, Date.now())
    if (r.themes) { done++; clearMonthRetry(dbHandle.db, r.month) }
    else {
      const hasOk = monthDays(dbHandle.db, r.month).some(d => d.status === 'ok' && String(d.text || '').trim())
      if (hasOk) scheduleMonthRetry(dbHandle.db, r.month, { hash: r.hash, reason: r.error, journal })
    }
    journal('month-themes-done', { month: r.month, themes: r.themes, source: r.source || 'fallback', error: r.error ?? null })
    log(`month-themes ${r.month} source=${r.source || 'fallback'} themes=${r.themes}${r.error ? ` error=${r.error}` : ''}`)
  }
  return { done }
}

export const MONTH_THEMES_PROMPT_VERSION = PROMPT_VER
