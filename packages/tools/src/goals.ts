/**
 * 目标：跨轮次的完成条件，使 agent 逐轮持续执行。模型对目标只读。
 *
 * **设定、修改与清除是用户的操作**（`/goal`，经 `server/commands/goals.ts` 到 `run-control.ts`）。
 * **是否达成由独立的评估判定**：每轮结束之后，评估模型依据对话中已经展示的内容给出结论
 * （`runtime/goal/check.ts`），服务端据此结束目标或开始下一轮。模型没有声明完成的工具：
 * 由执行者自己宣布完成，等于由被检查的一方给出检查结论。
 *
 * **目标与待办是两个概念。** `write_todos` 管理当前一轮的清单，目标作用于轮与轮之间。
 */

import type { ToolOutcome, ToolSpec } from '@qywork/agent'
import type { Goal } from '@qywork/core'
import { GoalPort } from './goals/port.ts'

/** 端口未接入时的统一回执。降级时必须说明原因，不能只返回失败。 */
function noPort(): ToolOutcome {
  return {
    status: 'failure',
    message: '当前执行没有会话，目标功能不可用',
    errorKind: 'no_goal_store',
  }
}

/** 提供给模型的目标全文。 */
function describe(goal: Goal): string {
  const head = `目标（状态 ${goal.status}）`
  const blocked = goal.blockedReason
    ? `\n停止原因（${goal.blockedCode}）：${goal.blockedReason}`
    : ''
  return `${head}\n${goal.objective}${blocked}`
}

export const readGoalTool: ToolSpec = {
  name: 'read_goal',
  /*
   * 不要因为自动继续的提示词已包含目标全文而删除本工具：用户消息、回执发起的一轮没有该提示词，
   * 而目标仍然有效，模型只能经由本工具取得完成条件。
   */
  description:
    '读取当前会话的目标：完成条件与状态。' +
    '目标由用户设定；每轮结束后由独立的评估模型依据对话中已展示的内容判断条件是否满足，' +
    '满足前每轮结束后自动开始下一轮。需要被确认的结果（命令输出、测试结果、文件内容）应在对话中展示出来。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  verb: '读取',
  object: () => '目标',
  category: 'goal',
  facet: '目标账本',
  summary: '读取当前目标与状态',
  targetExtractor: () => null,
  permissionEffect: 'internal_control',
  parallelSafe: true,

  async fn(_args, ctx) {
    const port = ctx.port(GoalPort)
    if (!port) return noPort()
    const goal = port.read()
    return goal
      ? { status: 'success', message: describe(goal), data: { goal } }
      : { status: 'success', message: '本会话尚无目标', data: { goal: null } }
  },
}
