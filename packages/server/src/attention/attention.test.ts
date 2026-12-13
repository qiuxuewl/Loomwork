/**
 * 覆盖范围：`attention/attention.ts`，以及 `run-control.ts` 中它的两处调用点（一轮收尾、目标停止）。
 *
 * 收尾的事例使用假 provider 经真实的 `startRun` 执行，不产生费用、不访问网络：易出错的是收尾处读取的事实
 * （停止原因、是否已排为下一轮、目标是否接管、子 agent 是否在运行）与发出的先后，桩无法覆盖。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationAttentionEvent, ConversationId, EventEnvelope } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import type { QyConfig } from '@qywork/runtime'
import {
  ContentStore,
  contentPathFor,
  createConversation,
  createGoal,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { EventBus } from '../bus.ts'
import { resumeGoal, startRun, submitMessage } from '../run-control.ts'
import { RunManager } from '../runs.ts'
import { SubagentRegistry } from '../subagents.ts'
import { raiseAttention, roundAttention } from './attention.ts'

// ───────────────────────── 假 provider ─────────────────────────

const SSE_HEADERS = { 'content-type': 'text/event-stream' }

function textTurn(text: string): string {
  const usage = { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } }
  return [
    { type: 'response.created', response: { id: 'resp_text' } },
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.completed', response: { id: 'resp_text', status: 'completed', usage } },
  ]
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`)
    .join('\n')
}

type Turn = () => Response | Promise<Response>

/** 执行的请求按顺序取 `script`，目标评估的请求按顺序取 `verdicts`；用完时返回 401（`auth_failed`），不再继续。 */
let script: Turn[] = []
let verdicts: Turn[] = []

const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text()
    const next = body.includes('你是目标评估器') ? verdicts.shift() : script.shift()
    if (!next) return new Response('脚本已用完', { status: 401 })
    return next()
  },
})

const ok =
  (text: string): Turn =>
  () =>
    new Response(textTurn(text), { headers: SSE_HEADERS })
const verdict = (v: 'met' | 'impossible', reason: string): Turn =>
  ok(JSON.stringify({ verdict: v, reason }))

/** 请求到达后等待放行再应答。 */
function gate(text: string): { turn: Turn; release: () => void } {
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  return {
    turn: async () => {
      await ready
      return new Response(textTurn(text), { headers: SSE_HEADERS })
    },
    release,
  }
}

// ───────────────────────── 装配 ─────────────────────────

let dir = ''
let store: Store
let content: ContentStore
let bus: EventBus
let runs: RunManager
let subagents: SubagentRegistry
let config: QyConfig
let workspace = { id: '', rootPath: '', name: 'attention-ws' }
let frames: EventEnvelope[] = []

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qywork-attention-'))
  const dbPath = join(dir, 'attention.sqlite3')
  store = new Store({ path: dbPath })
  content = new ContentStore(contentPathFor(dbPath))
  bus = new EventBus()
  subagents = new SubagentRegistry()
  runs = new RunManager(store, bus, subagents)
  config = {
    active: { provider: 'fake', model: 'm' },
    providers: {
      fake: {
        kind: 'openai_responses',
        apiKey: 'sk-fake',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { m: {} },
      },
    },
    mode: 'auto',
  }
  const ws = upsertWorkspace(store, dir, workspace.name)
  workspace = { id: ws.id, rootPath: ws.rootPath, name: ws.name }
  bus.subscribe({
    id: 'test',
    origin: 'cli',
    conversations: null,
    send: (frame) => frames.push(frame),
  })
})

afterAll(async () => {
  await provider.stop(true)
  store?.close()
  content?.close()
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

function deps() {
  return { store, content, config, bus, runs, subagents }
}

function conversation(title = '整理报表', parent?: ConversationId): ConversationId {
  script = []
  verdicts = []
  frames = []
  return createConversation(store, {
    workspaceId: workspace.id as never,
    provider: 'fake',
    model: 'm',
    title,
    ...(parent ? { parentConversationId: parent } : {}),
  }).id
}

/** 发出的需要用户关注的事项，连同信封上的会话归属。 */
function attentions(): { envelope: string | undefined; event: ConversationAttentionEvent }[] {
  return frames.flatMap((f) =>
    f.event.type === 'conversation.attention'
      ? [{ envelope: f.conversationId, event: f.event }]
      : [],
  )
}

/** 该会话的轮次已全部结束，且没有待发起的自动继续。 */
async function idle(cv: ConversationId): Promise<void> {
  await until(() => !runs.hasRun(cv) && runs.armedOf(cv) === null, '本轮结束', 10_000)
  await Bun.sleep(80)
}

// ───────────────────────── 用例 ─────────────────────────

describe('归类', () => {
  test('用户停止的一轮不发出；完成、等待用户处理与出错各自归类，没有 run.finished 的一轮按出错', () => {
    const base = { interrupted: false, stopReason: null, detail: null }
    expect(roundAttention({ ...base, interrupted: true, status: 'done' })).toBeNull()
    expect(
      roundAttention({ ...base, status: 'interrupted', stopReason: 'user_interrupt' }),
    ).toBeNull()
    expect(roundAttention({ ...base, status: 'done', stopReason: 'completed' })).toEqual({
      reason: 'finished',
    })
    expect(
      roundAttention({ ...base, status: 'done', stopReason: 'awaiting_user', detail: '需要密码' }),
    ).toEqual({ reason: 'awaiting_user', detail: '需要密码' })
    expect(
      roundAttention({ ...base, status: 'failed', stopReason: 'provider_error', detail: '401' }),
    ).toEqual({ reason: 'failed', detail: '401' })
    expect(roundAttention({ ...base, status: null, detail: '未配置模型' })).toEqual({
      reason: 'failed',
      detail: '未配置模型',
    })
  })

  test('工作区级事件，带项目与标题；没有标题时为「新对话」；子会话不发出', () => {
    const top = conversation()
    const child = conversation('子任务', top)
    const untitled = conversation('')
    raiseAttention(deps(), child, { reason: 'finished' })
    raiseAttention(deps(), top, { reason: 'failed', detail: '出错了', continuing: true })
    raiseAttention(deps(), untitled, { reason: 'finished', detail: '' })
    expect(frames.filter((f) => f.event.type === 'conversation.attention')).toEqual([
      expect.objectContaining({
        event: {
          type: 'conversation.attention',
          conversationId: top,
          workspace,
          title: '整理报表',
          reason: 'failed',
          detail: '出错了',
          continuing: true,
        },
      }),
      expect.objectContaining({
        event: {
          type: 'conversation.attention',
          conversationId: untitled,
          workspace,
          title: '新对话',
          reason: 'finished',
        },
      }),
    ])
    expect(attentions().every((a) => a.envelope === undefined)).toBe(true)
  })
})

describe('一轮收尾', () => {
  test('正常结束：发出一条 finished', async () => {
    const cv = conversation()
    script = [ok('做完了。')]
    await startRun(cv, '做一件事', undefined, deps())
    await idle(cv)
    expect(attentions().map((a) => a.event)).toEqual([
      expect.objectContaining({ conversationId: cv, reason: 'finished' }),
    ])
    expect(attentions()[0]?.event.continuing).toBeUndefined()
  }, 20_000)

  test('出错：发出 failed，正文为错误原文', async () => {
    const cv = conversation()
    await startRun(cv, '做一件事', undefined, deps())
    await idle(cv)
    const [only, ...rest] = attentions()
    expect(rest).toEqual([])
    expect(only?.event.reason).toBe('failed')
    expect(only?.event.detail).toContain('脚本已用完')
  }, 20_000)

  test('应用更新期间被拒绝的启动：发出 failed，正文为拒绝原因', async () => {
    const cv = conversation()
    expect(runs.claimUpdate()).toBe(true)
    try {
      await startRun(cv, '做一件事', undefined, deps())
    } finally {
      runs.cancelUpdate()
    }
    expect(attentions().map((a) => [a.event.reason, a.event.detail])).toEqual([
      ['failed', '应用正在更新，请稍后重试'],
    ])
  })

  test('用户停止：不发出；其后正常结束的一轮照常发出', async () => {
    const cv = conversation()
    const held = gate('迟到的回答')
    script = [held.turn]
    try {
      await startRun(cv, '做一件事', undefined, deps())
      await until(() => runs.hasRun(cv), '本轮已开始')
      runs.interruptConversation(cv)
      await idle(cv)
      expect(attentions()).toEqual([])
    } finally {
      held.release()
    }
    script = [ok('做完了。')]
    await startRun(cv, '重新做', undefined, deps())
    await idle(cv)
    expect(attentions().map((a) => a.event.reason)).toEqual(['finished'])
  }, 20_000)

  test('跟进消息已排为下一轮：前一轮标为 continuing，最后一轮不标', async () => {
    const cv = conversation()
    const held = gate('第一轮做完了。')
    script = [held.turn, ok('第二轮也做完了。')]
    await startRun(cv, '第一句', undefined, deps())
    await until(() => runs.hasRun(cv), '本轮已开始')
    await submitMessage(cv, { id: 'q1', content: '跑完再说这句', steer: false }, deps())
    held.release()
    await until(() => attentions().length === 2, '两轮都已收尾', 10_000)
    await idle(cv)
    expect(attentions().map((a) => [a.event.reason, a.event.continuing ?? false])).toEqual([
      ['finished', true],
      ['finished', false],
    ])
  }, 20_000)

  test('子 agent 仍在运行：标为 continuing；出错的一轮不标', async () => {
    const cv = conversation()
    const controller = new AbortController()
    subagents.add(cv, 'sa_1', { name: '子任务', kind: 'temp', controller })
    try {
      script = [ok('已派发，等待结果。')]
      await startRun(cv, '派发子 agent', undefined, deps())
      await until(() => attentions().length === 1, '第一轮已收尾', 10_000)
      await startRun(cv, '再做一件事', undefined, deps())
      await until(() => attentions().length === 2, '第二轮已收尾', 10_000)
      expect(attentions().map((a) => [a.event.reason, a.event.continuing ?? false])).toEqual([
        ['finished', true],
        ['failed', false],
      ])
    } finally {
      subagents.remove(cv, 'sa_1', controller)
    }
  }, 20_000)
})

describe('目标', () => {
  function startGoal(cv: ConversationId): void {
    const r = createGoal(store, { conversationId: cv, objective: '把测试跑到全绿' })
    if (!r.ok) throw new Error(r.message)
    const resumed = resumeGoal(cv, deps())
    if (!resumed.ok) throw new Error(resumed.message)
  }

  test('达成：目标接管的一轮标为 continuing，随后发出 goal_completed', async () => {
    const cv = conversation()
    script = [ok('测试全部通过：12 passed。')]
    verdicts = [verdict('met', '测试输出显示全部通过')]
    startGoal(cv)
    await until(() => attentions().length === 2, '目标已结束', 10_000)
    await idle(cv)
    expect(attentions().map((a) => [a.event.reason, a.event.continuing ?? false])).toEqual([
      ['finished', true],
      ['goal_completed', false],
    ])
  }, 20_000)

  test('受阻：先发出带原因的 goal_stopped，出错的那一轮标为 continuing', async () => {
    const cv = conversation()
    startGoal(cv)
    await until(() => attentions().length === 2, '目标已停止', 10_000)
    await idle(cv)
    const [stopped, round] = attentions().map((a) => a.event)
    expect(stopped?.reason).toBe('goal_stopped')
    expect(stopped?.detail).toContain('脚本已用完')
    expect(round).toMatchObject({ reason: 'failed', continuing: true })
  }, 20_000)

  test('评估为不可能：发出 goal_stopped，原因为评估结论', async () => {
    const cv = conversation()
    script = [ok('这个仓库没有测试。')]
    verdicts = [verdict('impossible', '仓库中没有测试')]
    startGoal(cv)
    await until(() => attentions().length === 2, '目标已停止', 10_000)
    await idle(cv)
    expect(attentions().map((a) => a.event.reason)).toEqual(['finished', 'goal_stopped'])
    expect(attentions()[1]?.event.detail).toBe('仓库中没有测试')
  }, 20_000)
})
