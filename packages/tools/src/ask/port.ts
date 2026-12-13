import { definePort } from '@qywork/agent'
import type { QuestionReply, UserQuestion } from '@qywork/core'

/**
 * 向用户提问的端口：把问题交给界面并等待回答。
 *
 * 只由服务端提供给顶层会话：成员会话与子 agent 没有面向用户的界面，`qy exec` 与交互模式没有可作答的卡片，
 * 这些场合不提供端口，`ask_user` 不注册。
 */
export interface AskUserPort {
  /**
   * 等待 `stepId` 这次提问的回答。不设超时：用户何时作答不受工具执行时限的约束。
   * `signal` 中止时以中止原因拒绝，该问题随之不再可作答。
   */
  ask(
    input: { stepId: string; questions: UserQuestion[] },
    signal: AbortSignal,
  ): Promise<QuestionReply>
}

export const AskUserPort = definePort<AskUserPort>('ask_user')
