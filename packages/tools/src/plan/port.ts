import { definePort } from '@qywork/agent'
import type { PermissionMode, PlanDecision } from '@qywork/core'

/**
 * 计划审批的端口：把计划交给界面，等待用户批准或要求修改。
 *
 * 只由服务端提供给顶层会话，范围与 `AskUserPort` 相同；没有端口时 `submit_plan` 不注册。
 * 批准时由端口在返回之前把会话的权限模式改为用户所选的模式：模式只在用户作答之后改变，
 * 模型与工具都没有修改模式的入口。
 */
export interface PlanPort {
  /**
   * 等待 `stepId` 这次提交的回答。会话此时不在计划模式时不等待，返回 `{ kind: 'not_plan', mode }`。
   * 不设超时；`signal` 中止时以中止原因拒绝，该计划随之不再可作答。
   */
  review(
    input: { stepId: string },
    signal: AbortSignal,
  ): Promise<PlanDecision | { kind: 'not_plan'; mode: PermissionMode }>
}

export const PlanPort = definePort<PlanPort>('plan')
