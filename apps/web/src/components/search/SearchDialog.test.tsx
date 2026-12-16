/**
 * 会话搜索的界面。覆盖范围：`search/SearchDialog.tsx`、`search/SearchEntry.tsx`、`lib/store/search.ts`，
 * 以及打开结果后的定位（`transcript/conversation-scroll.ts` 的 `reveal` 与 `Prose.tsx` 的 `data-step`）。
 *
 * DOM 在本文件中注册、用后注销，使用动态 import 的原因同 `settings/LoadState.test.tsx`。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ConversationSearchHit, ConversationSearchResponse } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input', 'keydown', 'pointermove'])
  // happy-dom 不提供 ResizeObserver，而会话流的贴底跟随依赖它。
  ;(globalThis as Record<string, unknown>).ResizeObserver = class {
    observe(): void {}
    disconnect(): void {}
  }
})
afterAll(async () => {
  const store = await import('../../lib/store/index.ts')
  store.setWorkspace(null)
  store.setSearchOpen(false)
  store.setState({ activeConversation: null, busyConversations: [], views: {} })
  await GlobalRegistrator.unregister()
})

function hit(
  conversationId: string,
  patch: Partial<ConversationSearchHit> = {},
): ConversationSearchHit {
  return {
    conversationId: conversationId as never,
    title: `${conversationId} 的标题`,
    workspace: { id: 'ws_a' as never, name: '甲项目', rootPath: 'C:/a' },
    kind: 'message',
    messageId: 'ms_1' as never,
    stepId: null,
    at: Date.now(),
    snippet: '……数据库迁移的方案',
    highlights: [[2, 7]],
    ...patch,
  }
}

const response = (hits: ConversationSearchHit[], complete = true): ConversationSearchResponse => ({
  hits,
  index: { complete, progress: complete ? 1 : 0.42 },
})

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function type(input: HTMLInputElement, value: string): void {
  input.value = value
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
}

function key(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(event)
  return event
}

/**
 * 原始失败形状：会话数百条时只能在左栏逐个项目翻找，没有搜索入口，也没有快捷键。
 */
test('Ctrl+K 打开与关闭搜索框；左栏入口同样打开；其他控件已处理的按键不响应', async () => {
  const store = await import('../../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { SearchEntry } = await import('./SearchEntry.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <SearchEntry onError={() => {}} />, host as unknown as HTMLElement)
  const dialog = () => document.body.querySelector('.search-dialog')
  try {
    expect(dialog()).toBeNull()
    expect(key(window, { key: 'k', ctrlKey: true }).defaultPrevented).toBe(true)
    expect(dialog()).not.toBeNull()
    expect(document.activeElement).toBe(dialog()!.querySelector('input'))
    key(window, { key: 'K', ctrlKey: true })
    expect(dialog()).toBeNull()

    // 远程浏览器页、终端等已处理的按键。
    const handled = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true })
    handled.preventDefault()
    window.dispatchEvent(handled)
    expect(dialog()).toBeNull()
    key(window, { key: 'k', ctrlKey: true, shiftKey: true })
    expect(dialog()).toBeNull()

    host.querySelector<HTMLButtonElement>('.search-entry')!.click()
    expect(dialog()).not.toBeNull()
    key(dialog()!.querySelector('input')!, { key: 'Escape' })
    expect(dialog()).toBeNull()
    expect(store.searchOpen()).toBe(false)
  } finally {
    store.setSearchOpen(false)
    dispose()
    host.remove()
  }
})

test('输入时防抖查询，单字不查询；结果显示标题、项目、时间与高亮片段；方向键与 Enter 打开选中的一条', async () => {
  const store = await import('../../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { SearchDialog } = await import('./SearchDialog.tsx')
  const apiBefore = store.client.api
  const requests: string[] = []
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    requests.push(path)
    if (!path.startsWith('/api/search?')) throw new Error(`意外请求：${path}`)
    return response(
      [
        hit('cv_a'),
        hit('cv_b', {
          kind: 'title',
          title: '迁移记录',
          snippet: '迁移记录',
          highlights: [[0, 2]],
          workspace: { id: 'ws_b' as never, name: '乙项目', rootPath: 'C:/b' },
        }),
      ],
      false,
    )
  }
  const opened: ConversationSearchHit[] = []
  store.setSearchOpen(true)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SearchDialog onOpen={(h) => opened.push(h)} />,
    host as unknown as HTMLElement,
  )
  try {
    const input = host.querySelector<HTMLInputElement>('input')!
    type(input, '迁')
    await wait(300)
    expect(requests).toEqual([])

    // 连续输入只在停止后查询一次，查询的是最后的文字。
    type(input, '迁移')
    await wait(50)
    type(input, '迁移 方案')
    await until(() => requests.length === 1, '发出查询')
    await wait(250)
    expect(requests).toEqual([
      `/api/search?q=${encodeURIComponent('迁移 方案')}&limit=${store.SEARCH_LIMIT}`,
    ])

    await until(() => host.querySelectorAll('.search-hit').length === 2, '显示结果')
    const rows = [...host.querySelectorAll<HTMLElement>('.search-hit')]
    expect(rows[0]!.querySelector('.search-hit-title')!.textContent).toBe('cv_a 的标题')
    expect(rows[0]!.querySelector('.search-hit-project')!.textContent).toBe('甲项目')
    expect(rows[0]!.querySelector('.search-hit-time')!.textContent).toMatch(/^\d{2}:\d{2}$/)
    expect(rows[0]!.querySelector('.search-hit-snippet')!.textContent).toBe('……数据库迁移的方案')
    expect(rows[0]!.querySelector('.search-hit-snippet mark')!.textContent).toBe('数据库迁移')
    // 标题命中：标出标题中的命中，不重复片段。
    expect(rows[1]!.querySelector('.search-hit-title mark')!.textContent).toBe('迁移')
    expect(rows[1]!.querySelector('.search-hit-snippet')).toBeNull()
    expect(host.querySelector('.search-dialog')!.textContent).toContain('正在建立索引 42%')
    expect(rows[0]!.classList.contains('active')).toBe(true)

    key(input, { key: 'ArrowDown' })
    expect(rows[1]!.classList.contains('active')).toBe(true)
    key(input, { key: 'ArrowDown' })
    expect(rows[0]!.classList.contains('active')).toBe(true)
    key(input, { key: 'ArrowUp' })
    key(input, { key: 'Enter' })
    expect(opened.map((h) => h.conversationId as string)).toEqual(['cv_b'])
    expect(store.searchOpen()).toBe(false)
  } finally {
    store.setSearchOpen(false)
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
  }
})

/**
 * 原始失败形状：macOS 的 WebKit 先结束组字、再派发确认选词的回车（`isComposing` 为 false、`keyCode` 为 229），
 * 搜索框只判断 `isComposing`，用输入法输入查询词时确认选词即打开了选中的结果；取消候选的 Esc 关闭了搜索框。
 */
test('输入法组字中的回车与 Esc 不打开结果、不关闭搜索框', async () => {
  const store = await import('../../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { SearchDialog } = await import('./SearchDialog.tsx')
  const apiBefore = store.client.api
  ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () =>
    response([hit('cv_a')])
  const opened: string[] = []
  store.setSearchOpen(true)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <SearchDialog onOpen={(h) => opened.push(h.conversationId)} />,
    host as unknown as HTMLElement,
  )
  try {
    const input = host.querySelector<HTMLInputElement>('input')!
    type(input, '数据库')
    await until(() => host.querySelectorAll('.search-hit').length === 1, '显示结果')
    for (const init of [
      { key: 'Enter', keyCode: 229 },
      { key: 'Enter', isComposing: true },
      { key: 'Escape', keyCode: 229 },
    ]) {
      expect(key(input, init as KeyboardEventInit).defaultPrevented).toBe(false)
    }
    expect(opened).toEqual([])
    expect(store.searchOpen()).toBe(true)
    key(input, { key: 'Enter' })
    expect(opened).toEqual(['cv_a'])
  } finally {
    store.setSearchOpen(false)
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
  }
})

test('没有结果时显示「无结果」；请求失败时显示原因', async () => {
  const store = await import('../../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { SearchDialog } = await import('./SearchDialog.tsx')
  const apiBefore = store.client.api
  let fail = false
  ;(store.client as unknown as { api: () => Promise<unknown> }).api = async () => {
    if (fail) throw new Error('令牌无效')
    return response([])
  }
  store.setSearchOpen(true)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <SearchDialog onOpen={() => {}} />, host as unknown as HTMLElement)
  try {
    const input = host.querySelector<HTMLInputElement>('input')!
    type(input, '不存在')
    await until(() => host.textContent?.includes('无结果') === true, '显示无结果')
    fail = true
    type(input, '另一个词')
    await until(() => host.querySelector('.search-dialog-error') !== null, '显示失败原因')
    expect(host.querySelector('.search-dialog-error')!.textContent).toBe('令牌无效')
    expect(host.textContent).not.toContain('无结果')
  } finally {
    store.setSearchOpen(false)
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
  }
})

/**
 * 原始失败形状：搜到的回复在长会话的较早位置，打开会话后停在底部，需要手动向上翻页寻找。
 */
test('打开命中的回复：会话打开后逐页加载到该条，并把它滚动到视口顶部', async () => {
  const store = await import('../../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Transcript } = await import('../Transcript.tsx')
  const apiBefore = store.client.api
  const id = 'cv_search_hit'
  const run = (rid: string, mid: string) => ({
    id: rid,
    userMessageId: mid,
    status: 'done',
    stopReason: 'completed',
    createdAt: 1,
    finishedAt: 2,
    usage: null,
    errorMessage: null,
  })
  const text = (sid: string, rid: string, content: string) => ({
    id: sid,
    runId: rid,
    seq: 1,
    kind: 'text',
    content,
    status: 'done',
    createdAt: 1,
  })
  const page = (patch: Record<string, unknown>) => ({
    live: { runId: null, seq: 0, request: null },
    todos: [],
    workflowStarts: [],
    goalChecks: [],
    earlierTurns: [],
    nextCursor: null,
    ...patch,
  })
  const history: string[] = []
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path.includes('/context')) return { context: null }
    if (path.includes('/goal')) return { goal: null }
    if (path.includes('/queue')) return { queue: [] }
    if (path.includes('/commands')) return { commands: [] }
    if (!path.includes('/history')) throw new Error(`意外请求：${path}`)
    history.push(path)
    // 首页只有较晚的一轮；命中的回复在更早的一页。
    if (!path.includes('before=')) {
      return page({
        messages: [{ id: 'ms_late', role: 'user', content: '后来的问题', createdAt: 3 }],
        runs: [run('rn_late', 'ms_late')],
        steps: [text('st_late', 'rn_late', '后来的回复')],
        earlierTurns: [{ id: 'ms_early', text: '早先的问题', reply: '' }],
        nextCursor: 'ms_late',
      })
    }
    return page({
      messages: [{ id: 'ms_early', role: 'user', content: '早先的问题', createdAt: 1 }],
      runs: [run('rn_early', 'ms_early')],
      steps: [text('st_target', 'rn_early', '命中的回复：连接池默认十个')],
    })
  }
  store.setWorkspace({ id: 'ws_search', root: 'C:/ws', name: 'ws' })
  store.setState({
    activeConversation: null,
    busyConversations: [],
    views: {},
    followUps: [],
    connection: 'ready',
  })
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Transcript />, host as unknown as HTMLElement)
  const proto = HTMLElement.prototype
  const descriptors = {
    scrollHeight: Object.getOwnPropertyDescriptor(proto, 'scrollHeight'),
    clientHeight: Object.getOwnPropertyDescriptor(proto, 'clientHeight'),
    getBoundingClientRect: Object.getOwnPropertyDescriptor(
      Element.prototype,
      'getBoundingClientRect',
    ),
  }
  const scroller = () => host.querySelector<HTMLElement>('.transcript')!
  // 命中的行位于内容顶部之下 700px：滚动 n 像素后它距滚动容器顶部 700 - n。
  Object.defineProperty(proto, 'scrollHeight', { configurable: true, get: () => 5000 })
  Object.defineProperty(proto, 'clientHeight', { configurable: true, get: () => 500 })
  Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      const top = this.dataset?.step === 'st_target' ? 700 - scroller().scrollTop : 0
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top }
    },
  })
  try {
    await store.openSearchHit(
      hit(id, {
        workspace: { id: 'ws_search' as never, name: 'ws', rootPath: 'C:/ws' },
        kind: 'step',
        messageId: 'ms_early' as never,
        stepId: 'st_target' as never,
      }),
    )
    expect(store.state.activeConversation).toBe(id)
    await until(() => host.querySelector('[data-step="st_target"]') !== null, '加载到命中的回复')
    expect(history.some((p) => p.includes('before=ms_late'))).toBe(true)
    await until(() => scroller().scrollTop === 684, '滚动到命中的回复')
    // 请求已取走：再次显示该会话不再定位。
    expect(store.takeReveal(id)).toBeNull()
  } finally {
    for (const [name, d] of Object.entries(descriptors)) {
      const target = name === 'getBoundingClientRect' ? Element.prototype : proto
      if (d) Object.defineProperty(target, name, d)
      else Reflect.deleteProperty(target, name)
    }
    dispose()
    host.remove()
    store.setWorkspace(null)
    store.setState({ activeConversation: null, views: {} })
    ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
  }
})

test('打开另一个项目中的会话：先切换到该项目，再打开该会话', async () => {
  const store = await import('../../lib/store/index.ts')
  const apiBefore = store.client.api
  const calls: { path: string; method: string }[] = []
  ;(
    store.client as unknown as {
      api: (path: string, init?: RequestInit) => Promise<unknown>
    }
  ).api = async (path, init) => {
    calls.push({ path, method: init?.method ?? 'GET' })
    if (path === '/api/workspaces' && init?.method === 'POST') {
      return {
        workspace: { id: 'ws_other', rootPath: 'C:/other', name: '另一个项目' },
        conversations: [
          { id: 'cv_first', title: '第一条', updatedAt: 2 },
          { id: 'cv_other', title: '命中的会话', updatedAt: 1 },
        ],
      }
    }
    if (path.includes('/history')) {
      return {
        messages: [],
        runs: [],
        steps: [],
        live: { runId: null, seq: 0, request: null },
        todos: [],
        workflowStarts: [],
        goalChecks: [],
        earlierTurns: [],
        nextCursor: null,
      }
    }
    if (path.includes('/context')) return { context: null }
    if (path.includes('/goal')) return { goal: null }
    if (path.includes('/queue')) return { queue: [] }
    if (path.includes('/commands')) return { commands: [] }
    return {}
  }
  store.setWorkspace({ id: 'ws_here', root: 'C:/here', name: '当前项目' })
  try {
    await store.openSearchHit(
      hit('cv_other', {
        workspace: { id: 'ws_other' as never, name: '另一个项目', rootPath: 'C:/other' },
      }),
    )
    expect(calls.find((c) => c.path === '/api/workspaces')?.method).toBe('POST')
    expect(store.workspace()?.id).toBe('ws_other')
    expect(store.state.activeConversation).toBe('cv_other')
    // 定位请求属于该会话，由显示它的会话流取走。
    expect(store.takeReveal('cv_other')).toBe('ms_1')
  } finally {
    store.setWorkspace(null)
    store.setState({ activeConversation: null, views: {}, conversations: [] })
    ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
  }
})
