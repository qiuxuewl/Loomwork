/**
 * 模型在一轮之中向用户提问（`ask_user`）的端到端回归测试。使用假 provider，不产生费用、不访问网络。
 *
 * 覆盖范围：`questions/table.ts` 的等待表、`commands/questions.ts` 的 `question.answer`、`commands/messages.ts` 在等待回答时
 * 把消息作为回答、`run-control.ts` 只为顶层会话提供提问端口，以及 `tools/src/ask/tool.ts` 经真实的对话循环执行：
 * 回答作为工具结果进入下一次请求、问题与回答写入 step、停止使等待以中断结束、子 agent 的工具表中没有 `ask_user`、
 * 问题开始等待时发布需要用户关注的事项。
 *
 * 使用真实链路的原因：易出错的是装配：回答是否回到同一轮的下一次请求、等待期间发送的消息是否被当作回答而不是排入
 * 一个本轮不会再取出的队列、停止之后卡片是否仍显示为可作答。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent, ConversationId, EventEnvelope } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import type { QyConfig } from '@qywork/runtime'
import {
  ContentStore,
  contentPathFor,
  createConversation,
  listMessages,
  listRuns,
  listSteps,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { EventBus } from '../bus.ts'
import { handleCommand } from '../commands.ts'
import { startRun } from '../run-control.ts'
import { RunManager } from '../runs.ts'
import { SubagentRegistry } from '../subagents.ts'
import { QuestionTable } from './table.ts'

// ───────────────────────── 假 provider ─────────────────────────

function sse(events: { type: string; [k: string]: unknown }[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}

const SSE_HEADERS = { 'content-type': 'text/event-stream' }
const usage = () => ({
  input_tokens: 10,
  output_tokens: 5,
  input_tokens_details: { cached_tokens: 0 },
})

function callTurn(callId: string, name: string, args: Record<string, unknown>): string {
  return sse([
    { type: 'response.created', response: { id: `resp_${callId}` } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: `fc_${callId}`, call_id: callId, name },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: `fc_${callId}`,
      delta: JSON.stringify(args),
    },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
    {
      type: 'response.completed',
      response: { id: `resp_${callId}`, status: 'completed', usage: usage() },
    },
  ])
}

function textTurn(text: string): string {
  return sse([
    { type: 'response.created', response: { id: 'resp_text' } },
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: { id: 'resp_text', status: 'completed', usage: usage() },
    },
  ])
}

/** 请求中工具表的名称。 */
function toolNames(body: string): string[] {
  return ((JSON.parse(body) as { tools?: { name?: string }[] }).tools ?? []).map(
    (t) => t.name ?? '',
  )
}

/** 子 agent 的请求：成员会话不注册 `subagent`，据此与顶层会话的请求区分。 */
const memberRequest = (body: string) => !toolNames(body).includes('subagent')

/** 一次请求的应答；函数形式在其 promise 兑现后才应答，用于构造运行中的状态。 */
let script: (string | (() => Promise<string>))[] = []
let bodies: string[] = []
let memberBodies: string[] = []

const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text()
    if (memberRequest(body)) {
      memberBodies.push(body)
      return new Response(textTurn('子任务完成。'), { headers: SSE_HEADERS })
    }
    bodies.push(body)
    const next = script.shift()
    // 脚本用完时返回 401（`auth_failed`，立即终止且不重发），不使服务端继续发起下一轮。
    if (!next) return new Response('脚本已用完', { status: 401 })
    return new Response(typeof next === 'function' ? await next() : next, { headers: SSE_HEADERS })
  },
})

// ───────────────────────── 装配 ─────────────────────────

let dir = ''
let store: Store
let content: ContentStore
let bus: EventBus
let runs: RunManager
let subagents: SubagentRegistry
let questions: QuestionTable
let config: QyConfig
let workspaceId = ''
let events: EventEnvelope[] = []

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qywork-ask-'))
  const dbPath = join(dir, 'ask.sqlite3')
  store = new Store({ path: dbPath })
  content = new ContentStore(contentPathFor(dbPath))
  bus = new EventBus()
  subagents = new SubagentRegistry()
  runs = new RunManager(store, bus, subagents)
  questions = new QuestionTable({ bus, store })
  config = {
    active: { provider: 'fake', model: 'deepseek-v4-flash' },
    providers: {
      fake: {
        kind: 'openai_responses',
        apiKey: 'sk-fake',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { 'deepseek-v4-flash': {} },
      },
    },
    mode: 'auto',
  }
  workspaceId = upsertWorkspace(store, dir, 'ask-ws').id
  bus.subscribe({ id: 'test', origin: 'cli', conversations: null, send: (f) => events.push(f) })
})

afterAll(async () => {
  await provider.stop(true)
  store?.close()
  content?.close()
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

function deps() {
  return { store, content, config, bus, runs, subagents, questions }
}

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

function conversation(): ConversationId {
  script = []
  bodies = []
  memberBodies = []
  events = []
  return createConversation(store, {
    workspaceId: workspaceId as never,
    provider: 'fake',
    model: 'deepseek-v4-flash',
  }).id
}

/** 等待的上限。机器负载较高时一轮的执行可达数秒，上限按此放宽，不影响通过时的耗时。 */
const WAIT = 30_000

/** 会话 `cv` 收到的该类事件。按会话筛选：上一条用例遗留的轮次仍可能发出事件。 */
function seen<T extends AgentEvent['type']>(
  type: T,
  cv: ConversationId,
): Extract<AgentEvent, { type: T }>[] {
  return events
    .filter((f) => f.conversationId === cv && f.event.type === type)
    .map((f) => f.event) as never
}

/** 本轮的 `ask_user` step。 */
function askStep(cv: ConversationId) {
  const run = listRuns(store, cv).at(-1)
  return run ? listSteps(store, run.id).find((s) => s.toolName === 'ask_user') : undefined
}

/**
 * 等到 `ask_user` 进入等待，返回其 step id。`tool.started` 先于执行发出；写入「即将执行」与登记等待在同一个同步段中完成
 * （`tool-wave.ts` 的 `markExecuting` 之后直到端口的 `ask`），因此以前者为判据。
 */
async function asked(cv: ConversationId): Promise<string> {
  await until(() => !!askStep(cv)?.executionStartedAt, 'ask_user 进入等待', WAIT)
  return askStep(cv)!.id
}

async function finished(
  cv: ConversationId,
): Promise<Extract<AgentEvent, { type: 'run.finished' }>> {
  await until(() => seen('run.finished', cv).length > 0, '本轮结束', WAIT)
  return seen('run.finished', cv)[0]!
}

async function idle(cv: ConversationId): Promise<void> {
  await until(() => !runs.isBusy(cv), '会话空闲', WAIT)
}

const DB = {
  question: '用哪种数据库？',
  options: [
    { label: 'SQLite', description: '单文件，无需服务' },
    { label: 'PostgreSQL', description: '需要单独部署' },
  ],
  multi_select: false,
}
const FEATURES = {
  question: '首版包含哪些功能？',
  options: [
    { label: '登录', description: '' },
    { label: '导出', description: '' },
    { label: '统计', description: '' },
  ],
  multi_select: true,
}

// ───────────────────────── 用例 ─────────────────────────

describe('提问、回答与继续', () => {
  test('卡片作答：单选与多选加文字的回答作为工具结果进入同一轮的下一次请求，问题与回答写入该 step', async () => {
    const cv = conversation()
    script = [
      callTurn('call_ask', 'ask_user', { questions: [DB, FEATURES] }),
      textTurn('按 PostgreSQL 实现。'),
    ]
    void startRun(cv, '搭一个后台', undefined, deps())
    const stepId = await asked(cv)
    // 等待期间该 step 仍为执行中，参数里有完整的问题：断线重连后重新读取历史的界面据此显示可作答的卡片。
    expect(askStep(cv)?.status).toBe('running')
    expect(askStep(cv)?.payload).toMatchObject({ args: { questions: [DB, FEATURES] } })

    // 从另一条连接作答，与重连后的界面相同：回答按会话与 step 寻址，不依赖发起本轮的连接。
    const sock = socket()
    await handleCommand(
      {
        type: 'question.answer',
        conversationId: cv,
        stepId,
        answers: [{ selected: [1] }, { selected: [0, 2], text: '另加暗色主题' }],
      },
      { ...deps(), ws: sock.ws },
    )
    expect(sock.sent).toEqual([])
    const end = await finished(cv)
    expect(end.status).toBe('done')

    expect(bodies).toHaveLength(2)
    const second = bodies[1]!
    expect(second).toContain('用户的回答')
    expect(second).toContain('选择：PostgreSQL')
    expect(second).toContain('选择：登录、统计')
    expect(second).toContain('用户输入：另加暗色主题')

    const tool = seen('tool.finished', cv).find((e) => e.stepId === stepId)!
    expect(tool.status).toBe('success')
    // 历史回看：问题在参数中，回答在结果中，刷新后由同一条 step 重建只读卡片。
    const step = askStep(cv)!
    expect(step.status).toBe('success')
    expect(step.payload).toMatchObject({
      kind: 'tool_result',
      args: { questions: [DB, FEATURES] },
      outcome: {
        data: {
          answers: [
            { question: '用哪种数据库？', selected: ['PostgreSQL'] },
            { question: '首版包含哪些功能？', selected: ['登录', '统计'], text: '另加暗色主题' },
          ],
        },
      },
    })
    await idle(cv)
  }, 60_000)

  test('问题开始等待回答时发布需要用户关注的事项：原因为等待用户回复，正文为第一个问题', async () => {
    const cv = conversation()
    script = [callTurn('call_ask', 'ask_user', { questions: [DB, FEATURES] }), textTurn('好的。')]
    void startRun(cv, '搭一个后台', undefined, deps())
    const stepId = await asked(cv)
    // 该事件推送给所有客户端，信封不带会话 id，按事件中的会话 id 筛选。
    const awaiting = () =>
      events
        .map((f) => f.event)
        .filter(
          (e): e is Extract<AgentEvent, { type: 'conversation.attention' }> =>
            e.type === 'conversation.attention' && e.conversationId === cv,
        )
        .filter((e) => e.reason === 'awaiting_user')
    await until(() => awaiting().length > 0, '发布等待用户回复', WAIT)
    expect(awaiting()).toHaveLength(1)
    expect(awaiting()[0]).toMatchObject({ conversationId: cv, detail: '用哪种数据库？' })

    await handleCommand(
      {
        type: 'question.answer',
        conversationId: cv,
        stepId,
        answers: [{ selected: [0] }, { selected: [0] }],
      },
      { ...deps(), ws: socket().ws },
    )
    await finished(cv)
    await idle(cv)
  }, 60_000)

  test('不合法的回答被拒绝，问题仍可作答；已结束的问题再次作答被拒绝', async () => {
    const cv = conversation()
    script = [callTurn('call_ask', 'ask_user', { questions: [DB] }), textTurn('好的。')]
    void startRun(cv, '选一个数据库', undefined, deps())
    const stepId = await asked(cv)
    const sock = socket()
    const answer = (answers: unknown) =>
      handleCommand({ type: 'question.answer', conversationId: cv, stepId, answers } as never, {
        ...deps(),
        ws: sock.ws,
      })
    await answer([{ selected: [0, 1] }])
    expect(sock.sent).toEqual([
      {
        type: 'command.rejected',
        command: 'question.answer',
        reason: 'invalid_payload',
        message: '第 1 个问题只能选择一项',
      },
    ])
    expect(askStep(cv)?.status).toBe('running')
    await answer([{ selected: [0] }])
    await finished(cv)
    await answer([{ selected: [1] }])
    expect(sock.sent.at(-1)).toMatchObject({ reason: 'conflict', message: '该问题已结束' })
    expect(bodies[1]).toContain('选择：SQLite')
    await idle(cv)
  }, 60_000)
})

describe('以普通消息作答', () => {
  test('等待回答时输入框发送的消息成为回答，不进入队列，也不写为新的用户消息', async () => {
    const cv = conversation()
    script = [callTurn('call_ask', 'ask_user', { questions: [DB] }), textTurn('改用 JSON 文件。')]
    void startRun(cv, '选一个数据库', undefined, deps())
    const stepId = await asked(cv)
    const sock = socket()
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-answer',
        conversationId: cv,
        content: '先不用数据库，存 JSON 文件',
        attachments: [
          {
            type: 'file',
            name: 'schema.md',
            mime: 'text/markdown',
            size: 0,
            path: 'docs/schema.md',
          },
        ],
      },
      { ...deps(), ws: sock.ws },
    )
    expect(sock.sent).toEqual([])
    expect(runs.queueOf(cv)).toEqual([])
    expect(seen('queue.changed', cv)).toEqual([])
    await finished(cv)
    expect(bodies[1]).toContain('用户没有选择选项，在输入框中回复')
    expect(bodies[1]).toContain('先不用数据库，存 JSON 文件')
    expect(bodies[1]).toContain('附件：docs/schema.md')
    expect(seen('tool.finished', cv).find((e) => e.stepId === stepId)?.outcome.data).toEqual({
      message: '先不用数据库，存 JSON 文件\n附件：docs/schema.md',
    })
    expect(listMessages(store, cv).map((m) => m.content)).toEqual(['选一个数据库'])
    await idle(cv)
  }, 60_000)

  test('没有等待回答的问题时，运行中发送的消息照常排入队列', async () => {
    const cv = conversation()
    let release!: () => void
    const held = new Promise<void>((r) => {
      release = r
    })
    script = [
      callTurn('call_ls', 'list_dir', { path: '.' }),
      () => held.then(() => textTurn('目录已列出。')),
      textTurn('已处理排队的消息。'),
    ]
    void startRun(cv, '列目录', undefined, deps())
    await until(() => bodies.length === 2, '第二次请求已发出', WAIT)
    const sock = socket()
    await handleCommand(
      { type: 'message.send', clientRequestId: 'req-q', conversationId: cv, content: '排队' },
      { ...deps(), ws: sock.ws },
    )
    expect(sock.sent).toEqual([])
    expect(runs.queueOf(cv).map((f) => f.content)).toEqual(['排队'])
    release()
    await until(() => bodies.length === 3, '排队的消息发起下一轮', WAIT)
    await idle(cv)
  }, 60_000)
})

describe('停止', () => {
  test('等待回答时停止：本轮以中断结束，该调用以中断结束，问题不再可作答', async () => {
    const cv = conversation()
    script = [callTurn('call_ask', 'ask_user', { questions: [DB] })]
    void startRun(cv, '选一个数据库', undefined, deps())
    const stepId = await asked(cv)
    const sock = socket()
    await handleCommand(
      { type: 'conversation.interrupt', conversationId: cv },
      { ...deps(), ws: sock.ws },
    )
    const end = await finished(cv)
    expect(end.status).toBe('interrupted')
    await idle(cv)
    const tool = seen('tool.finished', cv).find((e) => e.stepId === stepId)!
    expect(tool.status).toBe('failure')
    expect(tool.outcome.errorKind).toBe('interrupted')
    expect(askStep(cv)?.status).toBe('failure')
    // 卡片按已结束处理：作答被拒绝，输入框的消息不再被当作回答。
    await handleCommand(
      { type: 'question.answer', conversationId: cv, stepId, answers: [{ selected: [0] }] },
      { ...deps(), ws: sock.ws },
    )
    expect(sock.sent.at(-1)).toMatchObject({ reason: 'conflict', message: '该问题已结束' })
    expect(questions.reply(cv, '晚到的回答')).toBe(false)
    expect(bodies).toHaveLength(1)
  }, 60_000)
})

describe('只有顶层会话可以提问', () => {
  test('顶层会话的工具表有 ask_user，它派出的子 agent 的工具表没有', async () => {
    const cv = conversation()
    script = [
      callTurn('call_sub', 'subagent', { name: '核对', task: '核对目录结构' }),
      textTurn('已派发。'),
      textTurn('收到回执。'),
    ]
    void startRun(cv, '派一个子 agent 核对目录', undefined, deps())
    await until(() => memberBodies.length > 0, '子 agent 发出请求', WAIT)
    expect(toolNames(bodies[0]!)).toContain('ask_user')
    expect(toolNames(memberBodies[0]!)).not.toContain('ask_user')
    await until(() => !runs.isBusy(cv) && !subagents.has(cv), '会话与子 agent 都已结束', WAIT)
  }, 60_000)
})
