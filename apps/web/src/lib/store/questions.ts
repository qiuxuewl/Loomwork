/**
 * 等待用户回答的问题：模型提出的问题（`ask_user`）、提交的计划（`submit_plan`）与「自动审批」下的权限确认，
 * 以及在卡片上提交回答。
 *
 * 提问与计划等待回答即该会话中有执行中的对应条目，不另记状态：内容随 `tool.started` 出现，随 `tool.finished` 结束，
 * 刷新与重连后由历史页的同一条 step 重建。权限确认的内容不在条目中，取视图的 `permission`（`tool.permission` 与
 * 历史页的 `live.permission`）。是否仍可作答由服务端裁决，已结束时 `question.answer` 被拒绝。
 */

import {
  ASK_USER_TOOL,
  type PermissionRequest,
  type QuestionAnswer,
  SUBMIT_PLAN_TOOL,
} from '@qywork/core'
import { client } from './client.ts'
import { setState, state, type TranscriptItem } from './state.ts'

/** 条目本身即问题的工具：执行中即等待回答。 */
const ANSWERED_TOOLS: ReadonlySet<string> = new Set([ASK_USER_TOOL, SUBMIT_PLAN_TOOL])

/** 该会话中等待回答的问题、计划或权限确认所在的条目；没有时为 null。 */
export function pendingQuestion(conversationId: string | null): TranscriptItem | null {
  if (!conversationId) return null
  const view = state.views[conversationId]
  const transcript = view?.transcript ?? []
  const confirming = view?.permission?.stepId
  for (let i = transcript.length - 1; i >= 0; i--) {
    const item = transcript[i]!
    if (
      item.kind === 'tool' &&
      item.status === 'running' &&
      (ANSWERED_TOOLS.has(item.toolName ?? '') || item.id === confirming)
    )
      return item
  }
  return null
}

/** 该条目等待的权限确认；条目不在执行中或没有等待确认时为 null。会话取条目所在的视图，理由同 `answerQuestion`。 */
export function permissionPrompt(item: TranscriptItem): PermissionRequest | null {
  if (item.kind !== 'tool' || item.status !== 'running') return null
  for (const view of Object.values(state.views)) {
    const p = view?.permission
    if (p?.stepId === item.id) return { reason: p.reason, command: p.command }
  }
  return null
}

/** 全部视图中等待权限确认的 step id。会话流据此使这些条目不并入工具组：并入折叠后确认按钮不可见。 */
export function confirmingSteps(): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const view of Object.values(state.views)) {
    if (view?.permission) ids.add(view.permission.stepId)
  }
  return ids
}

/** 问题卡片的元素 id，输入区上方的提示据此滚动到卡片。 */
export function questionAnchor(stepId: string): string {
  return `question-${stepId}`
}

/**
 * 提交卡片上的回答。返回指令是否已发出；被拒绝时由指令回执显示原因。
 * 会话取卡片所在的视图：按 step 查找，不取当前会话，右侧面板中的会话与当前会话可以不同。
 */
export function answerQuestion(stepId: string, answers: QuestionAnswer[]): boolean {
  const conversationId = Object.keys(state.views).find((id) =>
    state.views[id]?.transcript.some((item) => item.id === stepId),
  )
  if (!conversationId) return false
  setState('notice', null)
  return client.send({
    type: 'question.answer',
    conversationId: conversationId as never,
    stepId,
    answers,
  })
}
