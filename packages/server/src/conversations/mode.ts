/**
 * 修改会话的权限模式并广播。输入区的模式开关（`conversation.setMode`）与计划的批准（`questions/table.ts`）
 * 经同一个函数写入：两处各写一份时，其中一处遗漏广播，另一端界面显示的模式与裁决所用的模式不一致。
 */

import type { ConversationId, PermissionMode } from '@qywork/core'
import { type Store, setConversationMode } from '@qywork/store'
import type { EventBus } from '../bus.ts'

/** 返回 false 表示会话不存在，没有写入也没有广播。 */
export function applyConversationMode(
  deps: { store: Store; bus: EventBus },
  conversationId: ConversationId,
  mode: PermissionMode,
): boolean {
  const updated = setConversationMode(deps.store, conversationId, mode)
  if (!updated) return false
  // 广播而不是只回复发起方：手机端与桌面端可能同时打开该会话。
  deps.bus.publish(
    {
      type: 'conversation.updated',
      conversationId: updated.id,
      provider: updated.provider,
      model: updated.model,
      title: updated.title,
      mode: updated.mode,
      updatedAt: updated.updatedAt,
    },
    conversationId,
  )
  return true
}
