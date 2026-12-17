/**
 * 「自动审批」下的逐次确认与计划模式的端到端回归测试。使用假 provider，不产生费用、不访问网络。
 *
 * 覆盖范围：`questions/table.ts` 的权限确认与计划审批（`portsFor`、`pendingPermission`）、`commands/questions.ts` 的
 * `question.answer`、`commands/messages.ts` 在等待时把消息作为回答、`conversations/mode.ts` 的模式写入与广播、
 * runtime `session/permission.ts` 的裁决与 `tools/src/plan/tool.ts`，经真实的对话循环执行：
 * 被拒命令经用户允许后执行这一次、用户拒绝时未执行、没有界面时保持原拒绝文字、等待期间停止时记为未执行、
 * 计划模式下只放行读取、批准计划后会话模式改为所选值且之后的调用按新模式裁决、选择继续修改后仍为计划模式。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolRegistry } from '@qywork/agent'
import type { AgentEvent, ConversationId, EventEnvelope, MediaOutput } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import type { QyConfig } from '@qywork/runtime'
import {
  ContentStore,
  contentPathFor,
  createConversation,
  getConversation,
  listRuns,
  listSteps,
  Store,
  setConversationMode,
  upsertWorkspace,
} from '@qywork/store'
import { MEDIA_TOOLS, registerToolCatalog } from '@qywork/tools'
import { EventBus } from '../bus.ts'
import { handleCommand } from '../commands.ts'
import { startRun, submitMessage } from '../run-control.ts'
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

let script: string[] = []
let bodies: string[] = []

const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    bodies.push(await req.text())
    const next = script.shift()
    // 脚本用完时返回 401（`auth_failed`，立即终止且不重发），不使服务端继续发起下一轮。
    if (!next) return new Response('脚本已用完', { status: 401 })
    return new Response(next, { headers: SSE_HEADERS })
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
  dir = await mkdtemp(join(tmpdir(), 'qywork-confirm-'))
  const dbPath = join(dir, 'confirm.sqlite3')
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
  workspaceId = upsertWorkspace(store, dir, 'confirm-ws').id
  bus.subscribe({ id: 'test', origin: 'cli', conversations: null, send: (f) => events.push(f) })
})

afterAll(async () => {
  await provider.stop(true)
  store?.close()
  content?.close()
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

/** 有界面的顶层会话：带等待表。 */
function deps() {
  return { store, content, config, bus, runs, subagents, questions }
}

/** 没有界面可作答：不带等待表，与成员会话、`qy exec` 同样没有确认端口。 */
function headless() {
  return { store, content, config, bus, runs, subagents }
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

function conversation(mode: 'auto' | 'plan' = 'auto'): ConversationId {
  script = []
  bodies = []
  events = []
  const id = createConversation(store, {
    workspaceId: workspaceId as never,
    provider: 'fake',
    model: 'deepseek-v4-flash',
  }).id
  setConversationMode(store, id, mode)
  return id
}

const WAIT = 30_000

function seen<T extends AgentEvent['type']>(
  type: T,
  cv: ConversationId,
): Extract<AgentEvent, { type: T }>[] {
  return events
    .filter((f) => f.conversationId === cv && f.event.type === type)
    .map((f) => f.event) as never
}

function stepOf(cv: ConversationId, toolName: string) {
  const run = listRuns(store, cv).at(-1)
  return run ? listSteps(store, run.id).filter((s) => s.toolName === toolName) : []
}

async function finished(cv: ConversationId) {
  await until(() => seen('run.finished', cv).length > 0, '本轮结束', WAIT)
  await until(() => !runs.isBusy(cv), '会话空闲', WAIT)
  return seen('run.finished', cv)[0]!
}

/** 写入全局数据目录的命令：auto 下被规则拒绝（位于工作区之外的全局数据目录），允许后写入测试用的隔离目录。 */
function homeWrite(name: string): { command: string; target: string } {
  const target = join(process.env.QYWORK_HOME as string, name)
  return { command: `echo ok > "${target.replaceAll('\\', '/')}"`, target }
}

const answer = (cv: ConversationId, stepId: string, selected: number) =>
  handleCommand(
    { type: 'question.answer', conversationId: cv, stepId, answers: [{ selected: [selected] }] },
    { ...deps(), ws: socket().ws },
  )

// ───────────────────────── 逐次确认 ─────────────────────────

describe('自动审批下的逐次确认', () => {
  test('被规则拒绝的命令等待确认；用户允许后执行这一次，确认随之撤下', async () => {
    const cv = conversation()
    const { command, target } = homeWrite(`allowed-${crypto.randomUUID()}.txt`)
    script = [callTurn('call_w', 'run_command', { command }), textTurn('已写入。')]
    void startRun(cv, '写一个文件', undefined, deps())

    await until(() => questions.pendingPermission(cv) !== null, '命令等待确认', WAIT)
    const pending = questions.pendingPermission(cv)!
    expect(pending.command).toBe(command)
    expect(pending.reason).toContain('位于工作区之外')
    const requested = seen('tool.permission', cv)
    expect(requested).toEqual([
      {
        type: 'tool.permission',
        stepId: pending.stepId,
        request: { reason: pending.reason, command },
      },
    ])
    // 等待期间该调用尚未执行：「即将执行」时间戳在放行之后才写入。
    expect(stepOf(cv, 'run_command')[0]?.executionStartedAt).toBeNull()
    expect(existsSync(target)).toBe(false)

    await answer(cv, pending.stepId, 0)
    const end = await finished(cv)
    expect(end.status).toBe('done')
    expect(existsSync(target)).toBe(true)
    expect((await readFile(target, 'utf8')).trim()).toContain('ok')
    const tool = seen('tool.finished', cv).find((e) => e.stepId === pending.stepId)!
    expect(tool.outcome).toMatchObject({ status: 'success', executed: true })
    expect(seen('tool.permission', cv).at(-1)).toEqual({
      type: 'tool.permission',
      stepId: pending.stepId,
      request: null,
    })
    expect(questions.pendingPermission(cv)).toBeNull()
    // 允许只作用于这一次：会话仍为自动审批。
    expect(getConversation(store, cv)?.mode).toBe('auto')
  }, 60_000)

  /** 原始失败形状：后台命令被允许一次后进程常驻，此后经 background_command 写入的命令不再裁决。 */
  test('以 background 启动的被拒命令不询问，按规则拒绝', async () => {
    const cv = conversation()
    const { command, target } = homeWrite(`background-${crypto.randomUUID()}.txt`)
    script = [
      callTurn('call_w', 'run_command', { command, background: true }),
      textTurn('已标为受阻。'),
    ]
    void startRun(cv, '写一个文件', undefined, deps())
    const end = await finished(cv)
    expect(end.status).toBe('done')
    expect(seen('tool.permission', cv)).toEqual([])
    expect(existsSync(target)).toBe(false)
    const tool = seen('tool.finished', cv).at(-1)!
    expect(tool.outcome).toMatchObject({ executed: false, errorKind: 'permission_denied' })
  }, 60_000)

  /** 原始失败形状：定时任务触发的一轮等待无人作答的确认，该轮不结束，此后的每次触发都因会话忙碌被跳过。 */
  test('定时任务触发的一轮不询问：被拒命令按规则拒绝，该轮照常结束', async () => {
    const cv = conversation()
    const { command, target } = homeWrite(`unattended-${crypto.randomUUID()}.txt`)
    script = [callTurn('call_w', 'run_command', { command }), textTurn('已标为受阻。')]
    await submitMessage(
      cv,
      { id: crypto.randomUUID(), content: '写一个文件', steer: false, unattended: true },
      deps(),
    )
    const end = await finished(cv)
    expect(end.status).toBe('done')
    expect(seen('tool.permission', cv)).toEqual([])
    expect(existsSync(target)).toBe(false)
    const tool = seen('tool.finished', cv).at(-1)!
    expect(tool.outcome).toMatchObject({ executed: false, errorKind: 'permission_denied' })
  }, 60_000)

  test('用户拒绝：命令未执行，模型收到用户拒绝的结果', async () => {
    const cv = conversation()
    const { command, target } = homeWrite(`denied-${crypto.randomUUID()}.txt`)
    script = [callTurn('call_w', 'run_command', { command }), textTurn('不写了。')]
    void startRun(cv, '写一个文件', undefined, deps())
    await until(() => questions.pendingPermission(cv) !== null, '命令等待确认', WAIT)
    const { stepId } = questions.pendingPermission(cv)!

    await answer(cv, stepId, 1)
    await finished(cv)
    expect(existsSync(target)).toBe(false)
    const tool = seen('tool.finished', cv).find((e) => e.stepId === stepId)!
    expect(tool.outcome).toMatchObject({
      status: 'failure',
      executed: false,
      errorKind: 'permission_denied',
    })
    expect(bodies[1]).toContain('用户拒绝执行该命令')
  }, 60_000)

  test('等待确认时输入框发送的消息即拒绝，消息正文交给模型，不排入队列', async () => {
    const cv = conversation()
    const { command, target } = homeWrite(`replied-${crypto.randomUUID()}.txt`)
    script = [callTurn('call_w', 'run_command', { command }), textTurn('改为写入工作区。')]
    void startRun(cv, '写一个文件', undefined, deps())
    await until(() => questions.pendingPermission(cv) !== null, '命令等待确认', WAIT)

    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-deny',
        conversationId: cv,
        content: '写到工作区里',
      },
      { ...deps(), ws: socket().ws },
    )
    await finished(cv)
    expect(existsSync(target)).toBe(false)
    expect(runs.queueOf(cv)).toEqual([])
    expect(bodies[1]).toContain('用户拒绝执行该命令，并在输入框中回复')
    expect(bodies[1]).toContain('写到工作区里')
  }, 60_000)

  test('没有界面可作答时不询问，保持原拒绝文字', async () => {
    const cv = conversation()
    const { command, target } = homeWrite(`headless-${crypto.randomUUID()}.txt`)
    script = [callTurn('call_w', 'run_command', { command }), textTurn('已标为受阻。')]
    void startRun(cv, '写一个文件', undefined, headless())
    await finished(cv)
    expect(existsSync(target)).toBe(false)
    expect(seen('tool.permission', cv)).toEqual([])
    expect(bodies[1]).toContain('该命令已被权限规则拒绝')
    expect(bodies[1]).toContain('将权限模式更改为完全访问')
  }, 60_000)

  test('等待确认时停止：本轮以中断结束，该调用记为未执行，确认不再可作答', async () => {
    const cv = conversation()
    const { command, target } = homeWrite(`stopped-${crypto.randomUUID()}.txt`)
    script = [callTurn('call_w', 'run_command', { command })]
    void startRun(cv, '写一个文件', undefined, deps())
    await until(() => questions.pendingPermission(cv) !== null, '命令等待确认', WAIT)
    const { stepId } = questions.pendingPermission(cv)!

    const sock = socket()
    await handleCommand(
      { type: 'conversation.interrupt', conversationId: cv },
      { ...deps(), ws: sock.ws },
    )
    const end = await finished(cv)
    expect(end.status).toBe('interrupted')
    const step = stepOf(cv, 'run_command')[0]!
    expect(step.status).toBe('failure')
    expect(step.payload).toMatchObject({
      outcome: { executed: false, errorKind: 'interrupted' },
    })
    expect(questions.pendingPermission(cv)).toBeNull()
    expect(seen('tool.permission', cv).at(-1)?.request).toBeNull()
    await handleCommand(
      { type: 'question.answer', conversationId: cv, stepId, answers: [{ selected: [0] }] },
      { ...deps(), ws: sock.ws },
    )
    expect(sock.sent.at(-1)).toMatchObject({ reason: 'conflict', message: '该问题已结束' })
    expect(existsSync(target)).toBe(false)
  }, 60_000)
})

// ───────────────────────── 计划模式 ─────────────────────────

describe('计划模式', () => {
  test('只放行读取；批准计划后会话模式改为所选值并广播，同一轮中之后的写入按新模式执行', async () => {
    const cv = conversation('plan')
    await writeFile(join(dir, 'notes.md'), '现状')
    script = [
      callTurn('call_w1', 'write_file', { path: 'out.md', content: '草稿' }),
      callTurn('call_cmd', 'run_command', { command: 'echo hi' }),
      callTurn('call_r', 'read_file', { path: 'notes.md' }),
      callTurn('call_plan', 'submit_plan', { plan: '## 计划\n1. 写入 out.md' }),
      callTurn('call_w2', 'write_file', { path: 'out.md', content: '正文' }),
      textTurn('已按计划完成。'),
    ]
    void startRun(cv, '先出计划再写', undefined, deps())
    await until(
      () => stepOf(cv, 'submit_plan')[0]?.executionStartedAt != null,
      '计划等待批准',
      WAIT,
    )

    const finishedOf = (name: string) =>
      seen('tool.finished', cv).filter((e) => stepOf(cv, name).some((s) => s.id === e.stepId))
    expect(finishedOf('write_file')[0]?.outcome).toMatchObject({
      executed: false,
      errorKind: 'permission_denied',
    })
    expect(finishedOf('run_command')[0]?.outcome).toMatchObject({
      executed: false,
      errorKind: 'permission_denied',
    })
    expect(finishedOf('read_file')[0]?.outcome).toMatchObject({ status: 'success' })
    expect(existsSync(join(dir, 'out.md'))).toBe(false)
    expect(seen('tool.permission', cv)).toEqual([])
    expect(getConversation(store, cv)?.mode).toBe('plan')

    const planStep = stepOf(cv, 'submit_plan')[0]!.id
    await answer(cv, planStep, 0)
    const end = await finished(cv)
    expect(end.status).toBe('done')
    expect(getConversation(store, cv)?.mode).toBe('auto')
    expect(seen('conversation.updated', cv).at(-1)).toMatchObject({ mode: 'auto' })
    expect(await readFile(join(dir, 'out.md'), 'utf8')).toBe('正文')
    expect(finishedOf('submit_plan')[0]?.outcome).toMatchObject({
      status: 'success',
      data: { kind: 'approved', mode: 'auto' },
    })
    expect(bodies[4]).toContain('用户已批准计划，权限模式已切换为「自动审批」')
    await rm(join(dir, 'out.md'))
  }, 60_000)

  test('选择继续修改：模式仍为计划，之后的写入仍被拒绝', async () => {
    const cv = conversation('plan')
    script = [
      callTurn('call_plan', 'submit_plan', { plan: '1. 写入 kept.md' }),
      callTurn('call_w', 'write_file', { path: 'kept.md', content: 'x' }),
      textTurn('等待修改意见。'),
    ]
    void startRun(cv, '先出计划', undefined, deps())
    await until(
      () => stepOf(cv, 'submit_plan')[0]?.executionStartedAt != null,
      '计划等待批准',
      WAIT,
    )
    await answer(cv, stepOf(cv, 'submit_plan')[0]!.id, 2)
    await finished(cv)
    expect(getConversation(store, cv)?.mode).toBe('plan')
    // 本轮生成标题时同样广播 `conversation.updated`，其中的模式仍为计划。
    expect(seen('conversation.updated', cv).map((e) => e.mode)).not.toContain('auto')
    expect(bodies[1]).toContain('用户选择继续修改')
    expect(existsSync(join(dir, 'kept.md'))).toBe(false)
  }, 60_000)

  test('等待批准时输入框发送的消息作为修改意见，模式仍为计划', async () => {
    const cv = conversation('plan')
    script = [
      callTurn('call_plan', 'submit_plan', { plan: '1. 重写首页' }),
      textTurn('按意见修改。'),
    ]
    void startRun(cv, '先出计划', undefined, deps())
    await until(
      () => stepOf(cv, 'submit_plan')[0]?.executionStartedAt != null,
      '计划等待批准',
      WAIT,
    )
    await handleCommand(
      {
        type: 'message.send',
        clientRequestId: 'req-plan',
        conversationId: cv,
        content: '只改标题',
      },
      { ...deps(), ws: socket().ws },
    )
    await finished(cv)
    expect(getConversation(store, cv)?.mode).toBe('plan')
    expect(bodies[1]).toContain('用户未批准计划')
    expect(bodies[1]).toContain('只改标题')
  }, 60_000)

  test('会话不在计划模式时提交计划不等待，按当前模式继续', async () => {
    const cv = conversation('auto')
    script = [callTurn('call_plan', 'submit_plan', { plan: '1. 写入' }), textTurn('直接执行。')]
    void startRun(cv, '写入', undefined, deps())
    await finished(cv)
    expect(bodies[1]).toContain('不是计划模式')
    expect(getConversation(store, cv)?.mode).toBe('auto')
  }, 60_000)
})

// ───────────────────────── 等待表的前提 ─────────────────────────

/**
 * 等待表每个会话至多一个等待：权限确认只针对声明了命令行的调用，这些工具都不并行执行；
 * 提问与计划同样不并行。任一项改为可并行时，同一波次的第二个确认以「已有一个问题在等待回答」失败。
 */
test('声明了命令行的内置工具与提问、计划工具都不与其他调用并行', () => {
  const registry = new ToolRegistry()
  registerToolCatalog(registry, Object.keys(MEDIA_TOOLS) as MediaOutput[])
  const waiting = registry
    .list()
    .filter((s) => s.commandLine || s.name === 'ask_user' || s.name === 'submit_plan')
  expect(waiting.map((s) => s.name).sort()).toEqual([
    'ask_user',
    'enable_mcp_server',
    'move_mcp_server',
    'run_command',
    'submit_plan',
    'write_mcp_server',
  ])
  const parallel = (s: (typeof waiting)[number]) =>
    typeof s.parallelSafe === 'function' ? s.parallelSafe({}) : (s.parallelSafe ?? false)
  expect(waiting.filter(parallel).map((s) => s.name)).toEqual([])
})
