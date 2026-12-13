/**
 * 模型提出的问题（`ask_user`）：会话中等待回答的问题，以及在问题卡片上提交回答。
 *
 * 等待回答即该会话中有执行中的 `ask_user` 条目，不另记状态：问题随 `tool.started` 出现，随 `tool.finished` 结束，
 * 刷新与重连后由历史页的同一条 step 重建。是否仍可作答由服务端裁决，已结束时 `question.answer` 被拒绝。
 */

import { ASK_USER_TOOL, type QuestionAnswer } from '@qywork/core'
import { client } from './client.ts'
import { setState, state, type TranscriptItem } from './state.ts'

/** 该会话中等待回答的问题；没有时为 null。 */
export function pendingQuestion(conversationId: string | null): TranscriptItem | null {
  if (!conversationId) return null
  const transcript = state.views[conversationId]?.transcript ?? []
  for (let i = transcript.length - 1; i >= 0; i--) {
    const item = transcript[i]!
    if (item.kind === 'tool' && item.toolName === ASK_USER_TOOL && item.status === 'running')
      return item
  }
  return null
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
