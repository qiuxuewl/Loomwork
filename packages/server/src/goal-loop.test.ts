/**
 * 目标循环的端到端回归测试。**使用假 provider，不产生费用、不访问网络。**
 *
 * **覆盖范围**：`run-control.ts` 的目标部分与它调用的 `runtime/goal/rules.ts`（每轮之后的评估与按结论停止、连续无工具调用的停止、后台工作时跳过评估
 * 与检查提醒、出错分类与自动重试、设立 / 继续 / 清除、陈旧拒绝、中断）、`runtime/goal/check.ts` 的评估请求
 * （输入内容、不带工具、逐请求账与花费记账）、`commands/goals.ts` 与 `commands/control.ts` 中目标相关的指令、
 * `runs.ts` 的自动继续标记与检查提醒，以及 `runtime/session/turn/` 把 `run.error` 的正文写入 run 行的步骤。
 * 目标本身的生命周期规则由 `store/goals.test.ts` 覆盖，工具层由 `tools/goals.test.ts` 覆盖。
 *
 * **必须使用真实链路的原因。** 该功能的行为是「一轮结束之后**由另一个模型评估**，再决定是否发起下一轮」。
 * 把 `startRun` 或评估替换为桩来测试，只能验证「桩被调用」；真正容易出错的是装配：
 * 评估请求的内容、finally 中读取的停止原因、结论落库与目标状态的先后、下一轮的用户消息写入了什么。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, ConversationId, EventEnvelope, GoalCheck } from '@qywork/core'
import { GOAL_OBJECTIVE_MAX } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import { GOAL_IDLE_LIMIT, GOAL_RETRY_LIMIT, type QyConfig } from '@qywork/runtime'
import {
  ContentStore,
  contentPathFor,
  createConversation,
  createGoal,
  currentGoal,
  getConversation,
  listGoalChecks,
  listProviderRequests,
  listRuns,
  Store,
  updateGoal,
  upsertWorkspace,
  usageEntries,
} from '@qywork/store'
import { EventBus } from './bus.ts'
import { handleCommand } from './commands.ts'
import { resumeGoal, setGoal, startRun, submitMessage } from './run-control.ts'
import { RunManager } from './runs.ts'
import { SubagentRegistry } from './subagents.ts'

// ───────────────────────── 假 provider ─────────────────────────

function sse(events: { type: string; [k: string]: unknown }[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}

const SSE_HEADERS = { 'content-type': 'text/event-stream' }

/** 一轮工具调用。 */
function toolTurn(name: string, args: unknown): string {
  return sse([
    { type: 'response.created', response: { id: 'resp_tool' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_1', call_id: `call_${name}`, name },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      delta: JSON.stringify(args),
    },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
    {
      type: 'response.completed',
      response: { id: 'resp_tool', status: 'completed', usage: usage() },
    },
  ])
}

/** 一轮以纯文本结束的响应。 */
function textTurn(text: string, tokens = usage()): string {
  return sse([
    { type: 'response.created', response: { id: 'resp_text' } },
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: { id: 'resp_text', status: 'completed', usage: tokens },
    },
  ])
}

function usage() {
  return { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } }
}

/** 评估请求的用量：与轮次的用量不同，用于断言二者分开记账。 */
const EVAL_USAGE = {
  input_tokens: 300,
  output_tokens: 20,
  input_tokens_details: { cached_tokens: 0 },
}

/** 本次请求的应答方式。 */
type Turn = (body: string) => Response | Promise<Response>

/** 执行目标的模型的请求按顺序取 `script`，评估请求按顺序取 `verdicts`：两者的顺序互不影响。 */
let script: Turn[] = []
let verdicts: Turn[] = []
let bodies: string[] = []
let evalBodies: string[] = []

const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text()
    const evaluating = body.includes('你是目标评估器')
    if (evaluating) evalBodies.push(body)
    else bodies.push(body)
    const next = evaluating ? verdicts.shift() : script.shift()
    /*
     * **脚本用完时返回 401，而不是再返回一句无害的文本。**
     *
     * 循环没有轮数上限：脚本耗尽后若照常应答，该会话会在后台持续运行，占用后续用例的脚本。
     * 401 判定为 `auth_failed`：一轮以它结束时目标转为 blocked（需要用户处理的错误，不自动重试）；
     * 评估以它结束时目标同样转为 blocked。两种情况循环都立即停止。
     *
     * 不要改为 5xx：它归入 `provider_unavailable`，agent 循环会退避后自动重发，脚本用完后还会多发出请求。
     */
    if (!next) return new Response('脚本已用完', { status: 401 })
    return next(body)
  },
})

const ok =
  (payload: string): Turn =>
  () =>
    new Response(payload, { headers: SSE_HEADERS })

/** 评估模型的一次应答。 */
const verdict = (v: 'not_met' | 'met' | 'impossible', reason: string): Turn =>
  ok(textTurn(JSON.stringify({ verdict: v, reason }), EVAL_USAGE))

/** 有一次工具调用的一轮：工具调用与收尾两个请求。 */
const workRound = (text: string): Turn[] => [ok(toolTurn('read_goal', {})), ok(textTurn(text))]

// ───────────────────────── 装配 ─────────────────────────

let dir = ''
let store: Store
let content: ContentStore
let bus: EventBus
let runs: RunManager
let subagents: SubagentRegistry
let config: QyConfig
let workspaceId = ''

/** 收到的全部事件，按到达顺序排列。断言与等待都读取它。 */
let events: EventEnvelope[] = []

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qywork-goal-'))
  const dbPath = join(dir, 'goal.sqlite3')
  store = new Store({ path: dbPath })
  content = new ContentStore(contentPathFor(dbPath))
  bus = new EventBus()
  subagents = new SubagentRegistry()
  runs = new RunManager(store, bus, subagents)
  config = {
    active: { provider: 'fake', model: 'deepseek-v4-flash' },
    providers: {
      fake: {
        kind: 'openai_responses',
        apiKey: 'sk-fake',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { 'deepseek-v4-flash': {}, 'small-judge': {} },
      },
    },
    mode: 'auto',
  }
  workspaceId = upsertWorkspace(store, dir, 'goal-ws').id
  bus.subscribe({
    id: 'test',
    origin: 'cli',
    conversations: null,
    send: (frame) => events.push(frame),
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

/** 每个用例使用一条新会话与一份新脚本。 */
function conversation(): ConversationId {
  script = []
  verdicts = []
  bodies = []
  evalBodies = []
  events = []
  delete config.goalEvaluator
  runs.goalWaitMs = 30 * 60_000
  return createConversation(store, {
    workspaceId: workspaceId as never,
    provider: 'fake',
    model: 'deepseek-v4-flash',
  }).id
}

async function waitFor(what: (e: AgentEvent) => boolean, ms = 10_000): Promise<AgentEvent | null> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const hit = events.find((f) => what(f.event))
    if (hit) return hit.event
    await Bun.sleep(10)
  }
  return null
}

/**
 * 等待该会话的这一轮与其后的评估都结束，且没有待发起的自动继续。
 *
 * 标记解除之后不会再发起新一轮；用例结束之前必须等待到这一步，否则本轮余下的请求会进入下一条用例的脚本。
 */
async function idle(cv: ConversationId): Promise<void> {
  await until(
    () => !runs.hasRun(cv) && runs.armedOf(cv) === null,
    '本轮结束且没有待发起的自动继续',
    10_000,
  )
}

/**
 * 只用于确认**没有**启动下一轮。是否继续在本轮占位释放之后判定，经 setTimeout(0) 发起；
 * 判定为不继续时没有任何事件，只能留出几个周期。
 */
async function settle(): Promise<void> {
  await Bun.sleep(120)
}

/** 直接在账本中设立一个目标，不登记自动继续标记。 */
function seed(cv: ConversationId, objective = '慢慢做这件事') {
  const r = createGoal(store, { conversationId: cv, objective })
  if (!r.ok) throw new Error(r.message)
  return r.goal
}

/** 设立目标并**立即发起第一轮**：对应用户 `/goal` 的路径。 */
function startLoop(cv: ConversationId, objective?: string) {
  const goal = seed(cv, objective)
  const r = resumeGoal(cv, deps())
  if (!r.ok) throw new Error(r.message)
  return goal
}

function checksOf(cv: ConversationId): GoalCheck[] {
  const goal = currentGoal(store, cv)
  return goal ? listGoalChecks(store, goal.id) : []
}

/** 接收指令的假连接：只记录回执，不打开真实的 socket。 */
function socket() {
  const sent: Record<string, unknown>[] = []
  return {
    sent,
    ws: {
      data: { authed: true, id: 'c1', origin: 'cli' },
      send: (raw: string) => sent.push(JSON.parse(raw)),
    } as never,
  }
}

// ───────────────────────── 用例 ─────────────────────────

describe('完成由独立的评估判定', () => {
  /**
   * 原始失败形状：完成由执行目标的模型调用 `update_goal(action="complete")` 宣布，判定完成的正是执行工作的同一个模型。
   * 本用例经由用户 `/goal` 的真实入口：第一轮之后评估为未满足，服务端自行发起第二轮；第二轮之后评估为已满足，目标完成。
   */
  test('每轮之后评估：未满足时自动开始下一轮，已满足时目标完成', async () => {
    const cv = conversation()
    script = [...workRound('先看了一眼代码。'), ...workRound('测试全部通过：12 passed。')]
    verdicts = [verdict('not_met', '尚未展示测试结果'), verdict('met', '测试输出显示全部通过')]

    expect(setGoal(cv, '把 calc 修好，跑到测试全绿', deps()).ok).toBe(true)
    expect(await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')).not.toBeNull()
    await idle(cv)
    await settle()

    // 两轮、两次评估，没有第三轮。
    expect(listRuns(store, cv)).toHaveLength(2)
    expect(evalBodies).toHaveLength(2)
    expect(checksOf(cv).map((c) => [c.verdict, c.reason])).toEqual([
      ['not_met', '尚未展示测试结果'],
      ['met', '测试输出显示全部通过'],
    ])
    // 每次评估都发布一次，会话流据此在该轮之后显示一行。
    const published = events.filter((e) => e.event.type === 'goal.check')
    expect(published).toHaveLength(2)
    // 执行目标的模型收到的提示中不再有声明完成的工具。
    expect(bodies[0]).toContain('[自动继续]')
    expect(bodies[0]).toContain('把 calc 修好')
    expect(bodies[0]).not.toContain('update_goal')
    expect(bodies[0]).toContain('评估模型')
    // 两轮的消息行都由服务端生成：来源标为 goal，界面不把它们渲染为用户气泡。
    const origins = store.db
      .query<{ origin: string | null }, [string]>(
        'SELECT origin FROM messages WHERE conversation_id = ? ORDER BY id',
      )
      .all(cv)
      .map((r) => r.origin)
    expect(origins).toEqual(['goal', 'goal'])
    // 会话标题取目标正文，而不是系统生成的提示首行。
    expect(getConversation(store, cv)?.title).toBe('把 calc 修好，跑到测试全绿')
    // 不改变权限模式。
    expect(getConversation(store, cv)?.mode).toBe('auto')
  }, 20_000)

  /** 评估模型只看对话中展示的内容：输入包含条件原文与本轮的工具调用、结果与正文，且请求不带工具。 */
  test('评估请求带完成条件与对话摘录，不带工具', async () => {
    const cv = conversation()
    script = [...workRound('已运行测试，输出：ALL GREEN。')]
    verdicts = [verdict('met', '对话中展示了 ALL GREEN')]

    startLoop(cv, '让测试输出 ALL GREEN')
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)

    const body = JSON.parse(evalBodies[0]!) as { tools?: unknown[]; input?: unknown }
    expect(body.tools ?? []).toEqual([])
    const text = JSON.stringify(body.input)
    expect(text).toContain('让测试输出 ALL GREEN')
    expect(text).toContain('调用 read_goal')
    expect(text).toContain('已运行测试，输出：ALL GREEN。')
    // 执行目标的模型的请求带工具：评估请求与它不是同一种请求。
    expect((JSON.parse(bodies[0]!) as { tools: unknown[] }).tools.length).toBeGreaterThan(0)
  }, 20_000)

  test('评估为不可能满足：目标转为 blocked 并记录原因，不再继续', async () => {
    const cv = conversation()
    script = [...workRound('仓库中没有 calc 模块。')]
    verdicts = [verdict('impossible', '条件要求修改的模块不存在')]

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
    await idle(cv)
    await settle()

    const goal = currentGoal(store, cv)
    expect(goal?.blockedCode).toBe('impossible')
    expect(goal?.blockedReason).toBe('条件要求修改的模块不存在')
    expect(listRuns(store, cv)).toHaveLength(1)
  }, 20_000)

  /**
   * 评估没有给出结论时按评估失败停止。原始失败形状：无法解析、被拒绝或被截断的评估记为未满足，
   * 执行的一轮调用过工具时连续无工具调用的计数每轮归零，目标没有终态，评估与执行持续计费。
   */
  test('评估结果无法解析时目标转为 blocked 并记录原文', async () => {
    const cv = conversation()
    script = [...workRound('第一轮。'), ...workRound('第二轮。')]
    verdicts = [ok(textTurn('我觉得还差一点')), verdict('met', '完成')]

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
    await idle(cv)
    await settle()

    const [first] = checksOf(cv)
    expect(first?.verdict).toBe('failed')
    expect(first?.reason).toContain('评估结果无法解析')
    expect(first?.reason).toContain('我觉得还差一点')
    expect(currentGoal(store, cv)?.blockedCode).toBe('goal_check_failed')
    expect(listRuns(store, cv)).toHaveLength(1)
  }, 20_000)

  /** 评估模型拒绝作答或输出达到上限时没有结论：与无法解析相同，目标转为 blocked，不自动继续。 */
  test.each([
    ['拒绝作答', 'content_filter', ''],
    ['输出达到上限', 'max_output_tokens', '<think>先逐条核对对话中的证据'],
  ])(
    '评估模型%s时目标转为 blocked',
    async (_, reason, partial) => {
      const cv = conversation()
      script = [...workRound('第一轮。'), ...workRound('第二轮。')]
      verdicts = [
        ok(
          sse([
            { type: 'response.created', response: { id: 'resp_eval' } },
            ...(partial ? [{ type: 'response.output_text.delta', delta: partial }] : []),
            {
              type: 'response.incomplete',
              response: {
                id: 'resp_eval',
                status: 'incomplete',
                incomplete_details: { reason },
                usage: EVAL_USAGE,
              },
            },
          ]),
        ),
        verdict('met', '完成'),
      ]

      startLoop(cv)
      await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
      await idle(cv)
      await settle()

      expect(checksOf(cv).map((c) => c.verdict)).toEqual(['failed'])
      expect(currentGoal(store, cv)?.blockedCode).toBe('goal_check_failed')
      expect(listRuns(store, cv)).toHaveLength(1)
    },
    20_000,
  )

  /** 评估的用量单独记账：不计入被评估轮次的 usage，账本中是一行 `goal_check`。 */
  test('评估的花费与轮次分开记录', async () => {
    const cv = conversation()
    script = [ok(textTurn('做完了，结果如上。'))]
    verdicts = [verdict('met', '完成')]

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)

    const [run] = listRuns(store, cv)
    // 轮次的用量只有它自己的一个请求。
    expect(run?.usage?.inputTokens).toBe(10)
    // 评估请求挂在被评估的一轮之下，用途为 goal_check，编号排在该轮的请求之后。
    const requests = listProviderRequests(store, run!.id)
    expect(requests.map((r) => [r.turnIndex, r.purpose])).toEqual([
      [0, 'turn'],
      [1, 'goal_check'],
    ])
    expect(requests[1]?.providerInputTokens).toBe(300)
    const [check] = checksOf(cv)
    expect([check?.inputTokens, check?.outputTokens]).toEqual([300, 20])
    const ledger = usageEntries(store, { conversationId: cv })
    expect(
      ledger.filter((e) => e.kind === 'goal_check').map((e) => [e.inputTokens, e.runId]),
    ).toEqual([[300, null]])
  }, 20_000)

  test('设置中选择的评估模型用于评估，执行的一轮仍用会话的模型', async () => {
    const cv = conversation()
    config.goalEvaluator = { provider: 'fake', model: 'small-judge' }
    script = [ok(textTurn('好了。'))]
    verdicts = [verdict('met', '完成')]

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)

    expect((JSON.parse(evalBodies[0]!) as { model: string }).model).toBe('small-judge')
    expect((JSON.parse(bodies[0]!) as { model: string }).model).toBe('deepseek-v4-flash')
    expect(checksOf(cv)[0]?.model).toBe('small-judge')
  }, 20_000)

  /**
   * 没有固定轮数上限：只要每轮都在推进（有工具调用）且评估为未满足，就持续自动继续。
   * 给循环加入静默的配额时，本用例会立即失败。
   */
  test('有工具调用的轮次评估为未满足时持续继续，不存在轮数上限', async () => {
    const cv = conversation()
    const ROUNDS = 5
    script = Array.from({ length: ROUNDS }, (_, i) => workRound(`第 ${i + 1} 轮。`)).flat()
    verdicts = Array.from({ length: ROUNDS - 1 }, () => verdict('not_met', '还没做完'))
    verdicts.push(verdict('met', '做完了'))

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)
    expect(listRuns(store, cv)).toHaveLength(ROUNDS)
  }, 20_000)
})

describe('停止条件', () => {
  /** 模型不再调用工具、只反复回答时，评估一直是未满足：连续三轮后停止，交还控制权。 */
  test('连续三轮没有调用工具且未满足：目标转为 blocked', async () => {
    const cv = conversation()
    script = Array.from({ length: GOAL_IDLE_LIMIT }, (_, i) => ok(textTurn(`说明 ${i + 1}`)))
    verdicts = Array.from({ length: GOAL_IDLE_LIMIT }, () => verdict('not_met', '没有新进展'))

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
    await idle(cv)
    await settle()

    expect(currentGoal(store, cv)?.blockedCode).toBe('no_tool_calls')
    expect(listRuns(store, cv)).toHaveLength(GOAL_IDLE_LIMIT)
    expect(checksOf(cv)).toHaveLength(GOAL_IDLE_LIMIT)
  }, 20_000)

  test('中间有一轮调用了工具时重新计数', async () => {
    const cv = conversation()
    script = [
      ok(textTurn('说明 1')),
      ok(textTurn('说明 2')),
      ...workRound('动手做了一步。'),
      ok(textTurn('说明 3')),
      ok(textTurn('说明 4')),
    ]
    verdicts = [
      verdict('not_met', '1'),
      verdict('not_met', '2'),
      verdict('not_met', '3'),
      verdict('not_met', '4'),
      verdict('met', '5'),
    ]

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)
    expect(listRuns(store, cv)).toHaveLength(5)
  }, 20_000)

  /** 需要用户处理的错误（此处为鉴权失败）：立即停止并写明原因，不自动重试。 */
  test('鉴权失败：目标转为 blocked，不评估、不重试', async () => {
    const cv = conversation()
    script = [() => new Response('bad key', { status: 401 })]

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
    await idle(cv)
    await settle()

    const goal = currentGoal(store, cv)
    expect(goal?.blockedCode).toBe('auth_failed')
    expect(goal?.blockedReason).toBeTruthy()
    expect(bodies).toHaveLength(1)
    expect(evalBodies).toHaveLength(0)
  }, 20_000)

  /**
   * 其余错误保留目标并自动重新发起。原始实现的失败形状相反：任何错误都使目标转为 blocked，一次偶发的上游 400
   * 也要用户手动继续。此处以 400（不在 agent 循环的重发表中）构造「本轮未正常结束」。
   */
  test('其他错误自动重新发起，成功一次后计数清零', async () => {
    const cv = conversation()
    const bad = () => new Response('{"error":{"message":"bad"}}', { status: 400 })
    script = [bad, bad, ...workRound('这次成功了。')]
    verdicts = [verdict('met', '完成')]

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)
    expect(listRuns(store, cv).map((r) => r.stopReason)).toEqual([
      'provider_error',
      'provider_error',
      'completed',
    ])
    expect(evalBodies).toHaveLength(1)
  }, 20_000)

  test(`连续出错超过 ${GOAL_RETRY_LIMIT} 次后转为 blocked`, async () => {
    const cv = conversation()
    const bad = () => new Response('{"error":{"message":"bad"}}', { status: 400 })
    script = Array.from({ length: GOAL_RETRY_LIMIT + 1 }, () => bad)

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
    await idle(cv)
    await settle()

    expect(listRuns(store, cv)).toHaveLength(GOAL_RETRY_LIMIT + 1)
    expect(currentGoal(store, cv)?.blockedReason).toContain(
      `连续 ${GOAL_RETRY_LIMIT + 1} 轮未正常结束`,
    )
    expect(evalBodies).toHaveLength(0)
  }, 20_000)

  /** 评估请求本身失败：目标转为 blocked 并写明评估失败，失败也作为一次评估记录。 */
  test('评估请求失败：目标转为 blocked', async () => {
    const cv = conversation()
    script = [ok(textTurn('做了一些。'))]
    verdicts = [() => new Response('no access', { status: 401 })]

    startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
    await idle(cv)

    expect(currentGoal(store, cv)?.blockedCode).toBe('goal_check_failed')
    expect(checksOf(cv).map((c) => c.verdict)).toEqual(['failed'])
  }, 20_000)

  test('中断本轮时目标转为 paused 并解除标记，不评估', async () => {
    const cv = conversation()
    const hang: { release: (() => void) | null } = { release: null }
    script = [
      () =>
        new Promise<Response>((resolve) => {
          hang.release = () =>
            resolve(new Response(textTurn('迟到的回答'), { headers: SSE_HEADERS }))
        }),
    ]

    try {
      startLoop(cv)
      await waitFor((e) => e.type === 'run.started')
      runs.interruptConversation(cv)
      await waitFor((e) => e.type === 'goal' && e.goal.status === 'paused')
      await idle(cv)
      expect(currentGoal(store, cv)?.status).toBe('paused')
      expect(evalBodies).toHaveLength(0)
      expect(listRuns(store, cv).at(-1)?.interruption).toMatchObject({
        source: 'user',
        ambiguousToolExecution: false,
      })
    } finally {
      hang.release?.()
    }
  }, 20_000)

  /** 评估期间占用该会话：停止指令中止评估请求，目标转为 paused，不记录评估。 */
  test('评估期间点击停止：目标转为 paused', async () => {
    const cv = conversation()
    const hang: { release: (() => void) | null } = { release: null }
    script = [ok(textTurn('做了。'))]
    verdicts = [
      () =>
        new Promise<Response>((resolve) => {
          hang.release = () => resolve(new Response(textTurn('{}'), { headers: SSE_HEADERS }))
        }),
    ]
    try {
      startLoop(cv)
      await until(() => evalBodies.length === 1, '评估请求已发出')
      expect(runs.hasRun(cv)).toBe(true)
      runs.interruptConversation(cv)
      await waitFor((e) => e.type === 'goal' && e.goal.status === 'paused')
      await idle(cv)
      expect(checksOf(cv)).toEqual([])
    } finally {
      hang.release?.()
    }
  }, 20_000)
})

describe('每一轮都评估', () => {
  /**
   * 原始失败形状：用户发送消息即解除自动继续标记，用户插话之后目标不再被评估，循环停止。
   * 现在用户消息发起的一轮结束时同样评估，未满足时自动继续。
   */
  test('用户消息发起的一轮结束时评估，并继续自动循环', async () => {
    const cv = conversation()
    const goal = seed(cv)
    runs.arm(cv, { goalId: goal.id, revision: goal.revision, since: 0, idleRounds: 0, failures: 0 })
    script = [...workRound('按你说的改了。'), ...workRound('全部完成。')]
    verdicts = [verdict('not_met', '还差一步'), verdict('met', '完成')]

    await startRun(cv, '先改一下登录页', undefined, deps())
    expect(runs.armedOf(cv)).not.toBeNull()
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)

    const [userRound, goalRound] = listRuns(store, cv)
    expect(checksOf(cv).map((c) => c.runId)).toEqual([userRound!.id, goalRound!.id])
  }, 20_000)

  /** 评估期间到达的消息排入队列，评估结束后先发起它，自动继续让位；那一轮结束时再评估。 */
  test('评估期间发送的消息在评估之后发起，优先于自动继续', async () => {
    const cv = conversation()
    const hang: { release: (() => void) | null } = { release: null }
    script = [...workRound('第一轮。'), ...workRound('处理了插话。')]
    verdicts = [
      () =>
        new Promise<Response>((resolve) => {
          hang.release = () =>
            resolve(
              new Response(textTurn(JSON.stringify({ verdict: 'not_met', reason: '未完' })), {
                headers: SSE_HEADERS,
              }),
            )
        }),
      verdict('met', '完成'),
    ]
    startLoop(cv)
    await until(() => evalBodies.length === 1, '评估请求已发出')
    await submitMessage(cv, { id: 'm-mid', content: '顺便看看日志', steer: false }, deps())
    expect(runs.queueOf(cv)).toHaveLength(1)
    hang.release?.()
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)

    const messages = store.db
      .query<{ content: string; origin: string | null }, [string]>(
        'SELECT content, origin FROM messages WHERE conversation_id = ? ORDER BY id',
      )
      .all(cv)
    expect(messages.map((m) => m.origin)).toEqual(['goal', null])
    expect(messages[1]?.content).toBe('顺便看看日志')
    expect(checksOf(cv)).toHaveLength(2)
  }, 20_000)
})

describe('后台工作', () => {
  /**
   * 子 agent 或后台命令仍在运行时，模型此刻的回答不是最终结果：不评估、不开始新一轮，等待回执发起的一轮。
   * 等待超过提醒间隔时发起一轮检查；回执到达后发起的一轮结束时照常评估。
   */
  test('运行中的子 agent：跳过评估，到期发起检查，回执的一轮结束后评估', async () => {
    const cv = conversation()
    runs.goalWaitMs = 150
    const child = new AbortController()
    subagents.add(cv, 'sub_1', { name: '查资料', kind: 'temp', controller: child })
    script = [...workRound('派出了子 agent。'), ok(textTurn('子 agent 还在运行，继续等待。'))]
    try {
      startLoop(cv)
      await until(() => listRuns(store, cv).length === 1 && !runs.hasRun(cv), '第一轮结束')
      await settle()
      expect(evalBodies).toHaveLength(0)
      expect(runs.armedOf(cv)).not.toBeNull()

      // 提醒到期：发起一轮检查，该轮结束时子 agent 仍在运行，同样不评估。
      await until(() => listRuns(store, cv).length === 2, '检查提醒发起了一轮', 5_000)
      expect(bodies.at(-1)).toContain('分钟')
      await until(() => !runs.hasRun(cv), '检查的一轮结束')
      expect(evalBodies).toHaveLength(0)
    } finally {
      subagents.remove(cv, 'sub_1', child)
    }

    // 子 agent 结束，回执发起一轮；该轮结束时评估。
    script = [ok(textTurn('子 agent 已返回结果，目标达成。'))]
    verdicts = [verdict('met', '回执显示已完成')]
    await submitMessage(
      cv,
      { id: 'rc_1', content: '[子 agent 回执] 查资料 已返回', steer: true, origin: 'subagent' },
      deps(),
    )
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)
    expect(evalBodies).toHaveLength(1)
    expect(checksOf(cv)[0]?.runId).toBe(listRuns(store, cv).at(-1)?.id)
  }, 20_000)

  /** 等待后台工作期间点击停止：没有可中断的一轮，停止即停止目标。 */
  test('等待后台工作时停止：目标转为 paused', async () => {
    const cv = conversation()
    const child = new AbortController()
    subagents.add(cv, 'sub_2', { name: '查资料', kind: 'temp', controller: child })
    script = [...workRound('派出了子 agent。')]
    try {
      startLoop(cv)
      await until(() => listRuns(store, cv).length === 1 && !runs.hasRun(cv), '第一轮结束')
      await settle()
      const sock = socket()
      subagents.remove(cv, 'sub_2', child)
      await handleCommand({ type: 'conversation.interrupt', conversationId: cv } as never, {
        ...deps(),
        ws: sock.ws,
      })
      expect(sock.sent).toHaveLength(0)
      expect(currentGoal(store, cv)?.status).toBe('paused')
      expect(runs.armedOf(cv)).toBeNull()
    } finally {
      subagents.remove(cv, 'sub_2', child)
    }
  }, 20_000)
})

describe('设立、清除与恢复', () => {
  test('对已停止的目标再执行一次 /goal：改写正文并继续执行，不新建目标', async () => {
    const cv = conversation()
    script = [...workRound('做不了。')]
    verdicts = [verdict('impossible', '缺依赖')]
    const first = startLoop(cv)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
    await idle(cv)

    script = [ok(textTurn('换个方向做完了。'))]
    verdicts = [verdict('met', '完成')]
    bodies = []
    events = []
    expect(setGoal(cv, '改成做乙', deps()).ok).toBe(true)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)

    const second = currentGoal(store, cv)
    expect(second?.id).toBe(first.id)
    expect(second?.objective).toBe('改成做乙')
    expect(bodies[0]).toContain('改成做乙')
  }, 20_000)

  test(`完成条件超过 ${GOAL_OBJECTIVE_MAX} 字符时拒绝并说明，不写入`, async () => {
    const cv = conversation()
    const sock = socket()
    await handleCommand(
      {
        type: 'goal.set',
        conversationId: cv,
        objective: '长'.repeat(GOAL_OBJECTIVE_MAX + 1),
      } as never,
      { ...deps(), ws: sock.ws },
    )
    expect(currentGoal(store, cv)).toBeNull()
    expect(sock.sent[0]?.type).toBe('command.rejected')
    expect(String(sock.sent[0]?.message)).toContain(String(GOAL_OBJECTIVE_MAX))
    expect(bodies).toEqual([])
  })

  /** 清除不中断正在运行的一轮；该轮结束时不评估，也不再发起下一轮。之后的 `/goal` 新建目标。 */
  test('运行中清除目标：本轮照常结束，不评估、不继续；再设立时新建目标', async () => {
    const cv = conversation()
    const hang: { release: (() => void) | null } = { release: null }
    script = [
      () =>
        new Promise<Response>((resolve) => {
          hang.release = () =>
            resolve(new Response(textTurn('本轮做完。'), { headers: SSE_HEADERS }))
        }),
    ]
    const first = startLoop(cv)
    await until(() => hang.release !== null, '本轮的请求已到达')
    const sock = socket()
    await handleCommand({ type: 'goal.clear', conversationId: cv } as never, {
      ...deps(),
      ws: sock.ws,
    })
    expect(sock.sent).toHaveLength(0)
    expect(currentGoal(store, cv)?.status).toBe('cleared')
    hang.release?.()
    await idle(cv)
    await settle()
    expect(listRuns(store, cv).at(-1)?.stopReason).toBe('completed')
    expect(evalBodies).toHaveLength(0)
    expect(listRuns(store, cv)).toHaveLength(1)

    script = [ok(textTurn('新的目标完成。'))]
    verdicts = [verdict('met', '完成')]
    expect(setGoal(cv, '另一件事', deps()).ok).toBe(true)
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)
    expect(currentGoal(store, cv)?.id).not.toBe(first.id)
  }, 20_000)

  test('没有目标时清除被拒绝并回复', async () => {
    const cv = conversation()
    const sock = socket()
    await handleCommand({ type: 'goal.clear', conversationId: cv } as never, {
      ...deps(),
      ws: sock.ws,
    })
    expect(sock.sent.map((f) => [f.type, f.command])).toEqual([['command.rejected', 'goal.clear']])
  })

  /**
   * 进程重启后标记为空，账本中的目标仍为 active：不自动开始任何一轮；用户在该会话中发送消息后，
   * 该轮结束时恢复评估，计数从此刻开始。
   */
  test('重启后不自动开始；用户发送消息后恢复评估，计时重新开始', async () => {
    const cv = conversation()
    seed(cv)
    await settle()
    expect(bodies).toEqual([])
    expect(runs.armedOf(cv)).toBeNull()

    script = [...workRound('继续做。')]
    verdicts = [verdict('not_met', '还没完')]
    const before = Date.now()
    await startRun(cv, '接着做', undefined, deps())
    await until(() => evalBodies.length === 1, '用户的一轮结束后评估')
    // 未满足：自动继续的下一轮按目标发起；脚本用完后以 401 结束，目标转为 blocked。
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'blocked')
    await idle(cv)
    expect(checksOf(cv)).toHaveLength(1)
    // 用户的一轮是两个请求（工具调用与收尾），其后是自动继续的一轮。
    expect(bodies[2]).toContain('[自动继续]')
    // 计时从接管时刻开始：评估之后的标记记录在用户的一轮结束时登记。
    expect(checksOf(cv)[0]!.createdAt).toBeGreaterThanOrEqual(before)
  }, 20_000)

  test('运行中拒绝设立目标，并给出原因', async () => {
    const cv = conversation()
    const hang: { release: (() => void) | null } = { release: null }
    script = [
      () =>
        new Promise<Response>((resolve) => {
          hang.release = () => resolve(new Response(textTurn('迟到'), { headers: SSE_HEADERS }))
        }),
    ]
    try {
      await startRun(cv, '先干点别的', undefined, deps())
      await until(() => hang.release !== null, '本轮的请求已到达')
      const r = setGoal(cv, '插进来的目标', deps())
      expect(r.ok).toBe(false)
      expect(r.ok === false && r.message).toContain('已有任务在执行')
      expect(currentGoal(store, cv)).toBeNull()
    } finally {
      hang.release?.()
    }
    await until(() => !runs.hasRun(cv), '本轮结束')
  }, 20_000)

  /** 预留与陈旧拒绝：排队时记录版本，实际发起前重新读取，版本变化即丢弃本次排队。 */
  test('排队期间目标被修改，本次排队作废', async () => {
    const cv = conversation()
    const goal = seed(cv)
    expect(resumeGoal(cv, deps())).toEqual({ ok: true })
    const edited = updateGoal(store, {
      conversationId: cv,
      goalId: goal.id,
      revision: goal.revision,
      action: 'edit',
      objective: '改成另一件事',
    })
    expect(edited.ok).toBe(true)
    await settle()
    expect(bodies).toHaveLength(0)
    expect(runs.hasRun(cv)).toBe(false)
    runs.disarm(cv)
  }, 20_000)
})

describe('goal 指令', () => {
  test('goal.set 写入账本并立即发起第一轮，接受时没有回执', async () => {
    const cv = conversation()
    script = [ok(textTurn('做完了。'))]
    verdicts = [verdict('met', '完成')]
    const sock = socket()
    await handleCommand(
      { type: 'goal.set', conversationId: cv, objective: '把测试跑绿' } as never,
      {
        ...deps(),
        ws: sock.ws,
      },
    )
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)
    expect(currentGoal(store, cv)?.objective).toBe('把测试跑绿')
    expect(sock.sent).toHaveLength(0)
  }, 20_000)

  test('空正文被拒绝，且拒绝有回执', async () => {
    const cv = conversation()
    const sock = socket()
    await handleCommand({ type: 'goal.set', conversationId: cv, objective: '   ' } as never, {
      ...deps(),
      ws: sock.ws,
    })
    expect(currentGoal(store, cv)).toBeNull()
    expect(sock.sent).toHaveLength(1)
    expect(sock.sent[0]?.type).toBe('command.rejected')
  })

  /**
   * 子会话只由创建它的图管理。经 `goal.set` / `goal.resume` 发起的轮次按顶层会话装配，
   * 子会话会因此取得派发能力；两条指令都在发起轮次之前拒绝，与 `message.send` 使用同一项检查。
   */
  test('对子会话设立或继续目标被拒绝，不写入目标、不发起轮次', async () => {
    const parent = conversation()
    const child = createConversation(store, {
      workspaceId: workspaceId as never,
      provider: 'fake',
      model: 'deepseek-v4-flash',
      source: 'temp',
      sourceRef: 'ad-hoc',
      parentConversationId: parent,
    }).id
    const sock = socket()

    await handleCommand(
      { type: 'goal.set', conversationId: child, objective: '再派发一次' } as never,
      { ...deps(), ws: sock.ws },
    )
    expect(currentGoal(store, child)).toBeNull()

    const paused = createGoal(store, { conversationId: child, objective: '已有的目标' })
    if (!paused.ok) throw new Error(paused.message)
    await handleCommand({ type: 'goal.resume', conversationId: child } as never, {
      ...deps(),
      ws: sock.ws,
    })
    await settle()

    expect(sock.sent.map((f) => [f.type, f.command, f.reason])).toEqual([
      ['command.rejected', 'goal.set', 'conflict'],
      ['command.rejected', 'goal.resume', 'conflict'],
    ])
    expect(listRuns(store, child)).toEqual([])
    expect(runs.isBusy(child)).toBe(false)
    expect(bodies).toEqual([])
  })

  /** resume **自行发起一轮**，不能等待下一次其他 run 收尾。 */
  test('goal.resume 把目标转回 active 并立即发起一轮', async () => {
    const cv = conversation()
    const goal = seed(cv)
    expect(
      updateGoal(store, {
        conversationId: cv,
        goalId: goal.id,
        revision: goal.revision,
        action: 'pause',
      }).ok,
    ).toBe(true)
    script = [ok(textTurn('做完了。'))]
    verdicts = [verdict('met', '完成')]
    const sock = socket()

    await handleCommand({ type: 'goal.resume', conversationId: cv } as never, {
      ...deps(),
      ws: sock.ws,
    })
    await waitFor((e) => e.type === 'goal' && e.goal.status === 'completed')
    await idle(cv)
    expect(sock.sent).toHaveLength(0)
    expect(bodies[0]).toContain('[自动继续]')
    expect(bodies[0]).toContain('慢慢做这件事')
  }, 20_000)

  test('会话正忙时继续被拒绝，不排入第二轮', () => {
    const cv = conversation()
    runs.reserve(cv, new AbortController())
    const r = resumeGoal(cv, deps())
    expect(r.ok).toBe(false)
    runs.release(cv)
  })

  test('没有目标时继续明确说明没有目标', () => {
    const cv = conversation()
    expect(resumeGoal(cv, deps())).toEqual({ ok: false, message: '该会话没有目标' })
  })
})

/**
 * 停止按钮。按会话中断返回 `boolean`，指令入口必须把它作为应答返回：丢弃该返回值时，
 * 「服务端正在处理」与「该指令无人处理」在界面上完全相同。
 */
describe('conversation.interrupt 指令', () => {
  test('会话没有运行中的 run、也没有目标在等待时必须拒绝，不能静默', async () => {
    const sock = socket()
    await handleCommand({ type: 'conversation.interrupt', conversationId: 'cv_idle' } as never, {
      ...deps(),
      ws: sock.ws,
    })
    expect(sock.sent).toHaveLength(1)
    expect(sock.sent[0]?.type).toBe('command.rejected')
    expect(sock.sent[0]?.command).toBe('conversation.interrupt')
  })

  test('实际中断成功时不发送回执：回执只在拒绝时发送', async () => {
    const sock = socket()
    const d = deps()
    const controller = new AbortController()
    d.runs.reserve('cv_live' as never, controller)
    d.runs.register('cv_live' as never, 'rn_live' as never)

    await handleCommand({ type: 'conversation.interrupt', conversationId: 'cv_live' } as never, {
      ...d,
      ws: sock.ws,
    })
    expect(controller.signal.aborted).toBe(true)
    expect(sock.sent).toHaveLength(0)
    d.runs.release('cv_live' as never)
  })
})

/**
 * 报错正文写入账本。覆盖 `runtime/session/turn/drive.ts` 接收 `run.error` 的步骤。
 *
 * **原始失败形状**：一条 `stop_reason = 'provider_error'` 的 run，账本中的 `error_message` 为 `null`：
 * 刷新之后「停止原因」只显示「模型服务出错」，连接失败、key 错误、上下文已满三种情形无法区分。
 */
describe('报错正文写入账本', () => {
  test('provider 报错的那一轮，error_message 与 error_code 都能读取', async () => {
    const cv = conversation()
    await startRun(cv, '随便说点什么', undefined, deps())
    await waitFor((e) => e.type === 'run.finished')

    const run = listRuns(store, cv).at(-1)
    expect(run?.stopReason).toBe('provider_error')
    expect(run?.errorCode).toBe('auth_failed')
    expect(run?.errorMessage).toBeTruthy()
  }, 20_000)

  /** 正常结束时不保留报错正文：保留时每一轮的读数条上都会显示上一次的错误。 */
  test('正常结束的一轮两列均为 null', async () => {
    const cv = conversation()
    script = [ok(textTurn('好了。'))]
    await startRun(cv, '随便说点什么', undefined, deps())
    await waitFor((e) => e.type === 'run.finished')

    const run = listRuns(store, cv).at(-1)
    expect(run?.stopReason).toBe('completed')
    expect(run?.errorMessage).toBe(null)
    expect(run?.errorCode).toBe(null)
  }, 20_000)
})
