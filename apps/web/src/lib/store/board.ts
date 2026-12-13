/**
 * 当前会话的概要清单（子 agent 与画布），由 `/api/conversations/:id/board` 从账本读取。
 *
 * 概要页与输入区上方的运行计数读取同一份：两处各自读取时，计数与清单在两次读取之间不一致。
 *
 * 读取的时机：
 * - 概要页显示期间始终读取；否则只在有忙碌的会话可能是当前会话的子会话时读取：运行中的子 agent 即忙碌的子会话，
 *   而当前会话与会话列表中的会话都不是子会话（列表只含用户会话）。没有这样的会话时运行计数为零，不需要清单。
 * - 清单没有推送，任一会话的忙态变化时重新读取：子 agent 的派发与结束都改变其子会话的忙态，计数只依赖这一项。
 *   概要页显示期间另加它登记的条件（`watchBoardDetail`）：画布清单随工具结束与账本推进变化。
 *   不要把这些条件放入常驻的读取：每结束一次工具调用即读取一次，而输入区常驻显示计数。
 */

import type { ConversationBoardResponse } from '@qywork/core'
import {
  type Accessor,
  createMemo,
  createResource,
  createRoot,
  createSignal,
  onCleanup,
} from 'solid-js'
import { createRefreshKey, loaded } from '../resource.ts'
import { client } from './client.ts'
import { state } from './state.ts'

export type ConversationBoard = ConversationBoardResponse & { scope: string }

/** 概要页登记的附加条件；概要页未显示时为 null。 */
const [detail, setDetail] = createSignal<Accessor<unknown> | null>(null)

function needed(): boolean {
  return (
    detail() !== null ||
    state.busyConversations.some(
      (id) => id !== state.activeConversation && !state.conversations.some((c) => c.id === id),
    )
  )
}

let board: Accessor<ConversationBoard | null> | undefined

/** 首次读取时建立，此后常驻：输入区始终显示计数，不随概要页卸载。 */
function tracked(): Accessor<ConversationBoard | null> {
  board ??= createRoot(() => {
    const key = createRefreshKey(
      () => (needed() ? state.activeConversation : null),
      () => `${state.busyConversations.join(',')}|${String(detail()?.())}`,
    )
    // 结果带上所属会话：切换会话后、新结果到达之前，资源仍保留上一会话的值，按会话核对后才显示。
    const [resource] = createResource(key, async (k) =>
      k.scope === null
        ? null
        : {
            scope: k.scope,
            ...(await client.api<ConversationBoardResponse>(`/api/conversations/${k.scope}/board`)),
          },
    )
    return createMemo(() => {
      const b = loaded(resource)
      return b && b.scope === state.activeConversation ? b : null
    })
  })
  return board
}

/** 当前会话的概要清单。不需要读取、尚未读取，或读取结果属于上一会话时为 null。 */
export function conversationBoard(): ConversationBoard | null {
  return tracked()()
}

/** 概要页挂载期间登记附加的重新读取条件，卸载时撤销。须在组件中调用。 */
export function watchBoardDetail(revision: Accessor<unknown>): void {
  setDetail(() => revision)
  onCleanup(() => setDetail(null))
}

/**
 * 当前会话运行中的子 agent 数与后台命令数。子 agent 是否运行取自忙态（派发方占用子会话时发布），
 * 后台命令取自实时快照（`state.backgroundCommands`），与概要页同一来源。
 */
export function runningBackground(): { subagents: number; commands: number } {
  const subagents =
    conversationBoard()?.subagents.filter((a) => state.busyConversations.includes(a.id)).length ?? 0
  return { subagents, commands: state.backgroundCommands.length }
}
