/**
 * 覆盖 `events/global.ts` 的 `conversation.deleted` 与它调用的 `actions.ts` 的 `dropConversation`。
 *
 * 原始失败形状：协议中没有删除事件，一端删除会话后另一端的列表仍显示它，打开它的每个请求都返回 404。
 *
 * 先补全浏览器全局对象再动态 import，理由见 `lib/store.test.ts` 文件头：`store/client.ts` 顶层实例化客户端时读取它们。
 */

import 'fake-indexeddb/auto'
import { expect, test } from 'bun:test'
import { until } from '@qywork/core/until.test-helper'

const g = globalThis as Record<string, unknown>
g.location = {
  hash: '',
  href: 'http://127.0.0.1:5180/',
  search: '',
  pathname: '/',
  origin: 'http://127.0.0.1:5180',
}
const memory = () => {
  const items = new Map<string, string>()
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => {
      items.set(k, v)
    },
    removeItem: (k: string) => {
      items.delete(k)
    },
  }
}
g.sessionStorage = memory()
g.localStorage = memory()
g.matchMedia = () => ({ matches: false })

const { applyEvent, client, setState, setWorkspace, state } = await import('../index.ts')

const WS = { id: 'ws_deleted', root: 'C:/deleted', name: 'D' }
const conv = (id: string) => ({
  id,
  workspaceId: WS.id,
  title: '',
  provider: 'p',
  model: 'm',
  cacheGeneration: 0,
  source: null,
  sourceRef: null,
  createdAt: 1,
  updatedAt: 1,
})

const ids = () => state.conversations.map((c): string => c.id)

test('另一端删除会话：从列表中移除；被删除的是当前会话时另选一条', async () => {
  let remaining = [conv('cv_a'), conv('cv_c')]
  const before = client.api
  ;(client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p) => {
    if (p.startsWith('/api/conversations?') || p === '/api/conversations') {
      return { conversations: remaining }
    }
    if (p.includes('/queue')) return { queue: [] }
    if (p.includes('/commands')) return { commands: [] }
    return {
      messages: [],
      runs: [],
      steps: [],
      todos: [],
      workflowStarts: [],
      goalChecks: [],
      earlierTurns: [],
      nextCursor: null,
    }
  }
  try {
    setWorkspace(WS)
    setState({
      conversations: [conv('cv_a'), conv('cv_b'), conv('cv_c')] as never,
      activeConversation: 'cv_a',
    })

    applyEvent({
      seq: 1,
      at: 0,
      event: { type: 'conversation.deleted', conversationId: 'cv_b' as never },
    })
    expect(ids()).toEqual(['cv_a', 'cv_c'])
    expect(state.activeConversation).toBe('cv_a')

    remaining = [conv('cv_c')]
    applyEvent({
      seq: 2,
      at: 0,
      event: { type: 'conversation.deleted', conversationId: 'cv_a' as never },
    })
    await until(() => state.activeConversation === 'cv_c', '另选一条会话')
    expect(ids()).toEqual(['cv_c'])
  } finally {
    ;(client as unknown as { api: typeof client.api }).api = before
    setState({ activeConversation: null })
  }
})
