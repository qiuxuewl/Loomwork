/**
 * 覆盖对话循环调用钩子端口（`ports/hooks.ts`）的三处：`tool-wave.ts` 的 `executeWithHooks`（PreToolUse / PostToolUse）、
 * `turn-end.ts` 的 `endTurn`（Stop 与自动继续的次数上限），以及 `index.ts` 的跟进注入中被 UserPromptSubmit 拒绝的消息。
 * 钩子命令本身的执行见 runtime 的 `hooks/hooks.test.ts`。
 */

import { expect, test } from 'bun:test'
import type { ChatRequest, LlmAdapter } from '@qywork/ai'
import type { AgentEvent, ToolOutcomeWire } from '@qywork/core'
import { AgentLoop } from '../index.ts'
import { HookPort } from '../ports/hooks.ts'
import type { PortKey } from '../ports/key.ts'
import { type PermissionVerdict, ToolRegistry } from '../registry.ts'
import { baseCtx, call, fakeAdapter, noopPersistence } from './fixtures.test-helper.ts'
import { STOP_HOOK_CONTINUE_LIMIT } from './turn-end.ts'
import type { LoopDeps } from './types.ts'

/** 记录每次调用的钩子端口，结论由测试给定。 */
function fakeHooks(opts: {
  deny?: (toolName: string) => string | null
  preNotes?: string[]
  postNotes?: (toolName: string) => string[]
  stop?: (continuations: number) => string | null
}) {
  const log: string[] = []
  const stops: number[] = []
  const post: { toolName: string; outcome: { status: string; message: string } }[] = []
  const port: HookPort = {
    async beforeTool(c) {
      log.push(`pre:${c.toolName}`)
      return { denied: opts.deny?.(c.toolName) ?? null, notes: opts.preNotes ?? [] }
    },
    async afterTool(c) {
      log.push(`post:${c.toolName}`)
      post.push({ toolName: c.toolName, outcome: c.outcome })
      return { notes: opts.postNotes?.(c.toolName) ?? [] }
    },
    async beforeStop(input) {
      stops.push(input.continuations)
      return { continueWith: opts.stop?.(input.continuations) ?? null, notes: [] }
    },
  }
  return { port, log, stops, post }
}

function registryWith(executed: string[]): ToolRegistry {
  const registry = new ToolRegistry()
  for (const name of ['edit_doc', 'read_doc']) {
    registry.register({
      name,
      description: '测试工具。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      verb: '读取',
      category: 'context',
      facet: '测试',
      summary: '测试夹具',
      permissionEffect: name === 'edit_doc' ? 'write' : 'read',
      async fn() {
        executed.push(name)
        return { status: 'success', message: `${name} 完成` }
      },
    })
  }
  return registry
}

async function runLoop(opts: {
  turns: Parameters<typeof fakeAdapter>[0]
  hooks: HookPort | null
  permission?: (toolName: string, log: string[]) => PermissionVerdict
  log?: string[]
  followUps?: LoopDeps['followUps']
}) {
  const executed: string[] = []
  const notices: string[] = []
  const users: string[] = []
  const marked: string[] = []
  const settled: ToolOutcomeWire[] = []
  const seen: ChatRequest[] = []
  const events: AgentEvent[] = []
  const inner = fakeAdapter(opts.turns)
  const adapter: LlmAdapter = {
    ...inner,
    async *stream(req: ChatRequest) {
      seen.push(req)
      yield* inner.stream(req)
    },
  }
  const persist = noopPersistence()
  const loop = new AgentLoop({
    adapter,
    registry: registryWith(executed),
    systemPrompt: 'sys',
    persist: {
      ...persist,
      landUserStep: (runId, seq, step) => {
        if (step.notice) notices.push(step.text)
        else users.push(step.text)
        return persist.landUserStep(runId, seq, step)
      },
      markExecuting: (stepId) => marked.push(stepId),
      settleTool: (_stepId, _status, outcome) => {
        settled.push(outcome)
        return outcome
      },
    },
    makeToolContext: (runId) => ({
      ...baseCtx(runId),
      port: <T>(key: PortKey<T>) => (key === HookPort ? (opts.hooks as T | null) : null),
      requestPermission: async (c) => {
        opts.log?.push(`permission:${c.toolName}`)
        return opts.permission?.(c.toolName, opts.log ?? []) ?? { allowed: true }
      },
    }),
    ...(opts.followUps ? { followUps: opts.followUps } : {}),
  })
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: 'rn_hooks' as never,
    history: [{ role: 'user', content: '开始' }],
    signal: new AbortController().signal,
  })) {
    events.push(ev)
  }
  const finished = events.find((e) => e.type === 'run.finished') as Extract<
    AgentEvent,
    { type: 'run.finished' }
  >
  return { executed, notices, users, marked, settled, seen, events, finished }
}

test('PreToolUse 拒绝：调用不执行、不经权限裁决、不写入即将执行，原因作为工具结果交给模型', async () => {
  const hooks = fakeHooks({ deny: (name) => (name === 'edit_doc' ? '只读时段' : null) })
  const log = hooks.log
  const r = await runLoop({
    turns: [[call('edit_doc'), call('read_doc')], null],
    hooks: hooks.port,
    log,
  })
  expect(r.executed).toEqual(['read_doc'])
  // 被拒绝的调用没有经过权限裁决，也没有 PostToolUse。
  expect(log).toEqual(['pre:edit_doc', 'pre:read_doc', 'permission:read_doc', 'post:read_doc'])
  expect(r.marked).toHaveLength(1)
  expect(r.settled[0]).toEqual({
    status: 'failure',
    executed: false,
    message: '只读时段',
    errorKind: 'hook_denied',
  })
  // 第二次请求中该调用的工具结果带有拒绝原因。
  const toolMessages = r.seen[1]!.messages.filter((m) => m.role === 'tool')
  expect(JSON.stringify(toolMessages[0]!.content)).toContain('只读时段')
  expect(r.finished.stopReason).toBe('completed')
})

test('两种权限模式下都先执行 PreToolUse：裁决放行与拒绝时钩子都已执行，钩子放行的调用仍经裁决', async () => {
  for (const verdict of [
    { allowed: true, unrestrictedPaths: true } as const,
    { allowed: false, reason: '权限规则拒绝' } as const,
  ]) {
    const hooks = fakeHooks({})
    const r = await runLoop({
      turns: [[call('edit_doc')], null],
      hooks: hooks.port,
      log: hooks.log,
      permission: () => verdict,
    })
    expect(hooks.log.slice(0, 2)).toEqual(['pre:edit_doc', 'permission:edit_doc'])
    // 裁决拒绝时执行器未执行，没有 PostToolUse。
    expect(r.executed).toEqual(verdict.allowed ? ['edit_doc'] : [])
    expect(hooks.log.includes('post:edit_doc')).toBe(verdict.allowed)
  }
})

test('PostToolUse 的反馈与钩子出错在本批工具结果之后作为一条执行事实交给模型', async () => {
  const hooks = fakeHooks({
    preNotes: ['PreToolUse 钩子出错'],
    postNotes: (name) => [`${name} 的反馈`],
  })
  const r = await runLoop({
    turns: [[call('read_doc'), call('edit_doc')], null],
    hooks: hooks.port,
  })
  expect(r.executed).toEqual(['read_doc', 'edit_doc'])
  expect(hooks.post.map((p) => p.outcome)).toEqual([
    { status: 'success', message: 'read_doc 完成' },
    { status: 'success', message: 'edit_doc 完成' },
  ])
  const note = [
    'PreToolUse 钩子出错',
    'read_doc 的反馈',
    'PreToolUse 钩子出错',
    'edit_doc 的反馈',
  ].join('\n\n')
  expect(r.notices).toEqual([note])
  // 位于两条工具结果之后，不插在它们之间。
  const second = r.seen[1]!.messages
  expect(second.at(-1)).toMatchObject({ role: 'user', content: note })
  expect(second.slice(-3, -1).map((m) => m.role)).toEqual(['tool', 'tool'])
})

test('没有钩子端口时照常执行，不写入执行事实', async () => {
  const r = await runLoop({ turns: [[call('edit_doc')], null], hooks: null })
  expect(r.executed).toEqual(['edit_doc'])
  expect(r.notices).toEqual([])
  expect(r.finished.stopReason).toBe('completed')
})

test('Stop 要求继续：原因交给模型并开始新的一轮；放行后正常结束', async () => {
  const hooks = fakeHooks({ stop: (n) => (n === 0 ? '测试未通过，继续修复' : null) })
  const r = await runLoop({ turns: [null, null], hooks: hooks.port })
  expect(hooks.stops).toEqual([0, 1])
  expect(r.seen).toHaveLength(2)
  expect(r.notices).toEqual(['测试未通过，继续修复'])
  expect(r.seen[1]!.messages.at(-1)).toMatchObject({
    role: 'user',
    content: '测试未通过，继续修复',
  })
  expect(r.finished.stopReason).toBe('completed')
  expect(r.finished.stopDetail).toBeUndefined()
})

test('Stop 始终要求继续时，本轮最多继续 STOP_HOOK_CONTINUE_LIMIT 次后结束并写明原因', async () => {
  const hooks = fakeHooks({ stop: () => '还没有完成' })
  const turns = Array.from({ length: STOP_HOOK_CONTINUE_LIMIT + 5 }, () => null)
  const r = await runLoop({ turns, hooks: hooks.port })
  expect(r.seen).toHaveLength(STOP_HOOK_CONTINUE_LIMIT + 1)
  // 达到上限的那一次钩子同样执行，计数原样交给钩子。
  expect(hooks.stops).toEqual(Array.from({ length: STOP_HOOK_CONTINUE_LIMIT + 1 }, (_, i) => i))
  expect(r.notices).toHaveLength(STOP_HOOK_CONTINUE_LIMIT)
  expect(r.finished.stopReason).toBe('completed')
  expect(r.finished.status).toBe('done')
  expect(r.finished.stopDetail).toContain(`已达 ${STOP_HOOK_CONTINUE_LIMIT} 次`)
})

test('出错停止不经过 Stop 钩子', async () => {
  const hooks = fakeHooks({ stop: () => '继续' })
  const inner = fakeAdapter([])
  const failing: LlmAdapter = {
    ...inner,
    // biome-ignore lint/correctness/useYield: 模拟发送即失败的接口。
    async *stream() {
      throw new Error('连接失败')
    },
  }
  const loop = new AgentLoop({
    adapter: failing,
    registry: new ToolRegistry(),
    systemPrompt: 'sys',
    persist: noopPersistence(),
    makeToolContext: (runId) => ({
      ...baseCtx(runId),
      port: <T>(key: PortKey<T>) => (key === HookPort ? (hooks.port as T) : null),
    }),
  })
  let stopReason: string | undefined
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: 'rn_hooks_fail' as never,
    history: [{ role: 'user', content: '开始' }],
    signal: new AbortController().signal,
  })) {
    if (ev.type === 'run.finished') stopReason = ev.stopReason
  }
  expect(stopReason).toBe('provider_error')
  expect(hooks.stops).toEqual([])
})

test('被 UserPromptSubmit 拒绝的跟进消息不写入、不注入，拒绝的事实交给模型', async () => {
  let taken = false
  const r = await runLoop({
    turns: [null],
    hooks: null,
    followUps: async () => {
      if (taken) return []
      taken = true
      return [
        { id: 'q_1', rejected: '一条消息被钩子拒绝' },
        { id: 'q_2', text: '补充要求', content: '补充要求' },
      ]
    },
  })
  expect(r.users).toEqual(['补充要求'])
  expect(r.notices).toEqual(['一条消息被钩子拒绝'])
  const injected = r.events.filter((e) => e.type === 'message.injected')
  expect(injected.map((e) => (e as { followUpId: string }).followUpId)).toEqual(['q_2'])
  expect(r.seen[0]!.messages.map((m) => m.content)).toEqual([
    '开始',
    '一条消息被钩子拒绝',
    '补充要求',
  ])
})
