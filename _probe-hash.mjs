import { openDb } from './lib/db.js'
import { pendingDayMainlines } from './lib/day-mainline.js'
import { pendingMonthThemes } from './lib/month-themes.js'
const h = openDb('C:/Users/Admin/Desktop/T3/_backup/verify-1.0.51-copy.sqlite')
const db = h.db
const d0 = pendingDayMainlines(db, { limit: 9999 }).length
const m0 = pendingMonthThemes(db, { limit: 999 }).length
console.log('before perturb: day=%d month=%d', d0, m0)
db.prepare('UPDATE episode_aggregates SET updated_at = updated_at + 999999').run()
db.prepare('UPDATE day_mainline SET updated_at = updated_at + 999999').run()
const d1 = pendingDayMainlines(db, { limit: 9999 }).length
const m1 = pendingMonthThemes(db, { limit: 999 }).length
console.log('after ts perturb: day=%d month=%d', d1, m1)
const row = db.prepare('SELECT day FROM day_mainline ORDER BY day LIMIT 1').get()
db.prepare("UPDATE episode_aggregates SET title = title || 'X' WHERE day IS NULL AND start_seq IN (SELECT start_seq FROM episodes_v2 WHERE DATE(start_at/1000,'unixepoch','+8 hours') = ?) ").run(row.day)
const d2 = pendingDayMainlines(db, { limit: 9999 }).length
console.log('after content change (%s): day=%d', row.day, d2)
h.close()
