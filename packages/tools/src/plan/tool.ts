/**
 * 提交计划：计划模式下模型调查完成后，把执行计划交给用户批准。本轮等待回答后继续。
 *
 * 批准时会话的权限模式已由端口改为用户所选的模式（`PlanPort`），本次调用之后的工具调用按新模式裁决，
 * 模型在同一轮中按计划执行。计划与用户的决定都写入本次调用的 step（参数与结果），历史中可回看。
 */

import type { ToolOutcome, ToolSpec } from '@qywork/agent'
import { PERMISSION_MODE_LABELS, type PlanDecision, SUBMIT_PLAN_TOOL } from '@qywork/core'
import { PlanPort } from './port.ts'

export const submitPlanTool: ToolSpec = {
  name: SUBMIT_PLAN_TOOL,
  description:
    '权限模式为「计划」时，调查完成后用本工具提交执行计划，由用户批准。调用后本轮暂停，用户作答后继续。' +
    '用户批准时权限模式切换为用户所选的模式，随后在本轮中按计划执行；用户要求修改时按用户的意见修改计划后重新提交。' +
    '计划写明要修改的文件、每一步的做法与验证方式。权限模式不是「计划」时不使用本工具。',
  parameters: {
    type: 'object',
    properties: {
      plan: { type: 'string', description: '计划正文，Markdown' },
    },
    required: ['plan'],
    additionalProperties: false,
  },
  verb: '提交',
  object: () => '计划',
  category: 'ask',
  facet: '提问',
  summary: '提交执行计划，由用户批准',
  // 只把计划交给界面；模式的修改由端口在用户作答之后执行，不经本工具。
  permissionEffect: 'internal_control',
  parallelSafe: false,

  requires: [PlanPort],
  async fn(args, ctx) {
    const port = ctx.port(PlanPort)
    if (!port) {
      // 正常情况下不会执行到此处：没有该端口时本工具不注册。
      return { status: 'failure', executed: false, message: '本次执行无法向用户提交计划' }
    }
    const plan = typeof args.plan === 'string' ? args.plan.trim() : ''
    if (!plan) {
      return {
        status: 'failure',
        executed: false,
        message: '计划未提交：plan 为空',
        errorKind: 'invalid_tool_arguments',
      }
    }
    // 回答按 step 寻址；无法取得 step id 时界面无法关联卡片，如实报告而不是等待一个无法作答的计划。
    if (!ctx.stepId) {
      return {
        status: 'failure',
        executed: false,
        message: '无法取得本次调用的 step id，计划未提交',
      }
    }
    const decision = await port.review({ stepId: ctx.stepId }, ctx.signal)
    if (decision.kind === 'not_plan') {
      return {
        status: 'failure',
        executed: false,
        message: `当前权限模式为「${PERMISSION_MODE_LABELS[decision.mode]}」，不是计划模式，计划未提交。按当前模式继续执行。`,
      }
    }
    return decisionOutcome(decision)
  },
}

/** 用户的决定：`message` 告知模型下一步，`data` 是界面回看所用的同一份决定。 */
function decisionOutcome(decision: PlanDecision): ToolOutcome {
  const data = decision as unknown as Record<string, unknown>
  if (decision.kind === 'approved') {
    return {
      status: 'success',
      message: `用户已批准计划，权限模式已切换为「${PERMISSION_MODE_LABELS[decision.mode]}」。按计划开始执行。`,
      data,
    }
  }
  return {
    status: 'success',
    message:
      decision.feedback === null
        ? '用户选择继续修改，计划未批准，权限模式仍为「计划」。结束本轮，等待用户说明修改意见。'
        : `用户未批准计划，在输入框中回复：\n${decision.feedback}\n权限模式仍为「计划」。按用户的意见修改计划后重新提交。`,
    data,
  }
}
