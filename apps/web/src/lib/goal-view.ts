/**
 * 目标栏与目标状态卡片的纯呈现逻辑。单独成文件的理由同 `step-view.ts`：组件文件是 `.tsx`，
 * 不访问 DOM、不读取 store 的函数放在这里才能直接测试。
 */

import type { Goal, GoalCheck } from '@qywork/core'

/** 目标的运行状态：运行中、等待后台命令结束、未运行。三者决定状态文字与按钮。 */
export type GoalActivity = 'running' | 'waiting' | 'idle'

/**
 * 目标为 active 时的运行状态。
 *
 * 只有后台命令在运行时会话不忙（`isRunning` 不含后台命令），而目标在等待它们的回执：
 * 此时显示「等待后台任务」与「停止」，不显示「继续」。子 agent 运行时会话忙，按运行中显示。
 * **自动继续标记不落盘**（`server/runs.ts` 的 `GoalArm`），进程重启后 active 的目标没有任何一轮在运行，
 * 显示为未运行，由用户点击继续或发送消息恢复。
 */
export function goalActivity(running: boolean, backgroundCommands: number): GoalActivity {
  if (running) return 'running'
  return backgroundCommands > 0 ? 'waiting' : 'idle'
}

/** 目标状态的说明文字。每一种状态都必须有说明，`blocked` 必须原样显示原因。 */
export function goalNote(
  goal: Pick<Goal, 'status' | 'blockedReason'>,
  activity: GoalActivity,
): string {
  if (goal.status === 'blocked') return `受阻：${goal.blockedReason ?? '未提供原因'}`
  if (goal.status === 'paused') return '已暂停'
  if (activity === 'running') return '运行中'
  return activity === 'waiting' ? '等待后台任务' : '未运行'
}

/**
 * 本次运行的评估：运行中只统计 `runningSince` 之后的评估（设定、继续或重启后接管时计数从零开始）；
 * 未在运行时统计该目标的全部评估。
 */
export function goalRunChecks(checks: GoalCheck[], runningSince: number | null): GoalCheck[] {
  return runningSince === null ? checks : checks.filter((c) => c.createdAt >= runningSince)
}
