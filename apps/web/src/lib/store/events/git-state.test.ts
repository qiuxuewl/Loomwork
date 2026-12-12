/**
 * 覆盖 `events/session.ts` 的 `git.state`：同一项目的分支变化时，文件视图依据的失效序号推进。
 *
 * 原始失败形状：在输入区的分支菜单中切换分支后，服务端只广播分支名，文件树与已打开的文件仍显示原分支的内容，
 * 打开新分支中已不存在的文件报错。
 */

import { afterEach, expect, test } from 'bun:test'

const g = globalThis as Record<string, unknown>
g.location ??= {
  hash: '',
  href: 'http://127.0.0.1:5180/',
  search: '',
  pathname: '/',
  origin: 'http://127.0.0.1:5180',
}
g.sessionStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }
g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }
g.matchMedia ??= () => ({ matches: false })

const { applyEvent, setState, setWorkspace, state } = await import('../index.ts')

const WS = { id: 'ws_git', root: 'C:/git', name: 'G' }
let seq = 0

function gitState(workspaceId: string, branch: string): void {
  seq += 1
  applyEvent({ seq, event: { type: 'git.state', workspaceId, branch } } as never)
}

afterEach(() => {
  setWorkspace(null)
  setState({ git: null, fileVersion: 0, fileTouched: null })
})

test('同一项目的分支变化：文件视图的失效序号推进，路径未知', () => {
  setWorkspace(WS)
  setState({ git: null, fileVersion: 0, fileTouched: ['a.md'] })
  // 握手与切换项目时取得的分支名不表示文件变化。
  gitState(WS.id, 'main')
  expect(state.git?.branch).toBe('main')
  expect(state.fileVersion).toBe(0)

  gitState(WS.id, 'feature')
  expect(state.git?.branch).toBe('feature')
  expect(state.fileVersion).toBe(1)
  expect(state.fileTouched).toBeNull()

  // 同一分支重复广播不推进。
  gitState(WS.id, 'feature')
  expect(state.fileVersion).toBe(1)
})

test('其他项目的分支广播被丢弃，不推进失效序号', () => {
  setWorkspace(WS)
  gitState(WS.id, 'main')
  gitState('ws_other', 'dev')
  expect(state.git?.branch).toBe('main')
  expect(state.fileVersion).toBe(0)
})
