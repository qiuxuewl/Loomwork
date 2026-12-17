/**
 * 等待回答的问题，按会话划分：`ask_user` 的提问、`submit_plan` 的计划与「自动审批」下的权限确认在此等待，
 * 界面的回答与输入框的消息在此交付。三者是同一张表中的三种问题，回答经同一个 `answer` 校验与交付。
 *
 * 只存在于进程内，不写入磁盘：等待与工具的执行同生命期，进程结束时本轮随之中断，
 * 收尾把该 step 写为中断（`settleRunningSteps`），界面的卡片转为只读。提问与计划的内容与回答写在该 step 的
 * 参数与结果中；权限确认的内容不在参数中，等待期间经 `tool.permission` 发布，刷新后由历史页读取 `pendingPermission`。
 *
 * 每个会话至多一个：同一会话同时只有一轮，`ask_user` 与 `submit_plan` 不与其他调用并行，
 * 声明了命令行的工具（权限确认只针对它们）同样不并行（`ToolSpec.parallelSafe` 缺省为否）。
 * 问题开始等待时发布需要用户关注的事项（`awaiting_user`），窗口不在前台时界面据此显示系统通知。
 */

import { type PortEntry, provide } from '@qywork/agent'
import type {
  Attachment,
  ConversationId,
  PermissionRequest,
  QuestionAnswer,
  QuestionReply,
  StepId,
  UserQuestion,
} from '@qywork/core'
import { answerProblem, PERMISSION_QUESTION, PLAN_CHOICES, PLAN_QUESTION } from '@qywork/core'
import { permissionModeOf, type Store } from '@qywork/store'
import { AskUserPort, ConfirmPort, type ConfirmReply, PlanPort } from '@qywork/tools'
import { raiseAttention } from '../attention/attention.ts'
import type { EventBus } from '../bus.ts'
import { applyConversationMode } from '../conversations/mode.ts'

interface Waiting {
  stepId: string
  questions: UserQuestion[]
  /** 权限确认的内容；提问与计划没有。 */
  permission?: PermissionRequest
  settle(reply: QuestionReply): void
}

/** 回答被拒绝的原因，与指令回执的取值相同。 */
export type AnswerRefusal = { reason: 'conflict' | 'invalid_payload'; message: string }

export class QuestionTable {
  private readonly waiting = new Map<ConversationId, Waiting>()

  constructor(private readonly deps: { bus: EventBus; store: Store }) {}

  /** 本会话的提问、权限确认与计划审批端口。只提供给顶层会话（`run-control.ts` 的 `topLevelPorts`）。 */
  portsFor(conversationId: ConversationId): PortEntry[] {
    return [
      provide(AskUserPort, {
        ask: (input, signal) =>
          this.wait(conversationId, input, input.questions[0]?.question ?? null, signal),
      }),
      provide(ConfirmPort, {
        confirm: (input, signal) => this.confirm(conversationId, input, signal),
      }),
      provide(PlanPort, { review: (input, signal) => this.review(conversationId, input, signal) }),
    ]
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
   * 对计划与权限确认，消息即不批准、不允许，正文作为用户的意见交给模型。
   */
  reply(conversationId: ConversationId, content: string, attachments?: Attachment[]): boolean {
    const entry = this.waiting.get(conversationId)
    if (!entry) return false
    const files = attachments?.length ? `\n附件：${attachments.map((a) => a.path).join('、')}` : ''
    entry.settle({ message: `${content.trim()}${files}`.trim() })
    return true
  }

  /** 本会话等待用户确认的调用，供历史页的快照（`live.permission`）使用；没有时为 null。 */
  pendingPermission(
    conversationId: ConversationId,
  ): ({ stepId: StepId } & PermissionRequest) | null {
    const entry = this.waiting.get(conversationId)
    return entry?.permission ? { stepId: entry.stepId as StepId, ...entry.permission } : null
  }

  /**
   * 权限确认：等待期间发布 `tool.permission`，结束时（作答或中止）发布 `request: null`，
   * 界面据此显示与撤下卡片上的确认。序号 0 即允许，其余回答与输入框的消息都按拒绝处理。
   */
  private async confirm(
    conversationId: ConversationId,
    input: { stepId: string; request: PermissionRequest },
    signal: AbortSignal,
  ): Promise<ConfirmReply> {
    const publish = (request: PermissionRequest | null) =>
      this.deps.bus.publish(
        { type: 'tool.permission', stepId: input.stepId as StepId, request },
        conversationId,
      )
    const reply = this.wait(
      conversationId,
      { stepId: input.stepId, questions: [PERMISSION_QUESTION], permission: input.request },
      input.request.command,
      signal,
    )
    // 等待已登记（`wait` 同步登记）之后再发布：界面收到事件即可作答，作答时表中必须已有该项。
    const registered = this.waiting.get(conversationId)?.stepId === input.stepId
    if (registered) publish(input.request)
    try {
      const answered = await reply
      if ('message' in answered) return { allowed: false, message: answered.message }
      return answered.answers[0]?.selected[0] === 0
        ? { allowed: true }
        : { allowed: false, message: answered.answers[0]?.text?.trim() || null }
    } finally {
      if (registered) publish(null)
    }
  }

  /**
   * 计划审批：会话不在计划模式时不等待。批准时先经 `applyConversationMode` 改为所选模式并广播，再返回：
   * 工具返回之后的下一次调用即按新模式裁决。模式只在此处、用户作答之后修改。
   */
  private async review(
    conversationId: ConversationId,
    input: { stepId: string },
    signal: AbortSignal,
  ) {
    const mode = permissionModeOf(this.deps.store, conversationId)
    if (mode !== 'plan') return { kind: 'not_plan' as const, mode }
    const answered = await this.wait(
      conversationId,
      { stepId: input.stepId, questions: [PLAN_QUESTION] },
      PLAN_QUESTION.question,
      signal,
    )
    if ('message' in answered) return { kind: 'revise' as const, feedback: answered.message }
    const answer = answered.answers[0]
    const chosen = PLAN_CHOICES[answer?.selected[0] ?? -1]?.mode ?? null
    if (chosen === null) {
      return { kind: 'revise' as const, feedback: answer?.text?.trim() || null }
    }
    applyConversationMode(this.deps, conversationId, chosen)
    return { kind: 'approved' as const, mode: chosen }
  }

  private wait(
    conversationId: ConversationId,
    input: { stepId: string; questions: UserQuestion[]; permission?: PermissionRequest },
    detail: string | null,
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
        ...(input.permission ? { permission: input.permission } : {}),
        settle: (reply) => {
          signal.removeEventListener('abort', abort)
          this.waiting.delete(conversationId)
          resolve(reply)
        },
      })
      raiseAttention(this.deps, conversationId, { reason: 'awaiting_user', detail })
    })
  }
}
