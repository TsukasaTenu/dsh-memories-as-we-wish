// SQLite 索引层：messages + FTS5（unicode61；应用层 bigram 预分词）
// 用 node:sqlite 的 DatabaseSync（不引 better-sqlite3）。
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

/** 旧库的会话编号基数；新库统一使用 1000 万。 */
const OLD_SEQ_BASE = 1_000_000
export const SEQ_BASE = 10_000_000

function countRows(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0)
}

/**
 * 旧库 seq 基数迁移：rowSeq = ordinal * base + rawSeq。
 * 同一会话的所有 seq 等距平移 delta = ordinal * (newBase - oldBase)。
 * 两阶段更新主键，避免旧区段与新 1000 万区段相撞。
 */
function migrateSeqBase(db, oldBase) {
  if (!Number.isFinite(oldBase) || oldBase <= 0 || oldBase === SEQ_BASE) return null
  const sessions = db.prepare('SELECT session_id, COUNT(*) AS n FROM messages GROUP BY session_id').all()
  if (!sessions.length) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('seq-base', ?)").run(String(SEQ_BASE))
    return null
  }
  const ordinalRows = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'ordinal:%'").all()
  const ordinal = new Map(ordinalRows.map(r => [String(r.key).slice('ordinal:'.length), Number(r.value)]))
  for (const s of sessions) {
    if (!Number.isFinite(ordinal.get(s.session_id)) || ordinal.get(s.session_id) <= 0) {
      throw new Error(`seq-base migration: missing ordinal for ${s.session_id}`)
    }
  }

  const before = { messages: countRows(db, 'messages'), episodes: countRows(db, 'episodes_v2'), aggregates: countRows(db, 'episode_aggregates') }
  let changedMessages = 0, changedEpisodes = 0, changedAggregates = 0
  db.exec('BEGIN IMMEDIATE')
  try {
    // 先把所有消息主键移到负数区，彻底避开旧正向区段。
    db.exec('UPDATE messages SET seq = -seq')
    for (const s of sessions) {
      const delta = ordinal.get(s.session_id) * (SEQ_BASE - oldBase)
      changedMessages += Number(db.prepare('UPDATE messages SET seq = -seq + ? WHERE session_id = ?').run(delta, s.session_id).changes)
      changedEpisodes += Number(db.prepare(`UPDATE episodes_v2 SET start_seq = start_seq + ?, end_seq = end_seq + ?,
        quote_seq = CASE WHEN quote_seq IS NULL THEN NULL ELSE quote_seq + ? END WHERE session_id = ?`).run(delta, delta, delta, s.session_id).changes)
      changedAggregates += Number(db.prepare('UPDATE episode_aggregates SET start_seq = start_seq + ?, end_seq = end_seq + ? WHERE session_id = ?').run(delta, delta, s.session_id).changes)
      // episode_detail 的 episode_id 是 start_seq 的字符串；随基数迁移同步。
      try { db.prepare("UPDATE episode_detail SET episode_id = CAST(CAST(episode_id AS INTEGER) + ? AS TEXT) WHERE session_id = ?").run(delta, s.session_id) } catch { /* 表可能尚未创建 */ }
    }
    // seq 已变化；这些 FTS 的 token 是应用层 bigram 预分词，不能用 FTS 的 rebuild
    // （external content 表没有 tokens 列），直接重建虚拟表并按新主键重写索引。
    db.exec(`
      DROP TABLE IF EXISTS messages_fts;
      CREATE VIRTUAL TABLE messages_fts USING fts5(tokens, tokenize='unicode61');
    `)
    const insMsgFts = db.prepare('INSERT INTO messages_fts(rowid, tokens) VALUES (?,?)')
    for (const r of db.prepare('SELECT seq, text FROM messages').all()) insMsgFts.run(r.seq, tokenString(r.text))
    // episodes_fts / episodes_fts2 的 rowid 是 episode.id，迁移不改 id，也不能重建：
    // 旧索引里可能已有历史 stale token，重建会改变召回集合；保持原索引不动。
    const after = { messages: countRows(db, 'messages'), episodes: countRows(db, 'episodes_v2'), aggregates: countRows(db, 'episode_aggregates') }
    if (before.messages !== after.messages || before.episodes !== after.episodes || before.aggregates !== after.aggregates) {
      throw new Error(`seq-base migration: row count changed ${JSON.stringify({ before, after })}`)
    }
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('seq-base', ?)").run(String(SEQ_BASE))
    db.prepare('INSERT INTO journal(at, kind, detail) VALUES (?,?,?)').run(Date.now(), 'seq-base-migrated', JSON.stringify({
      oldBase, newBase: SEQ_BASE, sessions: sessions.length,
      messages: changedMessages, episodes: changedEpisodes, aggregates: changedAggregates,
      before, after,
    }))
    db.exec('COMMIT')
    return { oldBase, newBase: SEQ_BASE, sessions: sessions.length, messages: changedMessages, episodes: changedEpisodes, aggregates: changedAggregates, before, after }
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* noop */ }
    throw e
  }
}

function ensureSeqBase(db) {
  const current = Number(db.prepare("SELECT value FROM meta WHERE key = 'seq-base'").get()?.value ?? 0)
  if (current === SEQ_BASE) return null
  if (current && current !== OLD_SEQ_BASE) throw new Error(`unsupported seq-base: ${current}`)
  const oldBase = current || OLD_SEQ_BASE
  const hasData = countRows(db, 'messages') + countRows(db, 'episodes_v2') + countRows(db, 'episode_aggregates') > 0
  if (!hasData) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('seq-base', ?)").run(String(SEQ_BASE))
    return null
  }
  return migrateSeqBase(db, oldBase)
}

/** 中文 bigram 预分词 + 英文/数字小写 token；FTS5 只存 token 流。 */
export function tokenize(text) {
  const t = String(text ?? '').toLowerCase()
  const tokens = []
  // 英文/数字词
  for (const m of t.matchAll(/[a-z0-9_]+/g)) if (m[0].length >= 2) tokens.push(m[0])
  // CJK 连续段 → 2-gram
  for (const m of t.matchAll(/[\u4e00-\u9fff]+/g)) {
    const s = m[0]
    for (let i = 0; i + 2 <= s.length; i++) tokens.push(s.slice(i, i + 2))
  }
  return tokens
}

export function tokenString(text) {
  return tokenize(text).join(' ')
}

/** 稳定内容指纹：只包含会进入 episodes_v2/FTS 的字段，顺序固定。 */
export function episodeContentHash(ep) {
  const canon = {
    title: ep.title == null ? null : String(ep.title),
    body: String(ep.body ?? ''),
    quote: ep.quote == null ? null : String(ep.quote),
    quoteSeq: ep.quoteSeq == null ? null : Number(ep.quoteSeq),
    valuable: ep.valuable === false ? 0 : 1,
    summary: String(ep.summary ?? ''),
    cues: String(ep.cues ?? ''),
    entities: String(ep.entities ?? ''),
    timeTokens: String(ep.timeTokens ?? ''),
    startAt: ep.startAt == null ? null : Number(ep.startAt),
    endAt: ep.endAt == null ? null : Number(ep.endAt),
  }
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex')
}

export function openDb(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS messages(
      seq INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      time INTEGER NOT NULL,
      text TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      tokens, tokenize='unicode61'
    );
    CREATE TABLE IF NOT EXISTS journal(at INTEGER, kind TEXT, detail TEXT);
  `)
  // messages_fts 曾经是 external-content 表（content='messages'），但 messages 并没有 tokens 列：
  // 删除/重建时会报 "no such column: T.tokens"，覆盖写入旧倒排也清不掉，倒排越积越厚。
  // 这里一次性改成普通 FTS5 表（只存 token 倒排），从 messages 重建；失败回滚，下次打开再试。
  try {
    const sql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='messages_fts'").get()?.sql ?? '')
    if (/content\s*=\s*'messages'/.test(sql)) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const rows = Number(db.prepare('SELECT COUNT(*) AS n FROM messages').get()?.n ?? 0)
        db.exec(`DROP TABLE IF EXISTS messages_fts;
          CREATE VIRTUAL TABLE messages_fts USING fts5(tokens, tokenize='unicode61');`)
        const ins = db.prepare('INSERT INTO messages_fts(rowid, tokens) VALUES (?,?)')
        let rebuilt = 0
        for (const r of db.prepare('SELECT seq, text FROM messages ORDER BY seq').iterate()) {
          ins.run(r.seq, tokenString(r.text))
          rebuilt++
        }
        db.prepare('INSERT INTO journal(at, kind, detail) VALUES (?,?,?)').run(
          Date.now(), 'messages-fts-rebuilt', JSON.stringify({ rows: rebuilt }),
        )
        db.exec('COMMIT')
        void rows
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* noop */ }
        throw error
      }
    }
  } catch { /* 迁移失败保留旧表，下次启动再试 */ }
  // episodes：检索单位（body + quote 建 FTS；messages 只做证据）
  db.exec(`
    CREATE TABLE IF NOT EXISTS episodes_v2(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      start_seq INTEGER NOT NULL,
      end_seq INTEGER NOT NULL,
      start_at INTEGER,
      end_at INTEGER,
      title TEXT,
      body TEXT NOT NULL,
      quote TEXT,
      quote_seq INTEGER,
      valuable INTEGER DEFAULT 1,
      status TEXT DEFAULT 'active',
      fts_hash TEXT
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
      tokens, content='episodes_v2', content_rowid='id', tokenize='unicode61'
    );
    -- task-23：分字段 FTS（title/summary/cues/entities/time），正文只做 payload
    CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts2 USING fts5(
      title, summary, cues, entities, time_tokens,
      content='episodes_v2', content_rowid='id', tokenize='unicode61'
    );
    -- LLM 聚合缓存：同一消息段只调用一次模型（失败/重跑复用）
    CREATE TABLE IF NOT EXISTS episode_aggregates(
      session_id TEXT NOT NULL,
      start_seq INTEGER NOT NULL,
      end_seq INTEGER NOT NULL,
      title TEXT,
      summary TEXT,
      cues TEXT,
      quote TEXT,
      kind TEXT,
      first INTEGER DEFAULT 0,
      updated_at INTEGER,
      PRIMARY KEY(session_id, start_seq, end_seq)
    );
    -- 主动「降权」标记：不改 episodes_v2 结构，episode_id = start_seq 的字符串
    CREATE TABLE IF NOT EXISTS episode_detail(
      episode_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      simplified INTEGER NOT NULL DEFAULT 1,
      reason TEXT,
      updated_at INTEGER NOT NULL
    );
    -- 日主线：每天一段第一人称日记；输入集合变化才重算
    CREATE TABLE IF NOT EXISTS day_mainline(
      day TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      source TEXT NOT NULL,
      input_hash TEXT,
      prompt_ver INTEGER,
      updated_at INTEGER NOT NULL
    );
    -- 月份主题：从日主线/标题归纳的 2–4 个短主题
    CREATE TABLE IF NOT EXISTS month_themes(
      month TEXT PRIMARY KEY,
      themes TEXT NOT NULL,
      source TEXT NOT NULL,
      input_hash TEXT,
      updated_at INTEGER NOT NULL
    );
    -- 灵魂记忆：常驻系统提示的三块锚
    CREATE TABLE IF NOT EXISTS soul_memory(
      section TEXT PRIMARY KEY,
      text TEXT NOT NULL DEFAULT '',
      updated_at INTEGER
    );
    -- 灵魂记忆历史：每次成功写入前的快照，每节保留最近 20 版
    CREATE TABLE IF NOT EXISTS soul_history(
      id INTEGER PRIMARY KEY,
      section TEXT NOT NULL,
      version INTEGER NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_soul_history_section_id ON soul_history(section, id DESC);
    -- 唯一事实表：沿用旧 facts schema；version/updated_at 为 1.0.47 新增列
    CREATE TABLE IF NOT EXISTS facts(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT NOT NULL,
      category TEXT NOT NULL,
      attribute TEXT NOT NULL,
      value TEXT NOT NULL,
      valid_from INTEGER,
      valid_to INTEGER,
      status TEXT DEFAULT 'active',
      source_seq INTEGER,
      cardinality TEXT DEFAULT 'single',
      superseded_by INTEGER,
      quote_text TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS fact_history(
      id INTEGER PRIMARY KEY,
      fact_id INTEGER NOT NULL,
      subject TEXT NOT NULL,
      category TEXT NOT NULL,
      attribute TEXT NOT NULL,
      value TEXT NOT NULL,
      quote_seq INTEGER,
      quote_text TEXT,
      valid_from INTEGER,
      valid_to INTEGER,
      status TEXT NOT NULL,
      superseded_by INTEGER,
      version INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_facts_subject_attribute ON facts(subject, attribute);
    CREATE INDEX IF NOT EXISTS idx_fact_history_fact ON fact_history(fact_id, version DESC);
  `)
  for (const sql of [
    'ALTER TABLE episodes_v2 ADD COLUMN summary TEXT',
    'ALTER TABLE episodes_v2 ADD COLUMN cues TEXT',
    'ALTER TABLE episodes_v2 ADD COLUMN entities TEXT',
    'ALTER TABLE episodes_v2 ADD COLUMN time_tokens TEXT',
    'ALTER TABLE episodes_v2 ADD COLUMN fts_hash TEXT',
    'ALTER TABLE episode_aggregates ADD COLUMN kind TEXT',
    'ALTER TABLE episode_aggregates ADD COLUMN first INTEGER DEFAULT 0',
  ]) { try { db.exec(sql) } catch { /* already exists */ } }
  // 兼容升级：来源 kind / 状态（rejected 不参与检索）
  for (const sql of [
    "ALTER TABLE messages ADD COLUMN kind TEXT",
    "ALTER TABLE messages ADD COLUMN status TEXT DEFAULT 'active'",
    "ALTER TABLE messages ADD COLUMN raw_seq INTEGER",
  ]) { try { db.exec(sql) } catch { /* already exists */ } }

  const journalLocal = (kind, detail) => {
    try { db.prepare('INSERT INTO journal(at, kind, detail) VALUES (?,?,?)').run(Date.now(), kind, JSON.stringify(detail ?? {})) } catch { /* noop */ }
  }
  const deleteEpisodeFts = (row) => {
    try {
      db.prepare("INSERT INTO episodes_fts(episodes_fts, rowid, tokens) VALUES('delete', ?, ?)")
        .run(Number(row.id), tokenString(`${row.body ?? ''}\n${row.quote ?? ''}`))
    } catch (e) {
      journalLocal('fts-delete-failed', { table: 'episodes_fts', rowid: Number(row.id), error: String(e?.message ?? e) })
    }
    try {
      db.prepare("INSERT INTO episodes_fts2(episodes_fts2, rowid, title, summary, cues, entities, time_tokens) VALUES('delete', ?, ?, ?, ?, ?, ?)")
        .run(Number(row.id), tokenString(row.title ?? ''), tokenString(`${row.summary ?? ''} ${row.quote ?? ''}`),
          tokenString(row.cues ?? ''), tokenString(row.entities ?? ''), tokenString(row.time_tokens ?? ''))
    } catch (e) {
      journalLocal('fts-delete-failed', { table: 'episodes_fts2', rowid: Number(row.id), error: String(e?.message ?? e) })
    }
  }
  const ensureEpisodeIndexSchema = () => {
    const cols = db.prepare('PRAGMA table_info(episodes_v2)').all().map(r => String(r.name))
    if (!cols.includes('fts_hash')) {
      try { db.exec('ALTER TABLE episodes_v2 ADD COLUMN fts_hash TEXT') } catch { /* another opener won */ }
    }
    const hasUnique = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_episodes_v2_segment'").get()
    if (hasUnique) return
    const dupGroups = db.prepare(`SELECT session_id, start_seq, end_seq, COUNT(*) AS n
      FROM episodes_v2 GROUP BY session_id, start_seq, end_seq HAVING COUNT(*) > 1`).all()
    let removed = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const g of dupGroups) {
        const rows = db.prepare(`SELECT * FROM episodes_v2
          WHERE session_id = ? AND start_seq = ? AND end_seq = ? ORDER BY id`).all(g.session_id, g.start_seq, g.end_seq)
        for (const row of rows.slice(1)) {
          deleteEpisodeFts(row)
          db.prepare('DELETE FROM episodes_v2 WHERE id = ?').run(row.id)
          removed++
        }
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_episodes_v2_segment ON episodes_v2(session_id, start_seq, end_seq)')
      db.exec('COMMIT')
    } catch (e) {
      try { db.exec('ROLLBACK') } catch { /* noop */ }
      throw e
    }
    if (removed) journalLocal('dup-episodes-cleaned', { groups: dupGroups.length, removed })
  }
  ensureEpisodeIndexSchema()
  // 跨会话隔离：每个 session 分配一个持久化序号；行主键 rowSeq = ordinal * SEQ_BASE + 原始 seq
  ensureSeqBase(db)
  const ordinalOf = (sessionId) => {
    const k = `ordinal:${sessionId}`
    const cur = Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value ?? 0)
    if (cur) return cur
    const next = Number(db.prepare("SELECT value FROM meta WHERE key = 'ordinal-next'").get()?.value ?? 0) + 1
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('ordinal-next', ?)").run(String(next))
    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(k, String(next))
    return next
  }
  const insertMsg = db.prepare('INSERT OR REPLACE INTO messages(seq, session_id, role, time, text, kind, status, raw_seq) VALUES (?,?,?,?,?,?,?,?)')
  const insertFts = db.prepare('INSERT OR REPLACE INTO messages_fts(rowid, tokens) VALUES (?,?)')
  const deleteMsg = db.prepare('DELETE FROM messages WHERE seq = ?')
  const deleteFts = db.prepare('DELETE FROM messages_fts WHERE rowid = ?')
  // 生成式日/月摘要已废弃：首次打开旧库时清掉，避免遗留文本被误当事实。
  try {
    const hasDay = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='day_summary'").get()
    const hasMonth = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='month_summary'").get()
    const droppedDay = hasDay ? Number(db.prepare('SELECT COUNT(*) AS n FROM day_summary').get().n) : 0
    const droppedMonth = hasMonth ? Number(db.prepare('SELECT COUNT(*) AS n FROM month_summary').get().n) : 0
    if (hasDay || hasMonth) {
      db.exec('DROP TABLE IF EXISTS day_summary; DROP TABLE IF EXISTS month_summary')
      db.prepare('INSERT INTO journal(at, kind, detail) VALUES (?,?,?)').run(
        Date.now(), 'redating-old-summary-dropped',
        JSON.stringify({ daySummary: droppedDay, monthSummary: droppedMonth }),
      )
    }
  } catch { /* 旧表不存在或已清理 */ }
  return {
    db,
    /** 原始 seq → 跨会话行号（测试/证据查询用） */
    rowSeq(sessionId, rawSeq) { return ordinalOf(sessionId) * SEQ_BASE + Number(rawSeq) },
    baseOf(sessionId) { return ordinalOf(sessionId) * SEQ_BASE },
    sessionOrdinal: ordinalOf,
    insert(msg) {
      const rawSeq = Number(msg.seq)
      if (!Number.isFinite(rawSeq) || rawSeq >= SEQ_BASE) {
        db.prepare('INSERT INTO journal(at, kind, detail) VALUES (?,?,?)').run(Date.now(), 'seq-overflow', JSON.stringify({
          sessionId: msg.sessionId, rawSeq: Number.isFinite(rawSeq) ? rawSeq : String(msg.seq),
        }))
        return null
      }
      const rowSeq = ordinalOf(msg.sessionId) * SEQ_BASE + rawSeq
      insertMsg.run(rowSeq, msg.sessionId, msg.role, msg.time, msg.text, msg.kind ?? null, msg.status ?? 'active', rawSeq)
      insertFts.run(rowSeq, tokenString(msg.text))
      return rowSeq
    },
    /** 旧库清理：按条件把消息标记 rejected（保留原文，不参与检索） */
    rejectWhere(predicate, journal) {
      const rows = db.prepare("SELECT seq, role, text FROM messages WHERE status IS NULL OR status != 'rejected'").all()
      let n = 0
      for (const r of rows) {
        if (!predicate(r)) continue
        db.prepare("UPDATE messages SET status = 'rejected' WHERE seq = ?").run(r.seq)
        journal?.('index-rejected', { seq: r.seq, role: r.role, text: String(r.text).slice(0, 80) })
        n++
      }
      return n
    },
    removeBySession(sessionId) {
      for (const row of db.prepare('SELECT seq FROM messages WHERE session_id = ?').all(sessionId)) {
        deleteFts.run(row.seq); deleteMsg.run(row.seq)
      }
    },
    /**
     * 一次性清理子代理会话：messages/episodes/aggregates/skip 标记，随后重建三张 FTS。
     * 只应由启动时的 root/subagent 判定调用；失败回滚，不清半截数据。
     */
    purgeSessions(sessionIds, journal) {
      const ids = [...new Set((sessionIds ?? []).filter(Boolean))]
      if (!ids.length) return { sessions: 0, before: null, after: null }
      const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0)
      const before = {
        messages: count('messages'), episodes: count('episodes_v2'), aggregates: count('episode_aggregates'),
      }
      db.exec('BEGIN IMMEDIATE')
      try {
        const ph = ids.map(() => '?').join(',')
        // 先精确删除两张 episodes FTS 中属于子代理的行，再删内容表：
        // 全量重建 episodes FTS 会把旧索引里缺失的 root token 一并补齐，改变根会话
        // 的召回集合（实测 rank 命中数 47→49、42→79）。这里用 FTS5 的 delete 命令
        // 按 rowid 精确清理，保住根会话原有召回；messages_fts 的 rowid=seq，整表重建。
        const purgedEpisodes = db.prepare(`SELECT id, body, quote, title, summary, cues, entities, time_tokens
          FROM episodes_v2 WHERE session_id IN (${ph})`).all(...ids)
        const delEpFts = db.prepare("INSERT INTO episodes_fts(episodes_fts, rowid, tokens) VALUES('delete', ?, ?)")
        const delEpFts2 = db.prepare("INSERT INTO episodes_fts2(episodes_fts2, rowid, title, summary, cues, entities, time_tokens) VALUES('delete', ?, ?, ?, ?, ?, ?)")
        for (const r of purgedEpisodes) {
          delEpFts.run(r.id, tokenString(`${r.body ?? ''}\n${r.quote ?? ''}`))
          delEpFts2.run(r.id, tokenString(r.title ?? ''), tokenString(`${r.summary ?? ''} ${r.quote ?? ''}`), tokenString(r.cues ?? ''), tokenString(r.entities ?? ''), tokenString(r.time_tokens ?? ''))
        }
        db.prepare(`DELETE FROM messages WHERE session_id IN (${ph})`).run(...ids)
        db.prepare(`DELETE FROM episodes_v2 WHERE session_id IN (${ph})`).run(...ids)
        db.prepare(`DELETE FROM episode_aggregates WHERE session_id IN (${ph})`).run(...ids)
        db.prepare(`DELETE FROM episode_detail WHERE session_id IN (${ph})`).run(...ids)
        for (const sid of ids) {
          db.prepare('DELETE FROM meta WHERE key LIKE ?').run(`aggSkipped:${sid}:%`)
          db.prepare('DELETE FROM meta WHERE key LIKE ?').run(`aggRetryAt:${sid}:%`)
        }
        // messages_fts 只重建这一张；根消息 token 保持不变。
        db.exec(`
          DROP TABLE IF EXISTS messages_fts;
          CREATE VIRTUAL TABLE messages_fts USING fts5(tokens, tokenize='unicode61');
        `)
        const insMsg = db.prepare('INSERT INTO messages_fts(rowid, tokens) VALUES (?,?)')
        for (const r of db.prepare('SELECT seq, text FROM messages').all()) insMsg.run(r.seq, tokenString(r.text))
        const after = {
          messages: count('messages'), episodes: count('episodes_v2'), aggregates: count('episode_aggregates'),
        }
        journal?.('subagent-purged', { sessions: ids.length, before, after })
        db.exec('COMMIT')
        return { sessions: ids.length, before, after }
      } catch (e) {
        try { db.exec('ROLLBACK') } catch { /* noop */ }
        throw e
      }
    },
    getMeta(key) {
      const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
      return r?.value
    },
    setMeta(key, value) {
      db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?,?)').run(key, String(value))
    },
    deleteMeta(key) {
      db.prepare('DELETE FROM meta WHERE key = ?').run(key)
    },
    journal(kind, detail) {
      db.prepare('INSERT INTO journal(at, kind, detail) VALUES (?,?,?)').run(Date.now(), kind, JSON.stringify(detail ?? {}))
    },
    count() { return db.prepare('SELECT COUNT(*) AS n FROM messages').get().n },
    close() { db.close() },
    /** FTS5 bigram 查询：OR 各 bigram，返回按 bm25 升序（越负越相关）；rejected 不参与 */
    search(tokens, limit = 50) {
      if (!tokens.length) return []
      const q = tokens.slice(0, 24).map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')
      try {
        return db.prepare(`
          SELECT m.seq, m.session_id, m.role, m.time, m.text, bm25(messages_fts) AS rank
          FROM messages_fts JOIN messages m ON m.seq = messages_fts.rowid
          WHERE messages_fts MATCH ? AND (m.status IS NULL OR m.status != 'rejected')
          ORDER BY rank LIMIT ?
        `).all(q, limit)
      } catch { return [] }
    },

    // ---------- episodes（检索单位）----------
    /** 会话内增量索引：按 (session_id,start_seq,end_seq) UPSERT，内容不变则完全跳过。 */
    indexEpisodes(sessionId, episodes) {
      const keyOf = (e) => `${Number(e.startSeq)}|${Number(e.endSeq)}`
      const incoming = new Map()
      for (const ep of episodes ?? []) incoming.set(keyOf(ep), ep)
      const oldRows = db.prepare('SELECT * FROM episodes_v2 WHERE session_id = ?').all(sessionId)
      const oldByKey = new Map()
      for (const row of oldRows) oldByKey.set(`${row.start_seq}|${row.end_seq}`, row)

      const ins = db.prepare(`INSERT INTO episodes_v2(session_id,start_seq,end_seq,start_at,end_at,title,body,quote,quote_seq,valuable,status,summary,cues,entities,time_tokens,fts_hash)
        VALUES (?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?)`)
      const upd = db.prepare(`UPDATE episodes_v2 SET start_at = ?, end_at = ?, title = ?, body = ?, quote = ?, quote_seq = ?,
        valuable = ?, status = 'active', summary = ?, cues = ?, entities = ?, time_tokens = ?, fts_hash = ?
        WHERE id = ?`)
      const insFts = db.prepare('INSERT INTO episodes_fts(rowid, tokens) VALUES (?,?)')
      const insFts2 = db.prepare('INSERT INTO episodes_fts2(rowid, title, summary, cues, entities, time_tokens) VALUES (?,?,?,?,?,?)')
      const writeFts = (id, ep) => {
        insFts.run(id, tokenString(`${ep.body ?? ''}\n${ep.quote ?? ''}`))
        insFts2.run(id, tokenString(ep.title ?? ''), tokenString(`${ep.summary ?? ''} ${ep.quote ?? ''}`),
          tokenString(ep.cues ?? ''), tokenString(ep.entities ?? ''), tokenString(ep.timeTokens ?? ''))
      }

      db.exec('SAVEPOINT index_episodes')
      try {
        // 已不存在的段：先精确删 FTS，再删内容行。
        for (const row of oldRows) {
          if (incoming.has(`${row.start_seq}|${row.end_seq}`)) continue
          deleteEpisodeFts(row)
          db.prepare('DELETE FROM episodes_v2 WHERE id = ?').run(row.id)
        }
        for (const [key, ep] of incoming) {
          const old = oldByKey.get(key)
          const hash = episodeContentHash(ep)
          if (old && old.fts_hash === hash) continue
          const valuable = ep.valuable === false ? 0 : 1
          if (old) {
            deleteEpisodeFts(old)
            upd.run(ep.startAt ?? null, ep.endAt ?? null, ep.title ?? null, String(ep.body ?? ''),
              ep.quote ?? null, ep.quoteSeq ?? null, valuable, ep.summary ?? '', ep.cues ?? '',
              ep.entities ?? '', ep.timeTokens ?? '', hash, old.id)
            writeFts(Number(old.id), ep)
          } else {
            const r = ins.run(sessionId, ep.startSeq, ep.endSeq, ep.startAt ?? null, ep.endAt ?? null,
              ep.title ?? null, String(ep.body ?? ''), ep.quote ?? null, ep.quoteSeq ?? null, valuable,
              ep.summary ?? '', ep.cues ?? '', ep.entities ?? '', ep.timeTokens ?? '', hash)
            writeFts(Number(r.lastInsertRowid), ep)
          }
        }
        db.exec('RELEASE index_episodes')
      } catch (e) {
        try { db.exec('ROLLBACK TO index_episodes; RELEASE index_episodes') } catch { /* noop */ }
        throw e
      }
      return episodes?.length ?? 0
    },
    /** 两张 episodes FTS 的周期优化；默认最短间隔 6 小时。 */
    optimizeFts({ minIntervalMs = 6 * 60 * 60 * 1000, now = Date.now() } = {}) {
      const last = Number(db.prepare("SELECT value FROM meta WHERE key = 'fts:optimizeAt'").get()?.value ?? 0)
      if (last && now - last < minIntervalMs) return { optimized: false, skipped: 'interval' }
      const counts = () => ({
        docsize: Number(db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_docsize').get()?.n ?? 0),
        idx: Number(db.prepare('SELECT COUNT(*) AS n FROM episodes_fts_idx').get()?.n ?? 0),
      })
      const before = counts()
      db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('optimize')")
      db.exec("INSERT INTO episodes_fts2(episodes_fts2) VALUES('optimize')")
      const after = counts()
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('fts:optimizeAt', ?)").run(String(now))
      journalLocal('fts-optimized', { before, after })
      return { optimized: true, before, after }
    },
    episodeCount() { return db.prepare("SELECT COUNT(*) AS n FROM episodes_v2 WHERE status = 'active'").get().n },
    /** 按 start_seq（即工具里的 #编号）精确找一条 episode；找不到返回 null。 */
    getEpisodeByStartSeq(startSeq) {
      const n = Number(startSeq)
      if (!Number.isFinite(n)) return null
      return db.prepare(`SELECT id, session_id, start_seq, end_seq, start_at, end_at, title, body, summary
        FROM episodes_v2 WHERE start_seq = ? AND status = 'active' LIMIT 1`).get(n) ?? null
    },
    /** 给定一条消息 seq，返回它所属的 episode（原话补底用）。 */
    episodeForSeq(seq) {
      const n = Number(seq)
      if (!Number.isFinite(n)) return null
      return db.prepare(`SELECT id, session_id, start_seq, end_seq, start_at, end_at, title, body, summary
        FROM episodes_v2 WHERE status = 'active' AND start_seq <= ? AND end_seq >= ?
        ORDER BY start_seq DESC LIMIT 1`).get(n, n) ?? null
    },
    /** 给定一条消息 seq，返回它所属 episode 的安放标记（若在改期范围内）。 */
    getEpisodeDetailForSeq(seq) {
      const n = Number(seq)
      if (!Number.isFinite(n)) return null
      return db.prepare(`SELECT e.start_seq, e.end_seq, d.simplified, d.reason, d.updated_at
        FROM episodes_v2 e JOIN episode_detail d ON d.episode_id = CAST(e.start_seq AS TEXT)
        WHERE e.status = 'active' AND e.start_seq <= ? AND e.end_seq >= ?
        ORDER BY e.start_seq DESC LIMIT 1`).get(n, n) ?? null
    },
    /** 写入/撤销降权标记；episode_id 统一用 start_seq 字符串。 */
    setEpisodeDetail({ episodeId, sessionId, simplified = true, reason = null, updatedAt = Date.now() }) {
      db.prepare(`INSERT INTO episode_detail(episode_id, session_id, simplified, reason, updated_at)
        VALUES (?,?,?,?,?)
        ON CONFLICT(episode_id) DO UPDATE SET
          session_id = excluded.session_id,
          simplified = excluded.simplified,
          reason = excluded.reason,
          updated_at = excluded.updated_at`).run(
        String(episodeId), String(sessionId), simplified ? 1 : 0, reason == null ? null : String(reason), Number(updatedAt),
      )
    },
    /** 批量返回被标为 simplified=1 的 start_seq 集合（排序分区用）。 */
    simplifiedStartSeqs(startSeqs) {
      const ids = [...new Set((startSeqs ?? []).map(Number).filter(Number.isFinite))]
      if (!ids.length) return new Set()
      const ph = ids.map(() => '?').join(',')
      const rows = db.prepare(`SELECT episode_id FROM episode_detail
        WHERE simplified = 1 AND episode_id IN (${ph})`).all(...ids.map(String))
      return new Set(rows.map(r => Number(r.episode_id)))
    },
    /** 旧检索（body+quote，baseline 对照用） */
    searchEpisodes(tokens, limit = 20) {
      if (!tokens.length) return []
      const q = tokens.slice(0, 24).map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')
      try {
        return db.prepare(`
          SELECT e.id, e.session_id, e.start_seq, e.end_seq, e.start_at, e.end_at, e.title, e.body, e.quote, e.quote_seq, e.valuable,
                 (SELECT a.kind FROM episode_aggregates a WHERE a.session_id=e.session_id AND a.start_seq=e.start_seq AND a.end_seq=e.end_seq) AS kind,
                 bm25(episodes_fts) AS rank
          FROM episodes_fts JOIN episodes_v2 e ON e.id = episodes_fts.rowid
          WHERE episodes_fts MATCH ? AND e.status = 'active'
          ORDER BY rank LIMIT ?
        `).all(q, limit)
      } catch { return [] }
    },
    /** 新检索（task-23）：分字段 FTS + 字段加权（title 4 / summary 2 / cues 2 / entities 3 / time 1） */
    searchEpisodes2(tokens, limit = 40) {
      if (!tokens.length) return []
      const q = tokens.slice(0, 24).map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')
      try {
        return db.prepare(`
          SELECT e.id, e.session_id, e.start_seq, e.end_seq, e.start_at, e.end_at, e.title, e.body, e.summary, e.cues, e.entities, e.time_tokens,
                 e.quote, e.quote_seq, e.valuable,
                 (SELECT a.kind FROM episode_aggregates a WHERE a.session_id=e.session_id AND a.start_seq=e.start_seq AND a.end_seq=e.end_seq) AS kind,
                 bm25(episodes_fts2, 4.0, 1.0, 3.0, 1.0, 0.0) AS rank
          FROM episodes_fts2 JOIN episodes_v2 e ON e.id = episodes_fts2.rowid
          WHERE episodes_fts2 MATCH ? AND e.status = 'active'
          ORDER BY rank LIMIT ?
        `).all(q, limit)
      } catch { return [] }
    },
    /** 证据：按 episode 的 seq 范围取原文（messages 只做证据） */
    messagesInRange(startSeq, endSeq, limit = 6) {
      return db.prepare(`SELECT seq, role, time, text FROM messages
        WHERE seq BETWEEN ? AND ? AND (status IS NULL OR status != 'rejected')
        ORDER BY seq LIMIT ?`).all(startSeq, endSeq, limit)
    },
    /** memory_redating：所有有 occurred 时间（start_at）的 episode 起点。 */
    episodeStartTimes() {
      return db.prepare(`SELECT start_at FROM episodes_v2
        WHERE status = 'active' AND start_at IS NOT NULL
        ORDER BY start_at`).all()
    },
    /** memory_redating：某天范围内的 episode 与 LLM 聚合摘要（按 occurred 时间升序）。 */
    episodesInDayRange(startAt, endAt) {
      return db.prepare(`
        SELECT e.start_seq, e.end_seq, e.start_at, e.title, e.body, e.summary, e.quote,
               a.title AS agg_title, a.summary AS agg_summary
        FROM episodes_v2 e
        LEFT JOIN episode_aggregates a
          ON a.session_id = e.session_id AND a.start_seq = e.start_seq AND a.end_seq = e.end_seq
        WHERE e.status = 'active' AND e.start_at BETWEEN ? AND ?
        ORDER BY e.start_at, e.start_seq`).all(startAt, endAt)
    },
    // ---------- LLM 聚合缓存 ----------
    getAggregate(sessionId, startSeq, endSeq) {
      return db.prepare('SELECT title, summary, cues, quote, kind, first FROM episode_aggregates WHERE session_id = ? AND start_seq = ? AND end_seq = ?')
        .get(sessionId, startSeq, endSeq) ?? null
    },
    putAggregate(sessionId, startSeq, endSeq, agg) {
      db.prepare(`INSERT OR REPLACE INTO episode_aggregates(session_id, start_seq, end_seq, title, summary, cues, quote, kind, first, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(sessionId, startSeq, endSeq,
        String(agg?.title ?? ''), String(agg?.summary ?? ''),
        Array.isArray(agg?.cues) ? agg.cues.join(' ') : String(agg?.cues ?? ''),
        String(agg?.quote ?? ''), agg?.kind == null ? null : String(agg.kind), agg?.first ? 1 : 0, Date.now())
    },
  }
}
