/**
 * 覆盖范围：`cloud/notify.ts`。事件经真实的 `EventBus` 发布；`conversation.attention` 的生产规则由
 * `attention/attention.test.ts` 覆盖。
 */

import { expect, test } from 'bun:test'
import type { AttentionReason, ConversationAttentionEvent, ConversationId } from '@qywork/core'
import { EventBus } from '../bus.ts'
import { watchRunEnds } from './notify.ts'

const attention = (
  reason: AttentionReason,
  extra: Partial<ConversationAttentionEvent> = {},
): ConversationAttentionEvent => ({
  type: 'conversation.attention',
  conversationId: 'cv_top' as ConversationId,
  workspace: { id: 'ws_1' as never, rootPath: '/ws', name: 'ws' },
  title: '整理报表',
  reason,
  ...extra,
})

function watch() {
  const bus = new EventBus()
  const sent: string[] = []
  const off = watchRunEnds(bus, (event, conversationId, title) =>
    sent.push(`${event} ${conversationId} ${title}`),
  )
  return { bus, sent, off }
}

test('一轮的完成与等待用户处理按完成上送，出错按出错上送；目标接管的一轮照常上送', () => {
  const { bus, sent } = watch()
  bus.publish(attention('finished'))
  bus.publish(attention('awaiting_user', { detail: '需要密码' }))
  bus.publish(attention('failed', { continuing: true }))
  expect(sent).toEqual([
    'run.finished cv_top 整理报表',
    'run.finished cv_top 整理报表',
    'run.error cv_top 整理报表',
  ])
})

test('目标的结束与 run 事件不上送', () => {
  const { bus, sent } = watch()
  bus.publish(attention('goal_completed'))
  bus.publish(attention('goal_stopped', { detail: '仓库中没有测试' }))
  bus.publish(
    {
      type: 'run.error',
      runId: 'r1' as never,
      code: 'internal_error',
      message: 'x',
    },
    'cv_top' as ConversationId,
  )
  expect(sent).toEqual([])
})

test('取消订阅后不再上送', () => {
  const { bus, sent, off } = watch()
  off()
  bus.publish(attention('finished'))
  expect(sent).toEqual([])
})
