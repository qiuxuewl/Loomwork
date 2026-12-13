import type { Database } from 'bun:sqlite'
import { type Migration, SCAN_ROWS } from './shared.ts'

/**
 * 会话全文搜索的索引：会话标题、用户输入与模型正文。
 *
 * 被搜索的正文都在主库（`conversations.title`、`messages.content`、`steps.content`），索引放在同一个库中：
 * 触发器只能写入同一个库的表，索引与正文在同一事务中提交，删除会话、撤回经外键级联删除的行同样触发下方的删除触发器。
 *
 * - `search_fts` 是 fts5 表（trigram 分词）。命中片段在查询时从来源行截取，不读取索引中的正文。
 *   不使用 contentless（`content=''`）：删除行需要 `contentless_delete`（SQLite 3.43），macOS 上 Bun 使用系统自带的 SQLite，
 *   版本随系统；本迁移只依赖 fts5 与 trigram 分词（3.34）。代价是索引另存一份正文。写入用 `INSERT OR REPLACE`：同一行重写时先删除旧行。
 * - `search_docs` 是 FTS 行号与来源行的对应。行号不能取来源表的 rowid：这些表的主键是 TEXT，VACUUM 可能重排 rowid。
 *   使用 AUTOINCREMENT，删除后不复用行号。`size` 是已写入索引的正文字符数：正文只追加，长度不同即需要重写该行。
 * - `search_vocab` 是索引的词表（fts5vocab）：两个字的查询据此展开为以它开头的 trigram。
 *
 * 只索引用户会话（`source IS NULL`）中的内容；用户输入不含回执（`origin`）与执行事实（`notice`）。
 *
 * 模型正文在一条 text step 结束时写入索引，不在每次追加时写入：逐段重写整条正文的耗时随长度平方增长
 * （20 条 8000 字的回复按 10 字一段追加，实测 40 秒，不带索引 1 秒）。step 结束的判据有两个：
 * 同一 run 插入下一条 step（`search_step_close`），或 run 进入终态（`search_run_end`，最后一条）。
 *
 * 分批部分补建本迁移之前已有的行。起点编码为 `阶段 × 2^40 + rowid`，三个阶段依次为标题、消息、step。
 */

type Kind = 'title' | 'message' | 'step'

interface Source {
  kind: Kind
  table: string
  /** 来源表的 rowid 列，分批补建按它划分区间。 */
  rowid: string
  /** 可搜索的行：`ref`、`conversation_id`、`at`、`body`、`ord`（rowid）。`where` 是附加条件。 */
  rows: (where: string) => string
}

/** 用户本人的输入：没有来源（回执）、不是执行事实。payload 不是合法 JSON 时按没有这两个字段处理。 */
function userInput(payload: string): string {
  const valid = `CASE WHEN json_valid(${payload}) THEN ${payload} END`
  return `json_extract(${valid}, '$.origin') IS NULL AND COALESCE(json_extract(${valid}, '$.notice'), 0) = 0`
}

const TITLE: Source = {
  kind: 'title',
  table: 'conversations',
  rowid: 'c.rowid',
  rows: (where) =>
    `SELECT c.id AS ref, c.id AS conversation_id, c.created_at AS at, c.title AS body, c.rowid AS ord
     FROM conversations c WHERE c.source IS NULL AND c.title <> '' AND ${where}`,
}

const MESSAGE: Source = {
  kind: 'message',
  table: 'messages',
  rowid: 'm.rowid',
  rows: (where) =>
    `SELECT m.id AS ref, m.conversation_id AS conversation_id, m.created_at AS at, m.content AS body, m.rowid AS ord
     FROM messages m JOIN conversations c ON c.id = m.conversation_id
     WHERE m.origin IS NULL AND m.content <> '' AND c.source IS NULL AND ${where}`,
}

const STEP: Source = {
  kind: 'step',
  table: 'steps',
  rowid: 's.rowid',
  rows: (where) =>
    `SELECT s.id AS ref, r.conversation_id AS conversation_id, s.created_at AS at, s.content AS body, s.rowid AS ord
     FROM steps s JOIN runs r ON r.id = s.run_id JOIN conversations c ON c.id = r.conversation_id
     WHERE c.source IS NULL AND s.content <> ''
       AND (s.kind = 'text' OR (s.kind = 'user' AND ${userInput('s.payload')})) AND ${where}`,
}

/** 分批补建的阶段顺序。 */
const SOURCES: readonly Source[] = [TITLE, MESSAGE, STEP]

/**
 * 把 `where` 选出的可搜索行写入索引：没有对应行时新建，正文长度与已写入的不同时重写。
 * 触发器与分批补建执行同一组语句，可搜索的范围只在 `Source.rows` 中定义一次。
 *
 * 正文末尾补一个换行再写入：两个字的查询按「以它开头的 trigram」检索，位于正文末尾的两个字没有这样的 trigram。
 *
 * 来源行必须是外层循环：写入索引用 CROSS JOIN 固定顺序，记录长度用 upsert 而不是 `UPDATE … FROM`。
 * 两处按普通写法时查询计划以 `search_docs` 为外层，每执行一次扫描该类的全部索引行，补建的耗时随已补建的行数平方增长
 * （2.7 万条、37 MB 正文实测 278 秒，单批最长 8.4 秒）。
 */
function refresh(source: Source, where: string): string[] {
  const rows = source.rows(where)
  return [
    `INSERT OR IGNORE INTO search_docs (kind, ref, conversation_id, created_at, size)
     SELECT '${source.kind}', ref, conversation_id, at, -1 FROM (${rows})`,
    `INSERT OR REPLACE INTO search_fts (rowid, body)
     SELECT d.id, e.body || char(10) FROM (${rows}) e
     CROSS JOIN search_docs d ON d.kind = '${source.kind}' AND d.ref = e.ref
     WHERE d.size <> length(e.body)`,
    `INSERT INTO search_docs (kind, ref, conversation_id, created_at, size)
     SELECT '${source.kind}', ref, conversation_id, at, length(body) FROM (${rows}) WHERE true
     ON CONFLICT (kind, ref) DO UPDATE SET size = excluded.size WHERE size <> excluded.size`,
  ]
}

function remove(kind: Kind, ref: string): string[] {
  return [
    `DELETE FROM search_fts WHERE rowid = (SELECT id FROM search_docs WHERE kind = '${kind}' AND ref = ${ref})`,
    `DELETE FROM search_docs WHERE kind = '${kind}' AND ref = ${ref}`,
  ]
}

const TERMINAL = `('done','failed','interrupted')`

/** 本迁移创建的触发器：名称 → 定义。`search/search.test.ts` 检查完整迁移后的库中仍有这些触发器。 */
const SEARCH_TRIGGERS: Record<string, string> = {
  search_title_insert: `AFTER INSERT ON conversations WHEN new.source IS NULL AND new.title <> ''
    BEGIN ${refresh(TITLE, 'c.id = new.id').join(';\n')}; END`,
  search_title_update: `AFTER UPDATE OF title ON conversations WHEN new.source IS NULL
    BEGIN ${[...remove('title', 'old.id'), ...refresh(TITLE, 'c.id = new.id')].join(';\n')}; END`,
  search_title_delete: `AFTER DELETE ON conversations WHEN old.source IS NULL
    BEGIN ${remove('title', 'old.id').join(';\n')}; END`,
  search_message_insert: `AFTER INSERT ON messages WHEN new.origin IS NULL AND new.content <> ''
    BEGIN ${refresh(MESSAGE, 'm.id = new.id').join(';\n')}; END`,
  search_message_delete: `AFTER DELETE ON messages WHEN old.origin IS NULL
    BEGIN ${remove('message', 'old.id').join(';\n')}; END`,
  // 插入时已有正文的 step：用户的追加输入、分支复制的记录。流式的 text step 插入时正文为空。
  search_step_insert: `AFTER INSERT ON steps WHEN new.kind IN ('text','user') AND new.content <> ''
    BEGIN ${refresh(STEP, 's.id = new.id').join(';\n')}; END`,
  // 同一 run 中的上一条 step 不再追加正文。
  search_step_close: `AFTER INSERT ON steps
    BEGIN ${refresh(
      STEP,
      `s.kind = 'text' AND s.id = (SELECT id FROM steps WHERE run_id = new.run_id AND seq < new.seq ORDER BY seq DESC LIMIT 1)`,
    ).join(';\n')}; END`,
  search_step_delete: `AFTER DELETE ON steps WHEN old.kind IN ('text','user')
    BEGIN ${remove('step', 'old.id').join(';\n')}; END`,
  // run 结束时其最后一条 step 不再追加正文。
  search_run_end: `AFTER UPDATE OF status ON runs
    WHEN new.status IN ${TERMINAL} AND old.status NOT IN ${TERMINAL}
    BEGIN ${refresh(
      STEP,
      `s.kind = 'text' AND s.id = (SELECT id FROM steps WHERE run_id = new.id ORDER BY seq DESC LIMIT 1)`,
    ).join(';\n')}; END`,
}

/** 起点的阶段间距：`阶段 × PHASE_SPAN + rowid`。rowid 不会达到该值。 */
const PHASE_SPAN = 2 ** 40

/**
 * 每批写入索引的正文字节数上限。批在服务线程上同步执行，上限决定补建期间请求最多等待多久：
 * 37 MB 正文的账本实测每批中位数 95 毫秒、最长 0.25 秒，共 56 秒（2026-12-13，本机另有负载）。
 * 不要按行数分批：一条 text step 的正文从数十字节到数十 KB，5000 行一批实测耗时 3.6 秒。
 * 单行超过上限时该批只含这一行。
 */
const BATCH_BYTES = 64 * 1024

function backfill(db: Database, after: number): number | null {
  let phase = Math.floor(after / PHASE_SPAN)
  let from = after % PHASE_SPAN
  let budget = BATCH_BYTES
  for (; phase < SOURCES.length; phase++, from = 0) {
    const source = SOURCES[phase]!
    const range = `${source.rowid} > $from AND ${source.rowid} <= $end`
    let end = from + SCAN_ROWS
    const sizes = db
      .query<{ ord: number; bytes: number }, [{ $from: number; $end: number }]>(
        `SELECT ord, length(CAST(body AS BLOB)) AS bytes FROM (${source.rows(range)}) ORDER BY ord`,
      )
      .all({ $from: from, $end: end })
    for (const row of sizes) {
      budget -= row.bytes
      if (budget <= 0) {
        end = row.ord
        break
      }
    }
    for (const sql of refresh(source, range)) db.query(sql).run({ $from: from, $end: end })
    // 每批至多扫描一个区间；本阶段的表扫描完时进入下一阶段，同一批继续。
    if (budget <= 0 || db.query(`SELECT 1 FROM ${source.table} WHERE rowid > ? LIMIT 1`).get(end)) {
      return phase * PHASE_SPAN + end
    }
  }
  return null
}

/** 按各来源表的最大 rowid 估算：已完成的阶段计满，当前阶段计到起点。 */
function backfillProgress(db: Database, after: number): number {
  const phase = Math.floor(after / PHASE_SPAN)
  const from = after % PHASE_SPAN
  const sizes = SOURCES.map(
    (s) =>
      db.query<{ n: number }, []>(`SELECT COALESCE(MAX(rowid), 0) AS n FROM ${s.table}`).get()?.n ??
      0,
  )
  const total = sizes.reduce((a, b) => a + b, 0)
  if (total === 0) return 0
  const done = sizes.slice(0, phase).reduce((a, b) => a + b, 0) + Math.min(from, sizes[phase] ?? 0)
  return done / total
}

export const migration096: Migration = {
  id: 96,
  name: 'conversation_search',
  sql: /* sql */ `
CREATE TABLE search_docs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  kind            TEXT NOT NULL CHECK (kind IN ('title','message','step')),
  ref             TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  size            INTEGER NOT NULL,
  UNIQUE (kind, ref)
);
CREATE VIRTUAL TABLE search_fts USING fts5(body, tokenize = 'trigram');
CREATE VIRTUAL TABLE search_vocab USING fts5vocab(search_fts, 'row');
`,
  apply: (db) => {
    for (const [name, body] of Object.entries(SEARCH_TRIGGERS)) {
      db.run(`CREATE TRIGGER ${name} ${body}`)
    }
  },
  background: (db, _content, after) => backfill(db, after),
  progress: backfillProgress,
}
