// 显式北京时间（UTC+8）：不依赖宿主时区，保证同一条记忆在任何机器上都落在同一天。
const OFFSET_MS = 8 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

function shifted(ms) {
  const d = new Date(Number(ms) + OFFSET_MS)
  return Number.isNaN(d.getTime()) ? null : d
}

const pad = (n) => String(n).padStart(2, '0')

/** YYYY-MM-DD（北京时间）。 */
export function localDayKey(ms) {
  const d = shifted(ms)
  if (!d) return ''
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

export function fmtBeijingDate(ms) {
  return localDayKey(ms)
}

/** HH:MM（北京时间）。 */
export function fmtBeijingHm(ms) {
  const d = shifted(ms)
  if (!d) return ''
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

/** YYYY-MM-DD HH:MM:SS（北京时间）。 */
export function fmtBeijingTime(ms) {
  const d = shifted(ms)
  if (!d) return ''
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

/** 北京某一天的 00:00:00.000 对应的时间戳；非法返回 null。 */
export function beijingDayStart(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? ''))
  if (!m) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - OFFSET_MS
  return Number.isFinite(ms) ? ms : null
}

/** 北京某一天的 23:59:59.999 对应的时间戳；非法返回 null。 */
export function beijingDayEnd(day) {
  const start = beijingDayStart(day)
  return start == null ? null : start + DAY_MS - 1
}

/** 北京某个月的天数（1–12）；非法返回 0。 */
export function beijingMonthDays(year, month) {
  const y = Number(year)
  const m = Number(month)
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return 0
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}
