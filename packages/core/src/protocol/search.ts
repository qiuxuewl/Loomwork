/**
 * 会话全文搜索的响应（`GET /api/search?q=&limit=&workspace=`）。写入方是 store 的查询，发送方是 server，渲染方是侧栏的搜索面板。
 */

import type { ConversationId, MessageId, StepId, WorkspaceId } from '../domain/ids.ts'

/**
 * 查询中每个词的最短字数（按 Unicode 码点），更短的词不参与查询。两个字的词按索引词表展开为以它开头的 trigram；
 * 单字展开为数百至上千个 trigram，2.7 万条、37 MB 正文上实测单字查询 0.07–2.5 秒，两字 8–153 毫秒（常见英文双字母最慢）。
 */
export const SEARCH_MIN_CHARS = 2

/** 一个匹配的会话及其最相关的一处命中。 */
export interface ConversationSearchHit {
  conversationId: ConversationId
  title: string
  workspace: { id: WorkspaceId; name: string; rootPath: string }
  /** 命中所在：会话标题、用户消息，或 run 中的一条 step（模型正文、运行中追加的用户输入）。 */
  kind: 'title' | 'message' | 'step'
  /** 命中所在的用户消息，即历史分页的单位；`step` 为它所属轮次的发起消息。标题命中为 null。 */
  messageId: MessageId | null
  /** `step` 命中的 step；其余为 null。 */
  stepId: StepId | null
  /** 命中所在条目的时间；标题命中为会话的最近修改时间。 */
  at: number
  /** 命中处前后的一段正文，空白合并为一个空格，截断处以「…」标出。 */
  snippet: string
  /** `snippet` 中各处命中的 `[起, 止)`，按 UTF-16 码元计。 */
  highlights: [number, number][]
}

export interface ConversationSearchResponse {
  /** 按相关度排序，相关度相同时较新的在前。 */
  hits: ConversationSearchHit[]
  /**
   * 存量记录的索引补建状态。`complete` 为 false 时，补建尚未处理到的记录不会命中；`progress` 是估算的比例（0–1）。
   */
  index: { complete: boolean; progress: number }
}
