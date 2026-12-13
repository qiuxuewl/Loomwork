/**
 * 覆盖 `api/search.ts`：经派发器（`api/index.ts`）到达的 `GET /api/search`，响应形状、按项目筛选、`limit`、
 * 补建状态与参数错误。索引与排序的行为由 `@qywork/store` 的 `search/search.test.ts` 覆盖。
 */

import { afterEach, expect, test } from 'bun:test'
import type { ConversationSearchResponse } from '@qywork/core'
import {
  appendMessage,
  ContentStore,
  createConversation,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { type ApiDeps, handleApi } from './index.ts'

let store: Store

afterEach(() => store.close())

function fresh() {
  store = new Store({ path: ':memory:' })
  const a = upsertWorkspace(store, '/tmp/search-a', '甲项目')
  const b = upsertWorkspace(store, '/tmp/search-b', '乙项目')
  for (const [ws, n] of [
    [a, 3],
    [b, 2],
  ] as const) {
    for (let i = 0; i < n; i++) {
      const cv = createConversation(store, {
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        title: `${ws.name}的会话 ${i}`,
      })
      appendMessage(store, { conversationId: cv.id, role: 'user', content: `排查端口占用 ${i}` })
    }
  }
  return { a, b }
}

async function get(path: string, init?: RequestInit) {
  const url = new URL(`http://127.0.0.1${path}`)
  const res = await handleApi(url, new Request(url.href, init), { store } as unknown as ApiDeps)
  if (!res) throw new Error(`未处理：${path}`)
  return res
}

test('默认查询全部项目，返回会话、所属项目、命中位置、片段与高亮，以及补建状态', async () => {
  const { a, b } = fresh()
  const res = await get(`/api/search?q=${encodeURIComponent('端口占用')}&ws=${a.id}`)
  expect(res.status).toBe(200)
  const body = (await res.json()) as ConversationSearchResponse
  expect(body.hits).toHaveLength(5)
  expect(new Set(body.hits.map((h) => h.workspace.id))).toEqual(new Set([a.id, b.id]))
  const hit = body.hits[0]!
  expect(hit.kind).toBe('message')
  expect(hit.messageId).toMatch(/^ms_/)
  expect(hit.stepId).toBeNull()
  expect(hit.highlights.map(([s, e]) => hit.snippet.slice(s, e))).toEqual(['端口占用'])
  // 测试库没有执行分批迁移：补建未完成。
  expect(body.index.complete).toBe(false)
  while (store.migrateInBackground(new ContentStore(':memory:'))) {}
  const after = (await (await get('/api/search?q=abc')).json()) as ConversationSearchResponse
  expect(after.index).toEqual({ complete: true, progress: 1 })
})

test('workspace 参数只取该项目；不存在的项目返回 404；limit 截断；单字查询没有结果', async () => {
  const { b } = fresh()
  const only = (await (
    await get(`/api/search?q=${encodeURIComponent('端口')}&workspace=${b.id}`)
  ).json()) as ConversationSearchResponse
  expect(only.hits.map((h) => h.workspace.name)).toEqual(['乙项目', '乙项目'])
  expect((await get('/api/search?q=abc&workspace=ws_missing')).status).toBe(404)
  const limited = (await (
    await get(`/api/search?q=${encodeURIComponent('会话')}&limit=2`)
  ).json()) as ConversationSearchResponse
  expect(limited.hits).toHaveLength(2)
  const single = (await (
    await get(`/api/search?q=${encodeURIComponent('端')}`)
  ).json()) as ConversationSearchResponse
  expect(single.hits).toEqual([])
})

test('limit 不是数字时返回 400；只接受 GET', async () => {
  fresh()
  expect((await get('/api/search?q=abc&limit=x')).status).toBe(400)
  expect((await get('/api/search?q=abc', { method: 'POST' })).status).toBe(405)
})
