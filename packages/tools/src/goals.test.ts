/**
 * 目标工具的行为回归。**覆盖范围**：`goals.ts` 与 `goals/port.ts`。
 *
 * 本文件只验证工具与端口之间的部分：端口缺失时如何降级、读取结果交给模型的内容，以及模型没有写入目标的工具。
 * 生命周期规则由 `store/goals.test.ts` 覆盖，评估与自动继续由 `server/goal-loop.test.ts` 覆盖，
 * 三处各自负责一部分，互不重复。
 */

import { describe, expect, test } from 'bun:test'
import { Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import type { Goal } from '@qywork/core'
import { GoalPort } from './goals/port.ts'
import { readGoalTool } from './goals.ts'
import { registerToolCatalog } from './index.ts'

const SAMPLE: Goal = {
  id: 'gl_1' as Goal['id'],
  conversationId: 'cv_1' as Goal['conversationId'],
  objective: '把测试跑绿',
  status: 'blocked',
  revision: 7,
  blockedCode: 'no_tool_calls',
  blockedReason: '连续 3 轮没有调用工具',
  createdAt: 0,
  updatedAt: 0,
}

function ctx(goal: Goal | null): ToolContext {
  const port: GoalPort = { read: () => goal }
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv_1',
    runId: 'rn',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    state: new Map(),
    sink: null,
    port: new Ports([provide(GoalPort, port)]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  } as unknown as ToolContext
}

describe('read_goal', () => {
  test('没有目标账本时明确返回失败，不伪装为读取成功', async () => {
    const r = await readGoalTool.fn({}, { ...ctx(null), port: () => null })
    expect(r.status).toBe('failure')
    expect(r.errorKind).toBe('no_goal_store')
    expect(r.message).toContain('目标功能不可用')
  })

  test('返回完成条件、状态与停止原因', async () => {
    const r = await readGoalTool.fn({}, ctx(SAMPLE))
    expect(r.status).toBe('success')
    expect(r.message).toContain('把测试跑绿')
    expect(r.message).toContain('blocked')
    expect(r.message).toContain('连续 3 轮没有调用工具')
  })

  test('没有目标不视为失败', async () => {
    const r = await readGoalTool.fn({}, ctx(null))
    expect(r.status).toBe('success')
    expect((r.data as { goal: Goal | null }).goal).toBeNull()
  })

  /** 评估只看对话中展示的内容：描述须告知模型，结果不展示就不会被确认。 */
  test('描述写明由独立评估判定、结果须在对话中展示', () => {
    expect(readGoalTool.description).toContain('评估模型')
    expect(readGoalTool.description).toContain('对话中展示')
  })
})

/**
 * 是否达成只由评估判定。原始失败形状：模型调用 `update_goal(action="complete")` 宣布完成，
 * 目标随即结束，而判定完成的正是执行这项工作的同一个模型。
 */
describe('模型没有写入目标的工具', () => {
  test('工具模块只导出 read_goal', async () => {
    const mod = (await import('./goals.ts')) as Record<string, unknown>
    expect(Object.keys(mod)).toEqual(['readGoalTool'])
  })

  test('工具目录的目标分类中只有 read_goal', () => {
    const registry = new ToolRegistry()
    registerToolCatalog(registry, [])
    const goalTools = registry
      .list()
      .filter((t) => t.category === 'goal')
      .map((t) => t.name)
    expect(goalTools).toEqual(['read_goal'])
  })
})
