/**
 * 覆盖 `events/session.ts` 的 `goal.check`、`views/history.ts` 折叠评估记录的步骤、`render-items.ts` 中评估行的分组，
 * 以及 `goal-view.ts`（目标栏的状态文字与状态卡片的本次运行统计）。
 *
 * 原始失败形状：评估结论只改变目标的状态，会话流中没有每轮之后的结论与原因；刷新之后实时写入的行消失。
 *
 * 先补全浏览器全局对象再动态 import，理由见 `lib/store.test.ts` 文件头。
 */

import 'fake-indexeddb/auto'
import { expect, test } from 'bun:test'
import type { GoalCheck } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'

const g = globalThis as Record<string, unknown>
g.location = {
  hash: '',
  href: 'http://127.0.0.1:5180/',
  search: '',
  pathname: '/',
  origin: 'http://127.0.0.1:5180',
}
const memory = () => {
  const items = new Map<string, string>()
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => {
      items.set(k, v)
    },
    removeItem: (k: string) => {
      items.delete(k)
    },
  }
}
g.sessionStorage = memory()
g.localStorage = memory()
g.matchMedia = () => ({ matches: false })

const {
  applyEvent,
  client,
  conversationRunClosed,
  openView,
  reloadActiveConversation,
  setState,
  setWorkspace,
  viewOf,
} = await import('../index.ts')
// 页签与面板按项目记录，写入会话视图之前须有一个当前项目。
setWorkspace({ id: 'ws_goal', root: 'C:/goal', name: 'G' })
const { buildRenderItems } = await import('../../render-items.ts')
const { goalActivity, goalNote, goalRunChecks } = await import('../../goal-view.ts')

const check = (id: string, runId: string, createdAt = 1): GoalCheck =>
  ({
    id,
    goalId: 'gl_1',
    conversationId: 'cv_goal',
    runId,
    verdict: 'not_met',
    reason: `原因 ${id}`,
    provider: 'p',
    model: 'judge',
    inputTokens: 100,
    outputTokens: 5,
    cachedTokens: null,
    cost: 0,
    currency: 'USD',
    createdAt,
  }) as GoalCheck

const runItem = (runId: string) => ({
  id: `run_${runId}`,
  kind: 'run' as const,
  text: '',
  run: { runId, stopReason: null, usage: null, startedAt: 0, endedAt: 1, errorMessage: null },
})

test('评估行排在被评估轮次的收尾读数之后，评估期间新一轮已开始时不排到新一轮之后', () => {
  // 只保留当前会话与已打开页签的视图：先设为当前会话，视图才不会被回收。
  setState({ activeConversation: 'cv_goal' })
  openView('cv_goal')
  setState('views', 'cv_goal', 'transcript', [
    runItem('rn_1'),
    { id: 'ms_2', kind: 'user', text: '下一条消息' },
  ])
  applyEvent({
    seq: 1,
    at: 0,
    conversationId: 'cv_goal' as never,
    event: { type: 'goal.check', check: check('gc_1', 'rn_1') },
  })
  // 同一条事件重复到达时不写入第二行。
  applyEvent({
    seq: 2,
    at: 0,
    conversationId: 'cv_goal' as never,
    event: { type: 'goal.check', check: check('gc_1', 'rn_1') },
  })
  const items = viewOf('cv_goal').transcript
  expect(items.map((t) => t.id)).toEqual(['run_rn_1', 'gck_gc_1', 'ms_2'])
  expect(items[1]?.goalCheck?.reason).toBe('原因 gc_1')
  // 评估行独立成条，不并入任何工具组。
  expect(buildRenderItems(items).map((r) => r.kind)).toEqual(['run', 'goal_check', 'user'])
})

/** 评估期间会话仍忙：末尾的评估行属于已结束的一轮，不使界面认为有一轮在运行。 */
test('末尾是评估行时该轮仍判定为已结束', () => {
  setState({ activeConversation: 'cv_goal_closed' })
  openView('cv_goal_closed')
  setState('views', 'cv_goal_closed', 'transcript', [runItem('rn_1')])
  applyEvent({
    seq: 3,
    at: 0,
    conversationId: 'cv_goal_closed' as never,
    event: { type: 'goal.check', check: check('gc_closed', 'rn_1') },
  })
  expect(viewOf('cv_goal_closed').transcript.at(-1)?.kind).toBe('goal_check')
  expect(conversationRunClosed('cv_goal_closed')).toBe(true)
})

test('刷新后由历史页重建评估行，与实时写入的行同一 id', async () => {
  const before = client.api
  ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p) => {
    if (p.includes('/history')) {
      return {
        messages: [
          {
            id: 'ms_1',
            conversationId: 'cv_hist',
            role: 'user',
            content: '开始',
            attachments: [],
            createdAt: 1,
          },
        ],
        runs: [
          {
            id: 'rn_1',
            conversationId: 'cv_hist',
            userMessageId: 'ms_1',
            createdAt: 2,
            finishedAt: 3,
            stopReason: 'completed',
            usage: null,
            errorMessage: null,
            status: 'done',
          },
        ],
        steps: [],
        todos: [],
        workflowStarts: [],
        goalChecks: [check('gc_9', 'rn_1')],
        earlierTurns: [],
        nextCursor: null,
        live: { runId: null, seq: 0, request: null },
      }
    }
    if (p.includes('/goal')) return { goal: null, checks: [], runningSince: null }
    if (p.includes('/queue')) return { queue: [] }
    if (p.includes('/commands')) return { commands: [] }
    throw new Error('没有上下文面板')
  }
  try {
    setState({ activeConversation: 'cv_hist' })
    openView('cv_hist')
    await reloadActiveConversation()
    await until(() => viewOf('cv_hist').transcript.length > 0, '历史已折叠')
    expect(viewOf('cv_hist').transcript.map((t) => t.id)).toEqual(['ms_1', 'run_rn_1', 'gck_gc_9'])
  } finally {
    ;(client as unknown as { api: typeof client.api }).api = before
    setState({ activeConversation: null })
  }
})

test('目标栏的状态：运行中、等待后台命令、未运行，停止与受阻按状态显示', () => {
  const goal = (status: string, reason: string | null = null) =>
    ({ status, blockedReason: reason }) as never
  expect(goalNote(goal('active'), goalActivity(true, 0))).toBe('运行中')
  // 只有后台命令在运行时会话不忙，目标在等待它们的回执。
  expect(goalNote(goal('active'), goalActivity(false, 1))).toBe('等待后台任务')
  expect(goalNote(goal('active'), goalActivity(false, 0))).toBe('未运行')
  expect(goalNote(goal('paused'), 'idle')).toBe('已暂停')
  expect(goalNote(goal('blocked', '连续 3 轮没有调用工具'), 'idle')).toBe(
    '受阻：连续 3 轮没有调用工具',
  )
})

test('状态卡片运行中只统计本次运行的评估，未运行时统计全部', () => {
  const list = [check('gc_1', 'rn_1', 50), check('gc_2', 'rn_2', 150)]
  expect(goalRunChecks(list, 100).map((c) => c.id)).toEqual(['gc_2'])
  expect(goalRunChecks(list, null).map((c) => c.id)).toEqual(['gc_1', 'gc_2'])
})
