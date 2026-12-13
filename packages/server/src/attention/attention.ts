/**
 * 需要用户关注的事项（`conversation.attention`）的唯一生产者：顶层会话的一轮结束、目标结束、等待用户处理。
 *
 * 界面的系统通知与手机推送（`cloud/notify.ts`）都只读取本模块发布的事件。不要在消费方另行判定 run 事件：
 * 两处各自判定时，同一轮在电脑上与手机上得到不同的结论。
 *
 * 调用点都在 `run-control.ts`：一轮收尾（`startRun` 的 finally，经 `roundAttention` 归类）、应用更新期间被拒绝的启动
 * （`startRun` 占位失败时）与目标停止（`stopGoal`）。
 * 模型向用户提问的能力接入时，由其服务端端口在问题等待回答时调用 `raiseAttention`，`reason` 为 `awaiting_user`，
 * `detail` 为问题正文；不要另设事件类型。
 */

import {
  type AgentEvent,
  type AttentionReason,
  type ConversationId,
  log,
  type StopReason,
} from '@qywork/core'
import { getConversation, type Store, workspaceOf } from '@qywork/store'
import type { EventBus } from '../bus.ts'

export interface Attention {
  reason: AttentionReason
  detail?: string | null
  /** 见 `ConversationAttentionEvent.continuing`。 */
  continuing?: boolean
}

/**
 * 为一条会话发布需要用户关注的事项。子会话（子 agent、团队成员）不发布：它们的一轮属于派发它的会话，
 * 发布后一次带子 agent 的任务会产生多条通知。
 *
 * 读取账本失败时只记录日志，不抛出：调用点位于一轮的收尾与目标的停止之中，抛出时其后的收尾步骤不执行。
 */
export function raiseAttention(
  deps: { bus: EventBus; store: Store },
  conversationId: ConversationId,
  attention: Attention,
): void {
  let conversation: ReturnType<typeof getConversation>
  let ws: ReturnType<typeof workspaceOf>
  try {
    conversation = getConversation(deps.store, conversationId)
    ws = workspaceOf(deps.store, conversationId)
  } catch (err) {
    log.warn(
      'attention',
      `会话未能读取，本次不发出：${err instanceof Error ? err.message : String(err)}`,
      {
        conversationId,
      },
    )
    return
  }
  if (!conversation || conversation.parentConversationId || !ws) return
  deps.bus.publish({
    type: 'conversation.attention',
    conversationId,
    workspace: { id: ws.id, rootPath: ws.rootPath, name: ws.name },
    title: conversation.title || '新对话',
    reason: attention.reason,
    ...(attention.detail ? { detail: attention.detail } : {}),
    ...(attention.continuing ? { continuing: true as const } : {}),
  })
}

/** `run.finished` 的状态。 */
export type RoundStatus = Extract<AgentEvent, { type: 'run.finished' }>['status']

/** 一轮收尾时的事实。 */
export interface RoundOutcome {
  /** 本轮被用户停止：中止信号已触发，或停止原因为 `user_interrupt`。 */
  interrupted: boolean
  /** `run.finished` 的状态。本轮没有 `run.finished`（开始之前被拒绝、在循环之外抛出）时为 null。 */
  status: RoundStatus | null
  stopReason: StopReason | null
  /** `run.error` 的正文；没有时为停止依据（待办受阻的条件、无进展的判据）。 */
  detail: string | null
}

/**
 * 一轮收尾的归类。用户停止的一轮返回 null。
 *
 * 状态不是 `done` 的一轮一律按出错处理，包括没有 `run.finished` 的一轮：未找到项目目录、未配置模型与
 * 在循环之外抛出的错误都在本轮开始之前或之外结束，同样需要用户处理。
 */
export function roundAttention(round: RoundOutcome): Attention | null {
  if (round.interrupted || round.status === 'interrupted') return null
  if (round.status === 'done') {
    return round.stopReason === 'awaiting_user'
      ? { reason: 'awaiting_user', detail: round.detail }
      : { reason: 'finished' }
  }
  return { reason: 'failed', detail: round.detail }
}
