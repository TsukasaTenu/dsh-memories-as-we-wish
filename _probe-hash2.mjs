import { openDb } from './lib/db.js'
import { pendingDayMainlines } from './lib/day-mainline.js'
const h = openDb('C:/Users/Admin/Desktop/T3/_backup/verify-1.0.51-copy.sqlite')
const db = h.db
const before = pendingDayMainlines(db, { limit: 9999 })
const row = db.prepare("SELECT session_id, start_seq, end_seq, title FROM episode_aggregates WHERE COALESCE(title,'') != '' LIMIT 1").get()
db.prepare('UPDATE episode_aggregates SET title = title || ? WHERE session_id = ? AND start_seq = ? AND end_seq = ?').run('X', row.session_id, row.start_seq, row.end_seq)
const after = pendingDayMainlines(db, { limit: 9999 })
console.log('before:', before.map(x => x.day).join(','), '| after content change:', after.map(x => x.day).join(','))
console.log('count %d -> %d', before.length, after.length)
h.close()
