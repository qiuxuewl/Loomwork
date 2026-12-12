/**
 * 目标循环的判定规则。覆盖范围：`goal/rules.ts`。服务端与 `qy exec` 经真实链路的行为分别由
 * `server/src/goal-loop.test.ts` 与 `cli/src/goal/exec.test.ts` 覆盖。
 */

import { describe, expect, test } from 'bun:test'
import {
  failedRoundStop,
  GOAL_IDLE_LIMIT,
  GOAL_RETRY_LIMIT,
  goalRoundPrompt,
  verdictStop,
} from './rules.ts'

describe('未正常结束的一轮', () => {
  test.each([
    'no_api_key',
    'auth_failed',
    'insufficient_quota',
    'context_overflow',
    'model_not_found',
    'no_model',
  ])('需要用户处理的错误 %s：第一次即停止并写明原因', (code) => {
    expect(
      failedRoundStop({ stopReason: 'provider_error', code, detail: '原文' }, 1),
    ).toMatchObject({ action: 'blocked', code, reason: expect.stringContaining('原文') })
  })

  test('等待用户处理的一轮立即停止', () => {
    expect(
      failedRoundStop({ stopReason: 'awaiting_user', code: null, detail: '需要登录' }, 1),
    ).toMatchObject({ action: 'blocked', code: 'awaiting_user' })
  })

  test(`其余错误前 ${GOAL_RETRY_LIMIT} 次重新发起，超过后停止`, () => {
    const round = { stopReason: 'provider_error' as const, code: 'invalid_request', detail: null }
    for (let n = 1; n <= GOAL_RETRY_LIMIT; n++) expect(failedRoundStop(round, n)).toBeNull()
    expect(failedRoundStop(round, GOAL_RETRY_LIMIT + 1)).toMatchObject({
      action: 'blocked',
      code: 'invalid_request',
      reason: expect.stringContaining(`连续 ${GOAL_RETRY_LIMIT + 1} 轮`),
    })
  })
})

describe('评估之后', () => {
  test('已满足完成，不可能满足与评估失败停止并带原因，未满足继续', () => {
    expect(verdictStop({ verdict: 'met', reason: '好了' }, 0)).toEqual({ action: 'complete' })
    expect(verdictStop({ verdict: 'impossible', reason: '模块不存在' }, 0)).toEqual({
      action: 'blocked',
      code: 'impossible',
      reason: '模块不存在',
    })
    expect(verdictStop({ verdict: 'failed', reason: '401' }, 0)).toMatchObject({
      action: 'blocked',
      code: 'goal_check_failed',
    })
    expect(verdictStop({ verdict: 'not_met', reason: '还差' }, GOAL_IDLE_LIMIT - 1)).toBeNull()
  })

  test(`未满足且连续 ${GOAL_IDLE_LIMIT} 轮没有调用工具时停止`, () => {
    expect(verdictStop({ verdict: 'not_met', reason: '还差' }, GOAL_IDLE_LIMIT)).toMatchObject({
      action: 'blocked',
      code: 'no_tool_calls',
    })
  })
})

test('自动继续的消息带条件原文，写明由评估依据对话中展示的内容判定，不提声明完成的工具', () => {
  const text = goalRoundPrompt({ objective: '让测试全部通过' })
  expect(text.startsWith('[自动继续] 本消息由系统发出')).toBe(true)
  expect(text).toContain('让测试全部通过')
  expect(text).toContain('评估模型')
  expect(text).not.toContain('update_goal')
})
