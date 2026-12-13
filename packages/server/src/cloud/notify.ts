/**
 * 一轮结束时经隧道上送通知，云端据此向手机推送。
 *
 * 只读取 `conversation.attention`（`attention/attention.ts`），不自行判定 run 事件：顶层会话、每轮一条与
 * 用户停止的一轮不上送都由生产方保证。云端只识别一轮的完成与出错两种推送：等待用户处理的一轮按完成上送；
 * 目标的结束不上送，目标接管的每一轮照常上送（`continuing` 不影响手机推送）。
 */

import type { AttentionReason, TunnelNotifyEvent } from '@qywork/core'
import type { EventBus } from '../bus.ts'

export type NotifySink = (event: TunnelNotifyEvent, conversationId: string, title: string) => void

const TUNNEL_EVENT: Record<AttentionReason, TunnelNotifyEvent | null> = {
  finished: 'run.finished',
  awaiting_user: 'run.finished',
  failed: 'run.error',
  goal_completed: null,
  goal_stopped: null,
}

export function watchRunEnds(bus: EventBus, send: NotifySink): () => void {
  return bus.subscribe({
    id: `run-notify-${crypto.randomUUID()}`,
    origin: 'cli',
    conversations: null,
    send(frame) {
      const event = frame.event
      if (event.type !== 'conversation.attention') return
      const tunnel = TUNNEL_EVENT[event.reason]
      if (tunnel) send(tunnel, event.conversationId, event.title)
    },
  })
}
