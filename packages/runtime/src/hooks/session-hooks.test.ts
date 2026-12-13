/**
 * 覆盖钩子在会话中的接入：`session.ts` 的 `Session.ask`（UserPromptSubmit 在准备阶段之前）、`session/hooks.ts`
 * （哪些消息经过 UserPromptSubmit）、`session/turn/drive.ts` 的 `makeLoop`（附加内容并入每轮开始时的执行事实，
 * 注入运行中一轮的跟进消息同样经过钩子）与 `session/tool-context.ts`（每轮提供钩子端口）。
 */

import { afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HookPort, type ToolContext } from '@qywork/agent'
import type { AgentEvent, ConversationId, FollowUp, HookEntry } from '@qywork/core'
import { ContentStore, listConversations, listMessages, Store } from '@qywork/store'
import type { QyConfig } from '../config.ts'
import * as drive from '../session/turn/drive.ts'
import { prepareTurn } from '../session/turn/prepare.ts'
import type { SessionState } from '../session/types.ts'
import { Session } from '../session.ts'

const blobs = new ContentStore(':memory:')
let script = ''

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qywork-session-hooks-'))
  script = join(dir, 'hook.ts').replaceAll('\\', '/')
  await writeFile(
    script,
    `const input = JSON.parse(await Bun.stdin.text())
if (process.argv[2] === 'deny') { console.error('含有禁用词：' + input.prompt); process.exit(2) }
if (process.argv[2] === 'context') console.log(JSON.stringify({ context: '当前分支 main' }))
`,
  )
})

const restores: (() => void)[] = []
afterEach(() => {
  for (const restore of restores.splice(0)) restore()
})

function stateOf(s: Session): SessionState {
  return (s as unknown as { state: SessionState }).state
}

function promptHook(mode: 'deny' | 'context'): HookEntry {
  return { event: 'UserPromptSubmit', command: `bun "${script}" ${mode}` }
}

async function session(
  hooks: HookEntry[],
  over: Partial<ConstructorParameters<typeof Session>[0]> = {},
) {
  const store = new Store({ path: ':memory:' })
  const config: QyConfig = {
    active: { provider: 'p', model: 'deepseek-v4-flash' },
    providers: {
      p: {
        kind: 'openai_chat_completions',
        apiKey: 'sk-x',
        baseUrl: 'https://relay.example/v1',
        models: { 'deepseek-v4-flash': {} },
      },
    },
    hooks,
  }
  const s = new Session({
    content: blobs,
    store,
    config,
    workspaceRoot: await mkdtemp(join(tmpdir(), 'qywork-session-hooks-ws-')),
    signal: new AbortController().signal,
    ...over,
  })
  restores.push(() => store.close())
  return { s, store, config }
}

/** 替换 `makeLoop`，记录第四个参数（本轮 id 与钩子附加的执行事实），不发出模型请求。 */
function captureLoop(): { prompted: unknown[] } {
  const seen: { prompted: unknown[] } = { prompted: [] }
  const mock = spyOn(
    drive as unknown as { makeLoop(...args: unknown[]): { run(): AsyncGenerator<AgentEvent> } },
    'makeLoop',
  ).mockImplementation((...args: unknown[]) => {
    seen.prompted.push(args[3])
    return {
      async *run() {
        yield* [] as AgentEvent[]
      },
    }
  })
  restores.push(() => mock.mockRestore())
  return seen
}

test('UserPromptSubmit 拒绝：抛出原因，不创建会话、不写入消息', async () => {
  const { s, store } = await session([promptHook('deny')])
  const seen = captureLoop()
  const drain = async () => {
    for await (const _ of s.ask('删除全部文件')) {
      // 拒绝时不产生事件。
    }
  }
  await expect(drain()).rejects.toThrow(
    '用户配置的 UserPromptSubmit 钩子拒绝了本条消息：含有禁用词：删除全部文件',
  )
  expect(listConversations(store, stateOf(s).workspaceId as never)).toEqual([])
  expect(seen.prompted).toEqual([])
})

test('UserPromptSubmit 拒绝已有会话中的消息时，该会话不增加消息', async () => {
  const { s, store } = await session([])
  captureLoop()
  let conversationId: ConversationId | undefined
  for await (const ev of s.ask('第一条'))
    if (ev.type === 'run.started') conversationId = ev.conversationId
  stateOf(s).opts.config.hooks = [promptHook('deny')]
  const drain = async () => {
    for await (const _ of s.ask('删除全部文件', conversationId)) {
      // 拒绝时不产生事件。
    }
  }
  await expect(drain()).rejects.toThrow('含有禁用词')
  expect(listMessages(store, conversationId!, null).map((m) => m.content)).toEqual(['第一条'])
})

test('UserPromptSubmit 附加的内容随本轮交给对话循环，并排在每条消息提醒之前', async () => {
  const { s } = await session([promptHook('context')])
  const seen = captureLoop()
  for await (const _ of s.ask('整理文档')) {
    // 只检查装配参数。
  }
  expect(seen.prompted).toHaveLength(1)
  expect(seen.prompted[0]).toMatchObject({
    promptNotes: ['用户配置的 UserPromptSubmit 钩子附加的上下文：当前分支 main'],
  })
  // 真实的 makeLoop 把它写入每轮开始时的执行事实。
  restores.pop()?.()
  const state = stateOf(s)
  const plan = await prepareTurn(state, undefined, undefined)
  const loop = drive.makeLoop(state, plan, undefined, {
    runId: 'rn_x' as never,
    promptNotes: ['钩子内容'],
  }) as unknown as { deps: { runNotice?: string } }
  expect(loop.deps.runNotice?.startsWith('钩子内容')).toBe(true)
})

test('回执、目标自动继续与成员会话的消息不经过 UserPromptSubmit', async () => {
  const top = await session([promptHook('deny')])
  captureLoop()
  for await (const _ of top.s.ask('子 agent 的回执', undefined, { origin: 'subagent' })) {
    // 回执不是用户写下的消息，不被钩子拒绝。
  }
  const member = await session([promptHook('deny')], { member: true })
  for await (const _ of member.s.ask('父会话派发的任务')) {
    // 成员会话的消息由父会话的模型写下。
  }
  expect(listConversations(top.store, stateOf(top.s).workspaceId as never)).toHaveLength(1)
})

test('注入运行中一轮的用户消息同样经过 UserPromptSubmit：拒绝的不注入，放行的带上附加内容', async () => {
  const queue: FollowUp[] = [
    { id: 'q_1', content: '删除全部文件', steer: true },
    { id: 'q_2', content: '子 agent 的回执', steer: true, origin: 'subagent' },
  ]
  const { s } = await session([promptHook('deny')], { followUps: () => queue.splice(0) })
  const state = stateOf(s)
  const plan = await prepareTurn(state, undefined, undefined)
  const loop = drive.makeLoop(state, plan, undefined, {
    runId: 'rn_x' as never,
    promptNotes: [],
  }) as unknown as { deps: { followUps(): Promise<unknown[]> } }
  const taken = await loop.deps.followUps()
  expect(taken[0]).toEqual({
    id: 'q_1',
    rejected:
      '用户在本轮运行期间发送的一条消息被用户配置的 UserPromptSubmit 钩子拒绝，未送达：含有禁用词：删除全部文件',
  })
  expect(taken[1]).toMatchObject({ id: 'q_2', text: '子 agent 的回执', origin: 'subagent' })

  state.opts.config.hooks = [promptHook('context')]
  queue.push({ id: 'q_3', content: '补充要求', steer: true })
  expect(await loop.deps.followUps()).toEqual([
    {
      id: 'q_3',
      text: '补充要求',
      content: '补充要求',
      facts: '用户配置的 UserPromptSubmit 钩子附加的上下文：当前分支 main',
    },
  ])
})

test('每轮的工具上下文提供钩子端口，端口按运行中的配置执行', async () => {
  const { s } = await session([])
  const state = stateOf(s)
  const plan = await prepareTurn(state, undefined, undefined)
  const loop = drive.makeLoop(state, plan) as unknown as {
    deps: { makeToolContext(run: string, emit: () => void): ToolContext }
  }
  const port = loop.deps.makeToolContext('rn_ctx', () => {}).port(HookPort)
  expect(port).not.toBeNull()
  const call = { toolName: 'write_file', args: {} }
  expect((await port!.beforeTool(call, new AbortController().signal)).denied).toBeNull()
  state.opts.config.hooks = [{ event: 'PreToolUse', command: `bun "${script}" deny` }]
  expect((await port!.beforeTool(call, new AbortController().signal)).denied).toContain(
    '用户配置的 PreToolUse 钩子拒绝了本次调用',
  )
})
