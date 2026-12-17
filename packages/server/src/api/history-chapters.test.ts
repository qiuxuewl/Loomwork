/**
 * 章节的生产与早期投影：模型在一轮中调用 `mark_chapter`，刷新后读取最近一页历史（`GET /api/conversations/:id/history`），
 * 早于该页的章节随 `earlierTurns` 返回，会话索引因此不需要加载全部历史即可列出它。
 *
 * 覆盖范围：`runtime` 的会话装配与工具执行写入的 step（真实的 `Session`，模型由本进程内的端点按脚本回复），
 * `store/repos/messages.ts` 的 `listTurnsBefore`，以及 `api/conversations.ts` 的历史页路由。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationHistoryPageResponse, ConversationId } from '@qywork/core'
import { type QyConfig, Session } from '@qywork/runtime'
import { ContentStore, Store } from '@qywork/store'
import { type ApiDeps, handleApi } from './index.ts'

/** 每次请求的回复：调用一个工具，或 `call` 为 null 时输出一段文字并结束。按请求顺序取用。 */
const SCRIPT: ([string, Record<string, unknown>] | string)[] = [
  ['mark_chapter', { title: '代码调查', summary: '阅读入口与调用链' }],
  '调查完成',
  '已修复',
]

function reply(step: number): string {
  const entry = SCRIPT[step] ?? '完成'
  const delta =
    typeof entry === 'string'
      ? { content: entry }
      : {
          tool_calls: [
            {
              index: 0,
              id: `call_${step}`,
              type: 'function',
              function: { name: entry[0], arguments: JSON.stringify(entry[1]) },
            },
          ],
        }
  const events = [
    { choices: [{ index: 0, delta }] },
    {
      choices: [
        { index: 0, delta: {}, finish_reason: typeof entry === 'string' ? 'stop' : 'tool_calls' },
      ],
    },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } },
  ]
  return `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`
}

let server: ReturnType<typeof Bun.serve>
let step = 0
let root: string

beforeAll(async () => {
  root = await mkdtemp(join(process.env.QYWORK_TEST_TEMP ?? tmpdir(), 'history-chapters-'))
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      await req.text()
      const body = reply(step)
      step++
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
})

afterAll(() => server.stop(true))

test('模型标记的章节在刷新后读取的最近一页中随 earlierTurns 返回，位于所属输入之后', async () => {
  const store = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  const config: QyConfig = {
    active: { provider: 'chat', model: 'deepseek-chat' },
    providers: {
      chat: {
        kind: 'openai_chat_completions',
        apiKey: 'test-key',
        baseUrl: `http://127.0.0.1:${server.port}`,
        models: { 'deepseek-chat': {} },
      },
    },
    officePython: join(root, 'no-python.exe'),
  }
  const workspace = await mkdtemp(join(root, 'ws-'))
  const session = new Session({
    content,
    store,
    config,
    workspaceRoot: workspace,
    signal: new AbortController().signal,
  })
  try {
    let conversationId: ConversationId | null = null
    const errors: unknown[] = []
    for await (const ev of session.ask('排查登录失败')) {
      if (ev.type === 'run.started') conversationId = ev.conversationId
      if (ev.type === 'run.error') errors.push(ev)
    }
    for await (const ev of session.ask('修复它', conversationId ?? undefined)) {
      if (ev.type === 'run.error') errors.push(ev)
    }
    expect(errors).toEqual([])
    expect(step).toBe(SCRIPT.length)

    // 历史页路由只读取账本、正文库、当前轮次、事件序号与等待确认的调用。
    const deps = {
      store,
      content,
      loadToolImages: () => {},
      pendingPermission: () => null,
      runs: { isBusy: () => false, currentRunId: () => null },
      bus: { publish: () => {}, currentSeq: 0 },
    } as unknown as ApiDeps
    const history = async (query: string) => {
      const url = `http://127.0.0.1/api/conversations/${conversationId}/history?${query}`
      const res = await handleApi(new URL(url), new Request(url), deps)
      expect(res?.status).toBe(200)
      return (await res!.json()) as ConversationHistoryPageResponse
    }
    const page = await history('limit=1')
    expect(page.messages.map((m) => m.content)).toEqual(['修复它'])

    const [first, chapter] = page.earlierTurns
    expect(page.earlierTurns).toHaveLength(2)
    expect(first).toMatchObject({ kind: 'user', text: '排查登录失败', reply: '调查完成' })
    expect(chapter).toMatchObject({
      kind: 'chapter',
      title: '代码调查',
      summary: '阅读入口与调用链',
    })

    // 章节条目的 id 是该次工具调用的 step，界面据此对应会话流中的分隔线。
    const older = await history(`before=${page.nextCursor}`)
    const marked = older.steps.find((s) => s.toolName === 'mark_chapter')
    expect<string | undefined>(marked?.id).toBe(chapter!.id)
    expect(marked?.status).toBe('success')
  } finally {
    await session.dispose()
    store.close()
    content.close()
  }
}, 60_000)
