/**
 * 会话全文搜索的查询：切分查询词、组成 FTS 表达式、按会话取最相关的命中、截取命中片段。
 * 索引的结构与写入见迁移 96（`migrations/096-conversation-search.ts`）。
 */

import type {
  ConversationId,
  ConversationSearchHit,
  ConversationSearchResponse,
  MessageId,
  StepId,
  WorkspaceId,
} from '@qywork/core'
import { SEARCH_MIN_CHARS } from '@qywork/core'
import type { Store } from '../db.ts'
import { migration096 } from '../migrations/096-conversation-search.ts'

/** 参与查询的词数上限：每个词是一个短语或一组 trigram，全部按 AND 组合，即须出现在同一条记录（标题、一条消息或一段回复）中。 */
const MAX_TERMS = 8

/** 片段中命中处之前保留的字数与片段的总字数（UTF-16 码元）。 */
const SNIPPET_LEAD = 24
const SNIPPET_LENGTH = 120

/** 按空白切分，去掉短于 `SEARCH_MIN_CHARS` 的词与重复的词（不区分大小写）。 */
export function searchTerms(query: string): string[] {
  const seen = new Set<string>()
  const terms: string[] = []
  for (const word of query.trim().split(/\s+/)) {
    const key = word.toLowerCase()
    if ([...word].length < SEARCH_MIN_CHARS || seen.has(key)) continue
    seen.add(key)
    terms.push(word)
  }
  return terms.slice(0, MAX_TERMS)
}

const phrase = (text: string): string => `"${text.replaceAll('"', '""')}"`

/**
 * FTS 查询表达式。三个字以上的词是一个短语（trigram 的短语即子串）；两个字的词展开为词表中以它开头的
 * trigram，按 OR 组合：正文末尾补有一个换行（迁移 96），每处出现之后都有一个字。
 * 某个两字词在词表中没有任何展开时返回 null：全部词按 AND 组合，不会有结果。
 *
 * 词表按小写比较：trigram 分词默认不区分大小写，写入词表的是折叠为小写的形式。
 */
function matchExpression(store: Store, terms: string[]): string | null {
  const parts: string[] = []
  for (const term of terms) {
    if ([...term].length >= 3) {
      parts.push(phrase(term))
      continue
    }
    const lower = term.toLowerCase()
    const grams = store.db
      .query<{ term: string }, [string, string]>(
        'SELECT term FROM search_vocab WHERE term >= ? AND term <= ?',
      )
      .all(lower, `${lower}\u{10FFFF}`)
    if (grams.length === 0) return null
    parts.push(`(${grams.map((g) => phrase(g.term)).join(' OR ')})`)
  }
  return parts.join(' AND ')
}

interface HitRow {
  kind: ConversationSearchHit['kind']
  ref: string
  conversation_id: ConversationId
  at: number
  title: string
  workspace_id: WorkspaceId
  workspace_name: string
  workspace_root: string
  body: string | null
  message_id: MessageId | null
}

/**
 * 匹配的会话，每个会话取最相关的一处命中（bm25，相同时取较新的），会话之间按同一顺序排列。
 *
 * 范围与侧栏列出的会话相同：用户会话（索引只收录这些）、未归档、所属项目未移除；给出 `workspaceId` 时只取该项目。
 * 已归档的会话不列出：界面打开项目时按列表选择会话，不在列表中的会话无法打开。
 */
export function searchConversations(
  store: Store,
  input: { query: string; limit: number; workspaceId?: WorkspaceId | null },
): ConversationSearchHit[] {
  const terms = searchTerms(input.query)
  if (terms.length === 0) return []
  const match = matchExpression(store, terms)
  if (!match) return []
  const rows = store.db
    .query<HitRow, [Record<string, string | number | null>]>(
      `WITH hits AS (
         SELECT d.kind, d.ref, d.conversation_id, d.created_at AS at, search_fts.rank AS score
         FROM search_fts JOIN search_docs d ON d.id = search_fts.rowid
         WHERE search_fts MATCH $match
       ),
       best AS (
         SELECT h.*, ROW_NUMBER() OVER (
                  PARTITION BY h.conversation_id ORDER BY h.score, h.at DESC
                ) AS n
         FROM hits h JOIN conversations c ON c.id = h.conversation_id
         JOIN workspaces w ON w.id = c.workspace_id
         WHERE c.archived_at IS NULL AND w.removed_at IS NULL
           AND ($workspace IS NULL OR c.workspace_id = $workspace)
       )
       SELECT b.kind, b.ref, b.conversation_id,
              CASE b.kind WHEN 'title' THEN c.updated_at ELSE b.at END AS at,
              c.title, c.workspace_id, w.name AS workspace_name, w.root_path AS workspace_root,
              CASE b.kind
                WHEN 'title' THEN c.title
                WHEN 'message' THEN (SELECT content FROM messages WHERE id = b.ref)
                ELSE (SELECT content FROM steps WHERE id = b.ref)
              END AS body,
              CASE b.kind
                WHEN 'message' THEN b.ref
                WHEN 'step' THEN (SELECT r.user_message_id FROM steps s JOIN runs r ON r.id = s.run_id
                                  WHERE s.id = b.ref)
              END AS message_id
       FROM best b JOIN conversations c ON c.id = b.conversation_id
       JOIN workspaces w ON w.id = c.workspace_id
       WHERE b.n = 1
       ORDER BY b.score, at DESC
       LIMIT $limit`,
    )
    .all({
      $match: match,
      $workspace: input.workspaceId ?? null,
      $limit: Math.max(1, Math.min(50, Math.trunc(input.limit))),
    })
  return rows.map((row) => ({
    conversationId: row.conversation_id,
    title: row.title,
    workspace: { id: row.workspace_id, name: row.workspace_name, rootPath: row.workspace_root },
    kind: row.kind,
    messageId: row.message_id,
    stepId: row.kind === 'step' ? (row.ref as StepId) : null,
    at: row.at,
    ...snippetOf(row.body ?? '', terms),
  }))
}

const escapeRegExp = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
const lowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

/**
 * 命中片段：从第一处命中之前 `SNIPPET_LEAD` 个字开始，取 `SNIPPET_LENGTH` 个字，标出其中各处命中。
 * 按不区分大小写的子串查找，与 trigram 的匹配一致；未找到时（大小写折叠规则不同的字符）取正文开头，不标出。
 * 长的词排在前面：两个词重叠时标出较长的一个。
 */
export function snippetOf(
  body: string,
  terms: string[],
): Pick<ConversationSearchHit, 'snippet' | 'highlights'> {
  const flat = body.replace(/\s+/g, ' ').trim()
  const words = [...terms].sort((a, b) => b.length - a.length).map(escapeRegExp)
  const pattern = new RegExp(words.join('|'), 'giu')
  const first = pattern.exec(flat)
  let start = first ? Math.max(0, first.index - SNIPPET_LEAD) : 0
  let end = Math.min(flat.length, start + SNIPPET_LENGTH)
  // 不在代理对中间截断。
  if (start > 0 && lowSurrogate(flat.charCodeAt(start))) start--
  if (end < flat.length && lowSurrogate(flat.charCodeAt(end))) end++
  const lead = start > 0 ? '…' : ''
  const window = flat.slice(start, end)
  const highlights: [number, number][] = []
  // `matchAll` 从正则的 `lastIndex` 开始查找，`exec` 已把它移到第一处命中之后。
  pattern.lastIndex = 0
  for (const m of window.matchAll(pattern)) {
    highlights.push([lead.length + m.index, lead.length + m.index + m[0].length])
  }
  return { snippet: `${lead}${window}${end < flat.length ? '…' : ''}`, highlights }
}

/** 存量记录的索引补建状态，即迁移 96 分批部分的进度。 */
export function searchIndexState(store: Store): ConversationSearchResponse['index'] {
  return store.migrationState(migration096.id)
}
