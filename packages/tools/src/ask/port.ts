import { definePort } from '@qywork/agent'
import type { PermissionRequest, QuestionReply, UserQuestion } from '@qywork/core'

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

/** 用户对一次权限确认的回答：允许执行这一次调用，或拒绝；在输入框中回复即拒绝，`message` 为回复正文。 */
export type ConfirmReply = { allowed: true } | { allowed: false; message: string | null }

/**
 * 权限确认的端口：「自动审批」下被规则拒绝的调用交由用户逐次确认。由权限裁决（runtime 的 `decide`）取用，
 * 不由工具取用：工具只能经 `requestPermission` 得到裁决，不能自行发起确认。
 *
 * 提供范围与 `AskUserPort` 相同：只提供给顶层会话。成员会话、子 agent、`qy exec` 与交互模式没有端口，
 * 规则拒绝的调用照常拒绝。
 */
export interface ConfirmPort {
  /**
   * 等待 `stepId` 这次调用的确认。不设超时。`signal` 中止时以中止原因拒绝，该确认随之不再可作答。
   * 同一会话同时至多一个等待：声明了命令行的工具都不并行执行（`ToolSpec.parallelSafe` 缺省为否）。
   */
  confirm(
    input: { stepId: string; request: PermissionRequest },
    signal: AbortSignal,
  ): Promise<ConfirmReply>
}

export const ConfirmPort = definePort<ConfirmPort>('confirm')
