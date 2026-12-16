/**
 * 覆盖 `loop/attempt.ts` 的 `rejectedForEffort` / `removeEffort` 与 `loop/index.ts` 中请求装配对
 * `RunState.effortRejected` 的读取：所选的推理等级被接口以参数错误拒绝时，去掉该字段重发一次。
 *
 * 原始失败形状：档位默认提供全集，接口不接受其中某一档时返回 400，本轮以模型服务出错结束，
 * 用户须先执行检测或改选档位才能继续对话。
 */

import { expect, test } from 'bun:test'
import type { ChatRequest, LlmAdapter, ProviderEvent } from '@qywork/ai'
import { classifyProviderError } from '@qywork/ai'
import type { AgentEvent, EffortLevel } from '@qywork/core'
import { AgentLoop } from '../index.ts'
import { ToolRegistry } from '../registry.ts'
import { baseCtx, call, fakeAdapter, noopPersistence } from './fixtures.test-helper.ts'

function rejection(): unknown {
  const err = new Error('unsupported value for reasoning_effort') as Error & { status: number }
  err.status = 400
  return classifyProviderError('anthropic_messages', err)
}

/** 一个不带参数、返回一行正文的工具，使一轮中有两次请求。 */
function registry(): ToolRegistry {
  const tools = new ToolRegistry()
  tools.register({
    name: 'fetch_text',
    description: '返回一段正文。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    verb: '读取',
    category: 'context',
    facet: '测试',
    summary: '测试夹具',
    permissionEffect: 'internal_control',
    async fn() {
      return { status: 'success', message: '正文' }
    },
  })
  return tools
}

async function runLoop(rejects: (req: ChatRequest) => boolean, effort?: EffortLevel) {
  const seen: (EffortLevel | undefined)[] = []
  const decisions: string[] = []
  const events: AgentEvent[] = []
  const inner = fakeAdapter([[call('fetch_text')], null])
  const adapter: LlmAdapter = {
    ...inner,
    async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      seen.push(req.effort)
      if (rejects(req)) throw rejection()
      yield* inner.stream(req)
    },
  }
  const persist = noopPersistence()
  const loop = new AgentLoop({
    adapter,
    registry: registry(),
    systemPrompt: 'sys',
    persist: {
      ...persist,
      recordRequestDiagnostic: (_id, diagnostic) => {
        const decision = (diagnostic as { retry?: { decision?: string } }).retry?.decision
        if (decision) decisions.push(decision)
      },
    },
    makeToolContext: (runId) => baseCtx(runId),
  })
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: 'rn_effort' as never,
    history: [{ role: 'user', content: '开始' }],
    signal: new AbortController().signal,
    ...(effort ? { effort } : {}),
  })) {
    events.push(ev)
  }
  const finished = events.find((e) => e.type === 'run.finished') as
    | Extract<AgentEvent, { type: 'run.finished' }>
    | undefined
  return { seen, decisions, status: finished?.status }
}

test('带推理等级的请求被接口以参数错误拒绝：去掉推理等级重发一次，本轮此后不再发送，照常完成', async () => {
  const { seen, decisions, status } = await runLoop((req) => req.effort !== undefined, 'max')
  // 第一次带档位被拒，重发与之后的请求都不带档位。
  expect(seen).toEqual(['max', undefined, undefined])
  expect(decisions).toEqual(['effort_removed'])
  expect(status).toBe('done')
})

test('去掉推理等级后仍被拒绝：原因不在档位，按不可重发的错误结束，不反复重发', async () => {
  const { seen, decisions, status } = await runLoop(() => true, 'max')
  expect(seen).toEqual(['max', undefined])
  expect(decisions).toEqual(['effort_removed', 'not_retryable'])
  expect(status).toBe('failed')
})

test('没有选择推理等级的请求被参数错误拒绝时不重发', async () => {
  const { seen, decisions, status } = await runLoop(() => true)
  expect(seen).toEqual([undefined])
  expect(decisions).toEqual(['not_retryable'])
  expect(status).toBe('failed')
})

/**
 * 原始失败形状：请求含图片、接口只拒绝推理等级。先按接口拒绝图片处理（原样重发、移除图片），去掉推理等级后重发成功，
 * 「接口拒绝图片」随之写入会话，此后该会话不再向该模型发送图片。
 */
test('请求含图片、接口只拒绝推理等级：先去掉推理等级，图片照常发送，不记为接口拒绝图片', async () => {
  const sent: { effort: EffortLevel | undefined; image: boolean }[] = []
  const decisions: string[] = []
  const landed: unknown[] = []
  const inner = fakeAdapter([null])
  const adapter: LlmAdapter = {
    ...inner,
    async *stream(req: ChatRequest): AsyncGenerator<ProviderEvent, void, unknown> {
      const image = req.messages.some(
        (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'image'),
      )
      sent.push({ effort: req.effort, image })
      if (req.effort !== undefined) throw rejection()
      yield* inner.stream(req)
    },
  }
  const persist = noopPersistence()
  const loop = new AgentLoop({
    adapter,
    registry: registry(),
    systemPrompt: 'sys',
    persist: {
      ...persist,
      landUserStep: (runId, seq, step) => {
        landed.push(step)
        return persist.landUserStep(runId, seq, step)
      },
      recordRequestDiagnostic: (_id, diagnostic) => {
        const decision = (diagnostic as { retry?: { decision?: string } }).retry?.decision
        if (decision) decisions.push(decision)
      },
    },
    makeToolContext: (runId) => baseCtx(runId),
  })
  let status: string | undefined
  for await (const ev of loop.run({
    compactPercent: 80,
    runId: 'rn_effort_image' as never,
    history: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image', mimeType: 'image/png', source: { kind: 'base64', data: 'AAAA' } },
        ],
      },
    ],
    signal: new AbortController().signal,
    effort: 'max',
  })) {
    if (ev.type === 'run.finished') status = ev.status
  }
  expect(decisions).toEqual(['effort_removed'])
  expect(sent).toEqual([
    { effort: 'max', image: true },
    { effort: undefined, image: true },
  ])
  expect(landed.filter((step) => JSON.stringify(step).includes('imagesRejected'))).toEqual([])
  expect(status).toBe('done')
})

test('接口接受所选的推理等级时每次请求都携带它', async () => {
  const { seen, decisions, status } = await runLoop(() => false, 'high')
  expect(seen).toEqual(['high', 'high'])
  expect(decisions).toEqual([])
  expect(status).toBe('done')
})
