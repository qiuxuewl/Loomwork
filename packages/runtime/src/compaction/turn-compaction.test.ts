/**
 * 按执行轮数压缩从接口的配置到一轮开始时的解析。
 *
 * 覆盖范围：`config.ts` 的 `turnCompactionEveryFor` 与 `diagnoseConfig`，以及 `session/turn/prepare.ts` 在轮次开始时
 * 解析轮数（配置不合法时轮次在启动前终止）。主请求经真实 `Session`、真实 `Store` 与本地 HTTP 端点执行。
 * 触发判定由 `agent/src/loop/compact.test.ts` 覆盖，端口的放行条件由 `runtime/src/compaction.test.ts` 覆盖；
 * 本文件另以按请求中的回复数设上限的本地端点，覆盖压缩尝试之后经真实会话再次触发的情形。
 */

import { expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProviderError } from '@qywork/ai'
import type { AgentEvent, ConversationId } from '@qywork/core'
import { ContentStore, listRuns, listSteps, recordCompactionStep, Store } from '@qywork/store'
import { diagnoseConfig, type QyConfig, turnCompactionEveryFor } from '../config.ts'
import { Session } from '../session.ts'

const blobs = new ContentStore(':memory:')

/** 两个接口：`relay` 是默认接口，`extra` 写入它的配置；`other` 没有设置轮数。 */
function config(baseUrl: string, extra: Record<string, unknown>): QyConfig {
  return {
    active: { provider: 'relay', model: 'claude-opus-5-5' },
    providers: {
      relay: {
        kind: 'openai_chat_completions',
        apiKey: 'test-key',
        baseUrl,
        models: { 'claude-opus-5-5': {} },
        ...extra,
      },
      other: {
        kind: 'openai_chat_completions',
        apiKey: 'test-key',
        baseUrl,
        models: { 'claude-opus-5-5': {} },
      },
    },
  } as QyConfig
}

/**
 * 本地端点与真实会话。`replyLimit` 设定时，请求中的 assistant 消息数达到该值的请求以 400 拒绝，
 * 与按请求中的回复数限制会话轮数的接口相同；`replies` 依次记录每个请求中的 assistant 消息数。
 */
async function harness(extra: Record<string, unknown>, replyLimit?: number) {
  const replies: number[] = []
  const provider = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as { messages?: { role: string }[] }
      const n = (body.messages ?? []).filter((m) => m.role === 'assistant').length
      replies.push(n)
      if (replyLimit !== undefined && n >= replyLimit) {
        return Response.json(
          {
            error: {
              message: `This conversation has reached ${replyLimit} model turns.`,
              type: 'invalid_request_error',
            },
          },
          { status: 400 },
        )
      }
      return new Response(
        `${[
          { choices: [{ delta: { content: '完成' }, finish_reason: null }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } },
        ]
          .map((e) => `data: ${JSON.stringify(e)}\n\n`)
          .join('')}data: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  const store = new Store({ path: ':memory:' })
  const workspaceRoot = await mkdtemp(join(process.env.QYWORK_TEST_TEMP ?? tmpdir(), 'turn-comp-'))
  const cfg = config(`http://127.0.0.1:${provider.port}/v1`, extra)
  const session = new Session({
    content: blobs,
    store,
    config: cfg,
    workspaceRoot,
    signal: new AbortController().signal,
  })
  const ask = async (prompt: string, existing?: ConversationId) => {
    const events: AgentEvent[] = []
    for await (const ev of session.ask(prompt, existing)) events.push(ev)
    return events
  }
  const close = async () => {
    await session.dispose()
    store.close()
    await provider.stop(true)
  }
  return { store, cfg, ask, close, replies }
}

/** 原始失败形状：轮数是全局设置，只有一个接口需要提前压缩时，其余接口的会话也一并按轮数压缩。 */
test('只有设置了轮数的接口按轮数压缩；没有设置的接口与不存在的接口不压缩', () => {
  expect(turnCompactionEveryFor(config('http://127.0.0.1:1/v1', {}), 'relay')).toBeNull()
  const cfg = config('http://127.0.0.1:1/v1', { turnCompactionEvery: 60 })
  expect(turnCompactionEveryFor(cfg, 'relay')).toBe(60)
  expect(turnCompactionEveryFor(cfg, 'other')).toBeNull()
  expect(turnCompactionEveryFor(cfg, 'missing')).toBeNull()
})

test('配置体检：轮数须为 20 至 500 之间 10 的倍数，问题写明是哪个接口', () => {
  expect(diagnoseConfig(config('http://127.0.0.1:1/v1', { turnCompactionEvery: 100 }))).toEqual([])
  for (const bad of [15, 510, 25, '100']) {
    const problems = diagnoseConfig(config('http://127.0.0.1:1/v1', { turnCompactionEvery: bad }))
    expect(problems.some((p) => p.startsWith('接口 relay 的 turnCompactionEvery 必须是'))).toBe(
      true,
    )
  }
})

test('配置文件中的轮数不合法时，轮次在启动前以配置错误终止，错误码为 invalid_request', async () => {
  for (const extra of [{ turnCompactionEvery: 15 }, { turnCompactionEvery: '100' }]) {
    const h = await harness(extra)
    try {
      let failure: unknown = null
      try {
        await h.ask('第一轮')
      } catch (err) {
        failure = err
      }
      expect(failure).toBeInstanceOf(ProviderError)
      expect((failure as ProviderError).code).toBe('invalid_request')
      expect((failure as ProviderError).message).toContain('按执行轮数压缩的轮数不合法')
      const runs = h.store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM runs').get()
      expect(runs?.n).toBe(0)
    } finally {
      await h.close()
    }
  }
})

test('设置轮数后请求中的回复数未满的一轮照常完成，不写压缩记录', async () => {
  const h = await harness({ turnCompactionEvery: 20 })
  try {
    const events = await h.ask('第一轮')
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished?.type === 'run.finished' && finished.stopReason).toBe('completed')
    const started = events.find((e) => e.type === 'run.started')
    const conversationId = started?.type === 'run.started' ? started.conversationId : ''
    const steps = listRuns(h.store, conversationId as never).flatMap((r) =>
      listSteps(h.store, r.id),
    )
    expect(steps.some((s) => s.kind === 'compaction')).toBe(false)
  } finally {
    await h.close()
  }
})

/**
 * 原始失败形状：计数取上一次压缩尝试之后完成的请求数，一次没有减少请求中回复的压缩尝试使计数归零，
 * 此后请求中的回复数达到接口的上限，接口以 400 拒绝，所设的轮数没有生效。
 */
test('压缩尝试没有减少回复时，请求中的回复数达到轮数仍在发送前压缩，接口不因轮数上限拒绝', async () => {
  const h = await harness({ turnCompactionEvery: 20 }, 20)
  try {
    const first = await h.ask('第 1 轮')
    const started = first.find((e) => e.type === 'run.started')
    const conversationId = (
      started?.type === 'run.started' ? started.conversationId : ''
    ) as ConversationId
    for (let i = 2; i <= 20; i++) await h.ask(`第 ${i} 轮`, conversationId)
    expect(h.replies).toEqual(Array.from({ length: 20 }, (_, i) => i))

    // 一次未减少回复的压缩尝试。
    const runs = listRuns(h.store, conversationId)
    const last = runs[runs.length - 1]!
    const seq = Math.max(...listSteps(h.store, last.id).map((s) => s.seq)) + 1
    await Bun.sleep(5)
    recordCompactionStep(h.store, last.id, seq, {
      kind: 'compaction',
      phase: 'skipped',
      manifestRevision: 0,
      compactedMessages: 0,
      reasonCode: 'nothing_to_fold',
    })
    await Bun.sleep(5)

    const events = await h.ask('第 21 轮', conversationId)
    const finished = events.find((e) => e.type === 'run.finished')
    expect(finished?.type === 'run.finished' && finished.stopReason).toBe('completed')
    const compactions = listRuns(h.store, conversationId)
      .flatMap((r) => listSteps(h.store, r.id))
      .filter((s) => s.kind === 'compaction' && s.payload?.kind === 'compaction')
      .map((s) =>
        s.payload?.kind === 'compaction' ? [s.payload.trigger ?? null, s.payload.phase] : [],
      )
    expect(compactions).toEqual([
      [null, 'skipped'],
      ['turns', 'done'],
    ])
    expect(Math.max(...h.replies)).toBeLessThan(20)
  } finally {
    await h.close()
  }
}, 60_000)
