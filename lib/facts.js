/**
 * 结构化事实：关于人、长期成立的信息。
 * 只从 kind='fact' 的 episode_aggregates 抽取；quote 必须逐字来自那个 session 的消息。
 * 唯一事实表是旧 facts（subject/attribute/value/quote_text/source_seq）；version/updated_at 为新增列。
 */
import { callExtract, callExtractWithRetry, parseJsonLoose } from './extract.js'
import { fmtBeijingDate, localDayKey } from './time.js'

export const FACTS_TOOL_DESCRIPTION = '我的确认。有些事不用回忆也知道是真的——他养过什么、住在哪、在做什么、说过什么不会变的话。这里存着这些确认过的事，每条都带着他亲口说过的那句原话，和从哪一天开始算。想看某件事变过几次，把它的编号递进去，就能翻到更早的版本。'

export const FACT_SUBJECTS = Object.freeze(['对方', '我', '我们'])
export const FACT_PREDICATE_MAX = 16
export const FACT_OBJECT_MAX = 80
export const FACT_STATEMENT_MAX = 40
export const FACT_QUOTE_MAX = 240
export const FACT_MAX_PER_SEGMENT = 2
export const FACT_EXTRACT_SEEN_PREFIX = 'facts:seen:'
export const FACT_RETRY_PREFIX = 'factRetryAt:'
/** 失败退避：10 分钟 → 30 分钟 → 2 小时 → 6 小时；第 5 次失败后封存，不再自动重试。 */
export const FACT_RETRY_BACKOFF_MS = [10 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000]
export const FACT_RETRY_MAX_ATTEMPTS = 5
/** 连续失败达到这个数就整体冷静 30 分钟，避免坏数据把每一轮都烧掉。 */
export const FACT_FAIL_STREAK_LIMIT = 6
export const FACT_COOLDOWN_MS = 30 * 60_000

const SUBJECT_SET = new Set(FACT_SUBJECTS)
const text = (value) => String(value ?? '').trim()

function clip(value, n) {
  const s = text(value)
  return s.length > n ? s.slice(0, n) : s
}

export function factSeenKey(sessionId, startSeq, endSeq) {
  return `${FACT_EXTRACT_SEEN_PREFIX}${sessionId}:${startSeq}:${endSeq}`
}

export function factSegments(db) {
  return db.prepare(`
    SELECT
      a.session_id AS sessionId,
      a.start_seq AS startSeq,
      a.end_seq AS endSeq,
      a.title,
      a.summary,
      a.quote AS aggQuote,
      e.body,
      e.quote_seq AS quoteSeq,
      e.start_at AS startAt,
      e.end_at AS endAt
    FROM episode_aggregates a
    JOIN episodes_v2 e
      ON e.session_id = a.session_id
     AND e.start_seq = a.start_seq
     AND e.end_seq = a.end_seq
    WHERE a.kind IN ('fact', 'promise')
    ORDER BY a.start_seq ASC, a.session_id ASC
  `).all()
}

export function factRetryKey(sessionId, startSeq, endSeq) {
  return `${FACT_RETRY_PREFIX}${sessionId}:${startSeq}:${endSeq}`
}

export function factRetryState(db, key) {
  try {
    const raw = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value
    if (!raw) return null
    const parsed = JSON.parse(String(raw))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

/**
 * 记一次失败。前 4 次退避（10m/30m/2h/6h），第 5 次起 parked：不再自动重试，
 * 等有人手动清掉 meta 键（tools/repair-index.mjs --reset-fact-retries）才回来。
 */
export function scheduleFactRetry(db, segment, { reason = 'failed', now = Date.now(), journal = () => {} } = {}) {
  const key = factRetryKey(segment.sessionId, segment.startSeq, segment.endSeq)
  const prev = factRetryState(db, key) ?? {}
  const attempts = Number(prev.attempts ?? 0) + 1
  const parked = attempts >= FACT_RETRY_MAX_ATTEMPTS
  const state = parked
    ? { attempts, parked: true, lastReason: reason, at: now }
    : { attempts, nextAt: now + FACT_RETRY_BACKOFF_MS[Math.min(attempts - 1, FACT_RETRY_BACKOFF_MS.length - 1)], lastReason: reason }
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)').run(key, JSON.stringify(state))
  journal(parked ? 'fact-extract-parked' : 'fact-retry-scheduled', {
    sessionId: segment.sessionId, startSeq: segment.startSeq, endSeq: segment.endSeq,
    attempts, lastReason: reason, nextAt: state.nextAt ?? null,
  })
  return state
}

export function clearFactRetry(db, key) {
  db.prepare('DELETE FROM meta WHERE key = ?').run(key)
}

function factCooldownUntil(db) {
  const raw = db.prepare("SELECT value FROM meta WHERE key = 'facts:cooldownUntil'").get()?.value
  const n = Number(raw)
  return Number.isFinite(n) ? n : 0
}

/**
 * fact/promise 段的积压：total 是全部 kind IN ('fact','promise') 段；
 * unseen 是真正现在可以处理的（没 seen、没封存、不在冷却里）。
 */
export function factBacklog(db, { now = Date.now() } = {}) {
  const segments = factSegments(db)
  const seenStmt = db.prepare('SELECT 1 FROM meta WHERE key = ?')
  let unseen = 0, cooling = 0, parked = 0
  for (const segment of segments) {
    if (seenStmt.get(factSeenKey(segment.sessionId, segment.startSeq, segment.endSeq))) continue
    const state = factRetryState(db, factRetryKey(segment.sessionId, segment.startSeq, segment.endSeq))
    if (state?.parked) { parked++; continue }
    if (state?.nextAt && Number(state.nextAt) > now) { cooling++; continue }
    unseen++
  }
  return { total: segments.length, unseen, cooling, parked }
}

function segmentMessages(db, segment) {
  return db.prepare(`
    SELECT seq, text FROM messages
    WHERE session_id = ? AND seq BETWEEN ? AND ?
    ORDER BY seq ASC
  `).all(segment.sessionId, segment.startSeq, segment.endSeq)
}

/** 返回 quote 在该 segment 内第一条逐字包含它的消息 seq；不存在返回 null。 */
export function findQuoteSeq(db, segment, quote) {
  const q = text(quote)
  if (!q) return null
  const rows = segmentMessages(db, segment)
  if (Number.isInteger(segment.quoteSeq)) {
    const preferred = rows.find(row => Number(row.seq) === Number(segment.quoteSeq))
    if (preferred && String(preferred.text).includes(q)) return Number(preferred.seq)
  }
  const hit = rows.find(row => String(row.text).includes(q))
  return hit ? Number(hit.seq) : null
}

export function parseFactsResponse(rawText) {
  const parsed = parseJsonLoose(rawText)
  if (!parsed) return null
  if (Array.isArray(parsed)) return parsed
  return Array.isArray(parsed.facts) ? parsed.facts : null
}

export function normalizeFact(raw) {
  if (!raw || typeof raw !== 'object') return null
  const subject = text(raw.subject)
  const predicate = text(raw.predicate ?? raw.attribute)
  const object = text(raw.object ?? raw.value)
  const statement = text(raw.statement)
  const quote = text(raw.quote ?? raw.quote_text)
  if (!SUBJECT_SET.has(subject)) return null
  if (!predicate || predicate.length > FACT_PREDICATE_MAX) return null
  if (!object || object.length > FACT_OBJECT_MAX) return null
  if (!statement || statement.length > FACT_STATEMENT_MAX) return null
  if (!quote || quote.length > FACT_QUOTE_MAX) return null
  return { subject, predicate, object, statement, quote }
}

export function buildFactPrompt(segment) {
  const lines = [
    '你是记忆事实抽取员。只从下面这一段记忆里抽取「关于人、且长期成立」的事实。',
    '',
    '只收：养过什么、住在哪、做什么、偏好、习惯、称呼、身份关系、对方/我/我们确定的长期信息。',
    '承诺与约定也算长期成立的关系信息（例如「说好下周继续」「忘了会再说一遍」），predicate 可用「约定」「说好」「答应」。',
    '不收：游戏/动画/作品设定与考据、技术结论、报错原因、任务结果/进度、系统状态、一次性的安排。',
    '',
    '每个事实：',
    '- subject 只能是「对方」「我」「我们」之一；',
    '- predicate 是短标签，例如「养过」「住在」「在做」「喜欢」「称呼」「约定」，不超过16字；',
    '- object 是简短对象；',
    '- statement 是一句完整、可读的话，不超过40字；',
    '- quote 必须逐字摘自下面「原文」或「引语」，不得改写、不得拼接两处；',
    '- 0–2 条；拿不准就返回空数组，绝不编造。',
    '只输出 JSON：{"facts":[{"subject":"对方","predicate":"养过","object":"兔子雪球","statement":"对方养过一只叫雪球的兔子","quote":"..."}]}',
    '',
    `标题：${clip(segment.title, 200)}`,
    `摘要：${clip(segment.summary, 800)}`,
    `引语：${clip(segment.aggQuote, 400)}`,
    '原文：',
    clip(segment.body, 2600),
  ]
  return lines.join('\n')
}

async function callFactsModel(llm, segment, { timeoutMs = 90_000, signal = null } = {}) {
  const prompt = buildFactPrompt(segment)
  const first = await callExtractWithRetry(llm, { prompt, maxTokens: 6000, timeoutMs, signal })
  if (signal?.aborted) throw new Error('cancelled')
  let parsed = first.ok ? parseFactsResponse(first.text) : null
  if (parsed) return { ok: true, facts: parsed, response: first }
  const second = await callExtract(llm, {
    prompt: prompt + '\n上次没有返回可解析的 JSON。只输出 JSON，不要任何解释。',
    maxTokens: 6000,
    timeoutMs,
    signal,
  })
  if (signal?.aborted) throw new Error('cancelled')
  parsed = second.ok ? parseFactsResponse(second.text) : null
  return { ok: !!parsed, facts: parsed ?? [], response: second, first }
}

function factValue(fact) {
  return text(fact.object ?? fact.value)
}

function factQuote(fact) {
  return text(fact.quote ?? fact.quoteText ?? fact.quote_text)
}

function factSourceSeq(fact) {
  return Number(fact.quoteSeq ?? fact.sourceSeq ?? fact.source_seq)
}

function maxVersion(db, subject, attribute) {
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS n FROM facts WHERE subject = ? AND attribute = ?')
    .get(subject, attribute)
  return Number(row?.n ?? 0)
}

function snapshotFact(db, row, now) {
  db.prepare(`
    INSERT INTO fact_history(fact_id,subject,category,attribute,value,quote_seq,quote_text,
      valid_from,valid_to,status,superseded_by,version,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    Number(row.id), row.subject, row.category, row.attribute, row.value,
    row.source_seq ?? null, row.quote_text ?? '',
    row.valid_from ?? null, row.valid_to ?? null, row.status,
    row.superseded_by ?? null, Number(row.version) || 1, now,
  )
}

function conflict(db, fact, active, now, journal) {
  db.prepare('INSERT INTO conflicts(subject,attribute,old_value,new_value,status,created_at) VALUES (?,?,?,?,?,?)')
    .run(fact.subject, fact.attribute, active.map(f => f.value).join(' | '), String(fact.value), 'open', now)
  journal('fact-conflict', { subject: fact.subject, attribute: fact.attribute, value: fact.value })
  return { ok: true, action: 'CONFLICT', id: null }
}

/**
 * 唯一写入口。四态：NOOP / UPDATE（旧行 superseded）/ ADD（multi 并存）/ CONFLICT（进 conflicts）。
 * 表只写 facts；category/cardinality 兼容旧模型。statement 不单独入库，value 是可读值。
 */
export function insertFact(db, fact, { journal = () => {}, now = Date.now() } = {}) {
  const subject = text(fact.subject)
  const attribute = text(fact.predicate ?? fact.attribute)
  const value = factValue(fact)
  if (!SUBJECT_SET.has(subject) || !attribute || attribute.length > FACT_PREDICATE_MAX || !value || value.length > FACT_OBJECT_MAX) {
    return { ok: false, reason: 'invalid-fact', action: 'REJECT' }
  }
  const sourceSeq = factSourceSeq(fact)
  if (!Number.isInteger(sourceSeq) || sourceSeq <= 0 || !factQuote(fact)) {
    return { ok: false, reason: 'missing-quote', action: 'REJECT' }
  }

  const active = db.prepare(`
    SELECT * FROM facts WHERE subject = ? AND attribute = ? AND status = 'active' ORDER BY id ASC
  `).all(subject, attribute)
  const same = active.find(row => text(row.value) === value)
  if (same) {
    db.prepare('UPDATE facts SET updated_at = ? WHERE id = ?').run(now, Number(same.id))
    journal('fact-noop', { id: Number(same.id), subject, attribute, value })
    return { ok: true, action: 'NOOP', id: Number(same.id), version: Number(same.version) || 1 }
  }

  const category = text(fact.category) || 'person'
  const cardinality = text(fact.cardinality) || (active[0]?.cardinality ?? 'single')
  const version = maxVersion(db, subject, attribute) + 1
  const validFrom = Number(fact.validFrom ?? fact.valid_from ?? now)

  db.exec('BEGIN IMMEDIATE')
  try {
    if (active.length && cardinality !== 'multi' && cardinality !== 'single') {
      db.exec('ROLLBACK')
      return conflict(db, { subject, attribute, value }, active, now, journal)
    }

    if (active.length && cardinality === 'single') {
      for (const old of active) {
        snapshotFact(db, old, now)
        db.prepare('UPDATE facts SET status = ?, valid_to = ?, updated_at = ? WHERE id = ?')
          .run('superseded', now, now, Number(old.id))
      }
    }

    const result = db.prepare(`
      INSERT INTO facts(subject,category,attribute,value,valid_from,valid_to,status,source_seq,cardinality,quote_text,version,updated_at)
      VALUES(?,?,?,?,?,NULL,'active',?,?,?,?,?)
    `).run(
      subject, category, attribute, value, validFrom, sourceSeq, cardinality, factQuote(fact), version, now,
    )
    const id = Number(result.lastInsertRowid)

    if (active.length && cardinality === 'single') {
      const mark = db.prepare('UPDATE facts SET superseded_by = ? WHERE id = ?')
      for (const old of active) mark.run(id, Number(old.id))
    }
    db.exec('COMMIT')

    if (active.length && cardinality === 'single') {
      journal('fact-supersede', {
        oldIds: active.map(row => Number(row.id)), newId: id,
        subject, attribute, oldValue: active.map(row => row.value).join(' | '), newValue: value,
      })
      return { ok: true, action: 'UPDATE', id, version, superseded: active.map(row => Number(row.id)) }
    }
    journal('fact-add', { id, subject, attribute, value, cardinality })
    return { ok: true, action: 'ADD', id, version }
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* noop */ }
    return { ok: false, reason: 'write-failed', error: String(error?.message ?? error), action: 'REJECT' }
  }
}

/** 从单个 fact 段抽取并写入。quote 不存在或不是原文时该条丢弃，绝不编。 */
export async function extractFactsFromSegment(db, llm, segment, { journal = () => {}, timeoutMs = 90_000, now = Date.now(), signal = null } = {}) {
  const result = await callFactsModel(llm, segment, { timeoutMs, signal })
  if (signal?.aborted) throw new Error('cancelled')
  if (!result.ok) {
    const reason = result.response?.error ? String(result.response.error) : 'json-parse'
    journal('fact-extract-failed', {
      sessionId: segment.sessionId, startSeq: segment.startSeq, endSeq: segment.endSeq,
      reason,
    })
    return { ok: false, reason, facts: 0, invalid: 0, rejected: 0 }
  }

  let facts = 0, invalid = 0, rejected = 0
  const conflicts = []
  for (const raw of result.facts.slice(0, FACT_MAX_PER_SEGMENT)) {
    const normalized = normalizeFact(raw)
    if (!normalized) { invalid++; continue }

    let quote = normalized.quote
    let quoteSeq = findQuoteSeq(db, segment, quote)
    if (quoteSeq == null) {
      const fallback = text(segment.aggQuote)
      const fallbackSeq = findQuoteSeq(db, segment, fallback)
      if (fallbackSeq != null) {
        quote = fallback
        quoteSeq = fallbackSeq
      }
    }
    if (quoteSeq == null) { rejected++; continue }

    const inserted = insertFact(db, {
      ...normalized, quote, quoteSeq, day: localDayKey(segment.startAt ?? now),
    }, { journal, now })
    if (!inserted.ok) { rejected++; continue }
    if (inserted.action === 'NOOP') continue
    facts++
    if (inserted.action === 'CONFLICT') conflicts.push({ subject: normalized.subject, attribute: normalized.predicate })
  }
  return { ok: true, facts, invalid, rejected, conflicts }
}

export async function extractAllFacts(db, llm, { journal = () => {}, timeoutMs = 90_000, limit = 0, now = Date.now(), signal = null } = {}) {
  const segments = factSegments(db)
  const stats = { candidates: segments.length, processed: 0, skippedSeen: 0, skippedRetry: 0, parked: 0, facts: 0, invalid: 0, rejected: 0, failed: 0, conflicts: [] }
  const seen = (key) => !!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(key)
  const markSeen = (key) => db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(key, String(now))
  const actionable = []
  for (const segment of segments) {
    const key = factSeenKey(segment.sessionId, segment.startSeq, segment.endSeq)
    if (seen(key)) { stats.skippedSeen++; continue }
    const retry = factRetryState(db, factRetryKey(segment.sessionId, segment.startSeq, segment.endSeq))
    if (retry?.parked) { stats.parked++; continue }
    if (retry?.nextAt && Number(retry.nextAt) > now) { stats.skippedRetry++; continue }
    actionable.push(segment)
  }
  const take = limit > 0 ? actionable.slice(0, limit) : actionable
  for (const segment of take) {
    if (signal?.aborted) throw new Error('cancelled')
    const key = factSeenKey(segment.sessionId, segment.startSeq, segment.endSeq)
    const retryKey = factRetryKey(segment.sessionId, segment.startSeq, segment.endSeq)
    const r = await extractFactsFromSegment(db, llm, segment, { journal, timeoutMs, now, signal })
    stats.processed++
    if (!r.ok) {
      stats.failed++
      scheduleFactRetry(db, segment, { reason: r.reason ?? 'failed', now, journal })
      continue
    }
    stats.facts += r.facts
    stats.invalid += r.invalid
    stats.rejected += r.rejected
    stats.conflicts.push(...r.conflicts)
    markSeen(key)
    clearFactRetry(db, retryKey)
    journal('fact-extract-done', {
      sessionId: segment.sessionId, startSeq: segment.startSeq, endSeq: segment.endSeq,
      facts: r.facts, invalid: r.invalid, rejected: r.rejected,
    })
  }
  return stats
}

/**
 * 常驻 idle tick 的一次事实回填：没有未处理段时只写 facts-backfill-idle；
 * 有则最多处理 limit 段，并写 facts-backfill（seen 是处理后的剩余未处理段数）。
 */
export async function factsBackfillPass(db, llm, {
  enabled = true, limit = 2, timeoutMs = 90_000, journal = () => {}, now = Date.now(), signal = null,
} = {}) {
  if (!enabled) return { enabled: false, skipped: 'disabled', processed: 0, facts: 0, invalid: 0, rejected: 0, failed: 0, seen: null }
  const cooldownUntil = factCooldownUntil(db)
  if (cooldownUntil > now) {
    journal('facts-backfill-cooldown', { until: cooldownUntil, remainingMs: cooldownUntil - now })
    return { enabled: true, skipped: 'cooldown', processed: 0, facts: 0, invalid: 0, rejected: 0, failed: 0, seen: null, cooldownUntil }
  }
  const before = factBacklog(db, { now })
  if (!before.unseen) {
    journal('facts-backfill-idle', { candidates: before.total, unseen: 0, cooling: before.cooling, parked: before.parked })
    return { enabled: true, skipped: 'idle', candidates: before.total, processed: 0, facts: 0, invalid: 0, rejected: 0, failed: 0, seen: 0, cooling: before.cooling, parked: before.parked }
  }
  const r = await extractAllFacts(db, llm, { limit, timeoutMs, journal, now, signal })
  const after = factBacklog(db, { now })
  journal('facts-backfill', {
    processed: r.processed, facts: r.facts, invalid: r.invalid, rejected: r.rejected,
    failed: r.failed, seen: after.unseen, cooling: after.cooling, parked: after.parked,
  })
  if (r.failed > 0) {
    const cur = Number(db.prepare("SELECT value FROM meta WHERE key = 'facts:failStreak'").get()?.value ?? 0) || 0
    const streak = cur + r.failed
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('facts:failStreak', ?)").run(String(streak))
    if (streak >= FACT_FAIL_STREAK_LIMIT) {
      const until = now + FACT_COOLDOWN_MS
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('facts:cooldownUntil', ?)").run(String(until))
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('facts:failStreak', '0')").run()
      journal('facts-backfill-cooldown-set', { streak, until, cooldownMs: FACT_COOLDOWN_MS })
    }
  } else if (r.processed > 0) {
    db.prepare("DELETE FROM meta WHERE key = 'facts:failStreak'").run()
  }
  return { enabled: true, skipped: null, ...r, seen: after.unseen, cooling: after.cooling, parked: after.parked }
}

/** 打开库时把 lab 里可能存在的 facts_v2 迁入唯一 facts，然后删除 facts_v2。 */
export function migrateFactsV2(db, { journal = () => {} } = {}) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='facts_v2'").get()
  if (!exists) return 0
  const rows = db.prepare('SELECT * FROM facts_v2 ORDER BY id ASC').all()
  let moved = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const row of rows) {
      const subject = text(row.subject)
      const attribute = text(row.predicate)
      const value = text(row.object)
      if (!subject || !attribute || !value) continue
      const existsFact = db.prepare('SELECT id FROM facts WHERE subject = ? AND attribute = ? AND value = ?').get(subject, attribute, value)
      if (existsFact) continue
      db.prepare(`
        INSERT INTO facts(subject,category,attribute,value,valid_from,valid_to,status,source_seq,cardinality,quote_text,version,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        subject, text(row.category) || 'person', attribute, value,
        row.valid_from ?? row.created_at ?? Date.now(), row.valid_to ?? null,
        text(row.status) || 'active', row.quote_seq ?? null, text(row.cardinality) || 'single',
        text(row.quote) || '', Number(row.version) || 1, row.updated_at ?? row.created_at ?? Date.now(),
      )
      moved++
    }
    db.exec('DROP TABLE facts_v2')
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* noop */ }
    throw error
  }
  journal('facts-v2-migrated', { rows: moved })
  return moved
}

export function recognizeFacts(db, args = {}) {
  const subject = text(args.subject)
  if (subject && !SUBJECT_SET.has(subject) && subject !== '训练员') return '（subject 只能是 对方 / 我 / 我们）'

  if (args.history != null && args.history !== '') {
    const id = Number(args.history)
    if (!Number.isInteger(id) || id <= 0) return '（history 需要事实编号 #id）'
    const rows = db.prepare(`
      SELECT version, created_at AS createdAt, attribute, value
      FROM fact_history WHERE fact_id = ? ORDER BY version DESC, id DESC
    `).all(id)
    if (!rows.length) return `（#${id} 没有历史版本）`
    return rows.map(row => `v${row.version} · ${fmtBeijingDate(row.createdAt)} · ${row.attribute}：${row.value}`).join('\n')
  }

  const query = text(args.query).toLocaleLowerCase()
  const rows = db.prepare(`
    SELECT id, subject, attribute, value, source_seq AS sourceSeq, quote_text AS quoteText,
           status, version, valid_from AS validFrom
    FROM facts WHERE status = 'active'
    ORDER BY valid_from DESC, id DESC
  `).all()
  const filtered = rows.filter(row => {
    if (subject && row.subject !== subject) return false
    if (!query) return true
    return [row.value, row.quoteText, row.attribute, row.subject]
      .some(value => String(value ?? '').toLocaleLowerCase().includes(query))
  })
  if (!filtered.length) return '（没有确认过的事实）'
  return filtered.slice(0, 100).map(row => {
    const from = fmtBeijingDate(row.validFrom ?? Date.now())
    return `- ${from} · ${row.subject} · ${row.attribute}：${row.value} · 第${Number(row.version) || 1}版 · 自 ${from} · #${row.sourceSeq}「${row.quoteText}」`
  }).join('\n')
}
