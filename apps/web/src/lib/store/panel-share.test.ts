/**
 * 覆盖 `panel-share.ts` 与 `ui.ts` 的 `syncSharedTabs`、`moveSharedTabs`：共享页签按电脑上的清单显示（其他客户端打开的页出现、
 * 关闭的页移除、当前页被移除时改为相邻页），本端打开与关闭立即显示并通知服务端，通知失败时显示回执；
 * 文件或目录重命名与删除之后页签随之改变。
 *
 * 原始失败形状：页签记在各客户端，电脑上打开的画布不在手机的页签中，手机上关闭的页在电脑上仍然打开。
 */

import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { SharedPanelTab } from '@qywork/core'

const g = globalThis as Record<string, unknown>
g.location ??= {
  hash: '',
  href: 'http://127.0.0.1:5180/',
  search: '',
  pathname: '/',
  origin: 'http://127.0.0.1:5180',
}
g.sessionStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }
g.matchMedia ??= () => ({ matches: false })
g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }

const { panelTabs, setSidePanel, setWorkspace, sidePanel, syncSharedTabs } = await import('./ui.ts')
const { closePanelTab, followMovedPath, openCanvasTab } = await import('./panel-share.ts')
const { client } = await import('./client.ts')
const { setState, state } = await import('./state.ts')

const WS = { id: 'ws_share', root: 'C:/w', name: 'W' }
const tab = (path: string): SharedPanelTab => ({
  id: `canvas-${path}`,
  workspaceId: WS.id,
  kind: 'canvas',
  path,
  title: path,
})

let calls: string[] = []
let fail = false
const originalApi = client.api

beforeEach(() => {
  calls = []
  fail = false
  ;(client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }).api =
    async (path, init) => {
      calls.push(`${init?.method ?? 'GET'} ${decodeURIComponent(path)}`)
      if (fail) throw new Error('连接已断开')
      return {}
    }
  setWorkspace(WS)
})

afterEach(() => {
  ;(client as unknown as { api: typeof originalApi }).api = originalApi
  syncSharedTabs([])
  setSidePanel(null)
  setWorkspace(null)
  setState('notice', null)
})

test('按电脑上的清单显示：其他客户端打开的页出现，关闭的页移除，当前页被移除时改为相邻页', () => {
  syncSharedTabs([tab('a.canvas.json'), tab('b.canvas.json')])
  expect(panelTabs().map((t) => t.id)).toEqual(['canvas-a.canvas.json', 'canvas-b.canvas.json'])
  setSidePanel({ tab: 'canvas-a.canvas.json' })
  syncSharedTabs([tab('b.canvas.json')])
  expect(panelTabs().map((t) => t.id)).toEqual(['canvas-b.canvas.json'])
  expect(sidePanel()).toEqual({ tab: 'canvas-b.canvas.json' })
  // 清单中已没有该工作区时同样移除。
  syncSharedTabs([])
  expect(panelTabs()).toEqual([])
})

test('本端打开立即显示并通知服务端，电脑随后推送的同一页不重复；关闭同样通知服务端', () => {
  openCanvasTab('作品/甲.canvas.json', '甲')
  expect(panelTabs().map((t) => t.id)).toEqual(['canvas-作品/甲.canvas.json'])
  expect(sidePanel()).toEqual({ tab: 'canvas-作品/甲.canvas.json' })
  expect(calls).toEqual(['POST /api/panel/tabs'])
  syncSharedTabs([tab('作品/甲.canvas.json')])
  expect(panelTabs()).toHaveLength(1)

  closePanelTab('canvas-作品/甲.canvas.json')
  expect(panelTabs()).toEqual([])
  expect(calls[1]).toBe('DELETE /api/panel/tabs?id=canvas-作品/甲.canvas.json')
})

test('通知服务端失败时显示回执', async () => {
  fail = true
  openCanvasTab('b.canvas.json', 'b')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(state.notice?.message).toContain('页签未能同步到电脑')
})

/** 原始失败形状：断线时打开页签得到「未能同步到电脑」，重新连接后同步成功，回执仍留在会话流末尾。 */
test('之后的通知成功时清除同步失败的回执，其他回执保留', async () => {
  fail = true
  openCanvasTab('c.canvas.json', 'c')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(state.notice?.reason).toBe('panel_sync_failed')
  fail = false
  closePanelTab('canvas-c.canvas.json')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(state.notice).toBeNull()

  setState('notice', { message: '本轮已结束', reason: 'conflict' })
  openCanvasTab('d.canvas.json', 'd')
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(state.notice?.message).toBe('本轮已结束')
})

/** 原始失败形状：重命名或删除上级目录之后，画布与文件预览页签仍指向已不存在的路径。 */
test('重命名上级目录：页签原位改为新路径，显示中的页随之切换；删除：关闭，电脑上的清单经一次请求改变', () => {
  syncSharedTabs([tab('稿/a.canvas.json'), tab('b.canvas.json')])
  setSidePanel({ tab: 'canvas-稿/a.canvas.json' })
  followMovedPath('稿', '初稿', '')
  expect(panelTabs().map((t) => [t.id, t.title])).toEqual([
    ['canvas-初稿/a.canvas.json', '稿/a.canvas.json'],
    ['canvas-b.canvas.json', 'b.canvas.json'],
  ])
  expect(sidePanel()).toEqual({ tab: 'canvas-初稿/a.canvas.json' })
  expect(calls).toEqual(['POST /api/panel/move'])
  // 电脑随后推送的清单与本端一致，不再改变。
  syncSharedTabs([tab('初稿/a.canvas.json'), tab('b.canvas.json')])
  expect(sidePanel()).toEqual({ tab: 'canvas-初稿/a.canvas.json' })

  followMovedPath('初稿', null, '')
  expect(panelTabs().map((t) => t.id)).toEqual(['canvas-b.canvas.json'])
  expect(sidePanel()).toEqual({ tab: 'canvas-b.canvas.json' })
})
