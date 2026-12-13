/**
 * 会话全文搜索：查询接口、搜索框的开关，以及打开命中之后在会话流中定位到该条的请求。
 */

import type { ConversationSearchHit, ConversationSearchResponse } from '@qywork/core'
import { createSignal } from 'solid-js'
import { openConversationIn, selectConversation } from './actions.ts'
import { client } from './client.ts'
import { workspace } from './ui.ts'

/** 一次查询返回的会话数上限。 */
export const SEARCH_LIMIT = 20

/** 全部项目范围内的查询（`GET /api/search`）。 */
export function searchConversations(
  query: string,
  signal?: AbortSignal,
): Promise<ConversationSearchResponse> {
  return client.api<ConversationSearchResponse>(
    `/api/search?q=${encodeURIComponent(query)}&limit=${SEARCH_LIMIT}`,
    signal ? { signal } : undefined,
  )
}

/** 搜索框是否打开。左栏的入口与 Ctrl+K 共用。 */
export const [searchOpen, setSearchOpen] = createSignal(false)

/**
 * 待定位的命中：会话打开、首页历史读取完成之后，由显示该会话的会话流（`conversation-scroll.ts`）取走并定位。
 * `target` 是会话流中行的 id：用户消息与运行中追加的输入为 `data-turn`，模型正文为 `data-step`。
 */
const [pendingReveal, setPendingReveal] = createSignal<{
  conversationId: string
  target: string
} | null>(null)

/**
 * 取走该会话待定位的条目；属于其他会话的请求保留。读取信号：在 effect 中调用时，新的请求到达即重新执行。
 */
export function takeReveal(conversationId: string): string | null {
  const pending = pendingReveal()
  if (pending?.conversationId !== conversationId) return null
  setPendingReveal(null)
  return pending.target
}

/**
 * 打开命中所在的会话，命中不在标题上时定位到该条。会话属于另一个项目时先切换到该项目，
 * 与左栏点击另一个项目中的会话是同一条路径（`openConversationIn`）。
 */
export async function openSearchHit(hit: ConversationSearchHit): Promise<void> {
  const target = hit.stepId ?? hit.messageId
  setPendingReveal(target ? { conversationId: hit.conversationId, target } : null)
  if (hit.workspace.id === workspace()?.id) await selectConversation(hit.conversationId)
  else await openConversationIn(hit.workspace, hit.conversationId)
}
