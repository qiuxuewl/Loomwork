/**
 * 目标循环的判定规则：一轮之后何时停止、何时重新发起，以及发给模型的自动继续消息。
 *
 * 服务端的收尾判定（`server/run-control.ts`）与 `qy exec` 的目标循环共用本文件：两处各写一份时，
 * 同一轮在桌面端与命令行中会得到不同的结论。本文件只给出结论，写目标与发起下一轮由调用方执行。
 */

import type { Goal, GoalCheck, StopReason } from '@qywork/core'

/** 未正常结束的一轮最多自动重新发起的次数，用尽后目标转为 blocked。 */
export const GOAL_RETRY_LIMIT = 3

/** 连续多少轮评估为未满足且没有调用任何工具时停止：模型已不再推进，继续只会重复同一个回答。 */
export const GOAL_IDLE_LIMIT = 3

/**
 * 需要用户处理的错误：重新发起只会得到同一个错误。目标转为 blocked 并写明原因；
 * 其余错误保留目标，自动重新发起。
 */
const NEEDS_USER: readonly string[] = [
  'no_api_key',
  'auth_failed',
  'insufficient_quota',
  'context_overflow',
  'model_not_found',
  'no_model',
]

/** 停止原因的说明。**每一种都必须有说明**：没有原因的 blocked 只显示「受阻」。 */
const STOP_NOTE: Record<string, string> = {
  provider_error: '上一轮因出错而中断',
  no_progress: '上一轮因连续无进展而终止',
  awaiting_user: '上一轮等待用户处理',
  output_truncated: '上一轮输出被截断',
}

/** 目标的停止方式。`pause` 只来自用户中断，不由本文件的规则给出。 */
export type GoalStop = { action: 'complete' } | { action: 'blocked'; code: string; reason: string }

/** 一轮的结束方式：停止原因、`run.error` 的错误码与停止说明。 */
export interface RoundEnding {
  stopReason: StopReason | null
  code: string | null
  detail: string | null
}

/**
 * 未正常结束的一轮：需要用户处理的错误（含等待用户处理）立即停止；其余错误返回 null，由调用方重新发起，
 * 连续超过 `GOAL_RETRY_LIMIT` 轮时停止。`failures` 为包括本轮在内的连续失败轮数。
 */
export function failedRoundStop(round: RoundEnding, failures: number): GoalStop | null {
  const code = round.code ?? round.stopReason ?? 'internal_error'
  const note = (round.stopReason && STOP_NOTE[round.stopReason]) ?? '上一轮未正常结束'
  const detail = round.detail ? `${note}：${round.detail}` : `${note}。`
  if (round.stopReason === 'awaiting_user' || NEEDS_USER.includes(code)) {
    return { action: 'blocked', code, reason: detail }
  }
  if (failures <= GOAL_RETRY_LIMIT) return null
  return {
    action: 'blocked',
    code,
    reason: `连续 ${failures} 轮未正常结束，已停止自动重试。${detail}`,
  }
}

/**
 * 评估之后：已满足 → 完成；不可能满足 → 停止并记录原因；评估失败 → 停止；未满足且连续 `GOAL_IDLE_LIMIT` 轮
 * 没有调用工具 → 停止；其余返回 null，由调用方发起下一轮。`idleRounds` 为包括本轮在内连续没有工具调用的轮数。
 */
export function verdictStop(
  check: Pick<GoalCheck, 'verdict' | 'reason'>,
  idleRounds: number,
): GoalStop | null {
  if (check.verdict === 'met') return { action: 'complete' }
  if (check.verdict === 'impossible') {
    return { action: 'blocked', code: 'impossible', reason: check.reason }
  }
  if (check.verdict === 'failed') {
    return { action: 'blocked', code: 'goal_check_failed', reason: `目标评估失败：${check.reason}` }
  }
  if (idleRounds >= GOAL_IDLE_LIMIT) {
    return {
      action: 'blocked',
      code: 'no_tool_calls',
      reason: `连续 ${GOAL_IDLE_LIMIT} 轮没有调用工具，已停止自动继续。`,
    }
  }
  return null
}

/** 自动继续的一轮与等待检查共用的开头：标明这是系统消息，并给出完成条件原文。 */
function goalHead(goal: Pick<Goal, 'objective'>): string {
  return ['[自动继续] 本消息由系统发出，不是用户发言。', '', '目标：', goal.objective].join('\n')
}

/**
 * 自动继续的一轮发给模型的消息。
 *
 * 必须写明判定方式：是否达成由评估模型依据对话中已展示的内容判断。不写时模型只在心中核对，
 * 不展示命令输出与文件内容，评估因缺少证据而一直判为未满足。
 */
export function goalRoundPrompt(goal: Pick<Goal, 'objective'>): string {
  return [
    goalHead(goal),
    '',
    '继续推进该目标。每轮结束后由独立的评估模型依据对话中已展示的内容判断目标是否达成：' +
      '命令输出、测试结果、文件内容等证据需要在对话中展示出来，未展示的结果不会被确认。',
  ].join('\n')
}

/** 后台工作等待超过提醒间隔时发给模型的消息：评估在它们结束之前暂停。 */
export function goalWaitPrompt(goal: Pick<Goal, 'objective'>, waitedMs: number): string {
  return [
    goalHead(goal),
    '',
    `本会话的子 agent 或后台命令已运行超过 ${Math.round(waitedMs / 60_000)} 分钟，` +
      '目标评估在它们结束之前暂停。检查它们的状态：仍需要的继续等待，不再需要的停止。',
  ].join('\n')
}
