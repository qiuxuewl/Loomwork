/** 模型提出的问题：在问题卡片上提交回答。输入框发送的消息作为回答见 `messages.ts` 的 `message.send`。 */

import { handlers } from './handler.ts'
import { reject } from './reject.ts'

export const questionCommands = handlers({
  'question.answer': {
    handle(cmd, deps) {
      // 问题已回答、本轮已停止或已随进程结束时等待表中没有它，如实拒绝：静默返回时卡片停留在可作答状态。
      const refusal = deps.questions
        ? deps.questions.answer(cmd.conversationId, cmd.stepId, cmd.answers)
        : { reason: 'conflict' as const, message: '该问题已结束' }
      if (refusal) reject(deps.ws, cmd.type, refusal.reason, refusal.message)
    },
  },
})
