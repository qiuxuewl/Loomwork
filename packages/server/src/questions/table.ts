/**
 * 等待回答的问题，按会话划分：`ask_user` 的执行在此等待，界面的回答与输入框的消息在此交付。
 *
 * 只存在于进程内，不写入磁盘：等待与工具的执行同生命期，进程结束时本轮随之中断，
 * 收尾把该 step 写为中断（`settleRunningSteps`），界面的卡片转为只读。问题与回答本身写在该 step 的参数与结果中。
 *
 * 每个会话至多一个：同一会话同时只有一轮，且 `ask_user` 不与其他调用并行。
 * 问题开始等待时发布需要用户关注的事项（`awaiting_user`，正文为第一个问题），窗口不在前台时界面据此显示系统通知。
 */

import type {
  Attachment,
  ConversationId,
  QuestionAnswer,
  QuestionReply,
  UserQuestion,
} from '@qywork/core'
import { answerProblem } from '@qywork/core'
import type { Store } from '@qywork/store'
import type { AskUserPort } from '@qywork/tools'
import { raiseAttention } from '../attention/attention.ts'
import type { EventBus } from '../bus.ts'

interface Waiting {
  stepId: string
  questions: UserQuestion[]
  settle(reply: QuestionReply): void
}

/** 回答被拒绝的原因，与指令回执的取值相同。 */
export type AnswerRefusal = { reason: 'conflict' | 'invalid_payload'; message: string }

export class QuestionTable {
  private readonly waiting = new Map<ConversationId, Waiting>()

  constructor(private readonly deps: { bus: EventBus; store: Store }) {}

  /** 本会话的提问端口。只提供给顶层会话（`run-control.ts` 的 `topLevelPorts`）。 */
  portFor(conversationId: ConversationId): AskUserPort {
    return { ask: (input, signal) => this.wait(conversationId, input, signal) }
  }

  /** 卡片上提交的回答。成功时返回 null。 */
  answer(
    conversationId: ConversationId,
    stepId: string,
    answers: QuestionAnswer[],
  ): AnswerRefusal | null {
    const entry = this.waiting.get(conversationId)
    if (!entry || entry.stepId !== stepId) return { reason: 'conflict', message: '该问题已结束' }
    const problem = answerProblem(entry.questions, answers)
    if (problem) return { reason: 'invalid_payload', message: problem }
    entry.settle({
      answers: answers.map((a) => ({
        selected: [...a.selected],
        ...(a.text?.trim() ? { text: a.text } : {}),
      })),
    })
    return null
  }

  /**
   * 用户在输入框发送的消息作为回答。返回 false 表示该会话没有等待回答的问题，消息照常进入队列或发起一轮。
   * 附件写为路径附在正文之后：回答是一段文字，模型按路径读取附件。
   */
  reply(conversationId: ConversationId, content: string, attachments?: Attachment[]): boolean {
    const entry = this.waiting.get(conversationId)
    if (!entry) return false
    const files = attachments?.length ? `\n附件：${attachments.map((a) => a.path).join('、')}` : ''
    entry.settle({ message: `${content.trim()}${files}`.trim() })
    return true
  }

  private wait(
    conversationId: ConversationId,
    input: { stepId: string; questions: UserQuestion[] },
    signal: AbortSignal,
  ): Promise<QuestionReply> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason)
        return
      }
      if (this.waiting.has(conversationId)) {
        reject(new Error('本会话已有一个问题在等待回答'))
        return
      }
      const abort = () => {
        this.waiting.delete(conversationId)
        reject(signal.reason)
      }
      signal.addEventListener('abort', abort, { once: true })
      this.waiting.set(conversationId, {
        stepId: input.stepId,
        questions: input.questions,
        settle: (reply) => {
          signal.removeEventListener('abort', abort)
          this.waiting.delete(conversationId)
          resolve(reply)
        },
      })
      raiseAttention(this.deps, conversationId, {
        reason: 'awaiting_user',
        detail: input.questions[0]?.question ?? null,
      })
    })
  }
}
