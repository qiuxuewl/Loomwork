import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  // 组件模块可能已在其他测试的 document 上初始化。
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/**
 * 原始失败形状：切换项目后重新获取的项目清单是新对象，全部项目行重建，光标下的行先失去悬停底色，
 * 再按过渡重新淡入。
 */
test('重新获取项目清单后项目行不重建，名称变化与移除照常显示', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const originalApi = store.client.api
  const previousWorkspace = store.workspace()
  const previous = {
    connection: store.state.connection,
    conversations: store.state.conversations,
    activeConversation: store.state.activeConversation,
    busyConversations: store.state.busyConversations,
  }
  let lists = [
    [
      { id: 'ws_a', rootPath: 'C:/work/a', name: 'a', lastOpenedAt: 1, conversations: 1 },
      { id: 'ws_b', rootPath: 'C:/work/b', name: 'b', lastOpenedAt: 1, conversations: 1 },
      { id: 'ws_c', rootPath: 'C:/work/c', name: 'c', lastOpenedAt: 1, conversations: 1 },
    ],
    [
      { id: 'ws_a', rootPath: 'C:/work/a', name: 'a', lastOpenedAt: 2, conversations: 1 },
      { id: 'ws_b', rootPath: 'C:/work/b', name: 'b2', lastOpenedAt: 1, conversations: 1 },
    ],
  ]
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path === '/api/workspaces') {
      const [next, ...rest] = lists
      lists = rest.length ? rest : lists
      return { workspaces: next }
    }
    throw new Error(`意外请求：${path}`)
  }
  store.setWorkspace({ id: 'ws_a', root: 'C:/work/a', name: 'a' })
  store.setState({
    connection: 'ready',
    conversations: [{ id: 'cv_a', title: '会话', updatedAt: Date.now() } as never],
    activeConversation: 'cv_a',
    busyConversations: [],
  })

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  const names = () => [...host.querySelectorAll('.project-name')].map((el) => el.textContent)
  try {
    for (let i = 0; i < 100 && names().length < 3; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(names()).toEqual(['a', 'b', 'c'])
    const [rowA, rowB] = host.querySelectorAll('.project-head')

    // 连接恢复时重新获取清单。
    store.setState('connection', 'connecting')
    store.setState('connection', 'ready')
    for (let i = 0; i < 100 && names().length !== 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(names()).toEqual(['a', 'b2'])
    const rows = host.querySelectorAll('.project-head')
    expect(rows[0]).toBe(rowA!)
    expect(rows[1]).toBe(rowB!)
  } finally {
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    store.setWorkspace(previousWorkspace)
    store.setState(previous)
  }
})

test('当前项目行可以收起并重新展开会话，不切换当前会话', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const originalApi = store.client.api
  const previousWorkspace = store.workspace()
  const previous = {
    connection: store.state.connection,
    conversations: store.state.conversations,
    activeConversation: store.state.activeConversation,
    busyConversations: store.state.busyConversations,
  }
  const root = 'C:/work/ces1'
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path === '/api/workspaces') {
      return {
        workspaces: [
          { id: 'ws_ces1', rootPath: root, name: 'ces1', lastOpenedAt: 1, conversations: 1 },
        ],
      }
    }
    throw new Error(`意外请求：${path}`)
  }
  store.setWorkspace({ id: 'ws_ces1', root, name: 'ces1' })
  store.setState({
    connection: 'ready',
    conversations: [{ id: 'cv_ces1', title: '飞鸟骑行', updatedAt: Date.now() } as never],
    activeConversation: 'cv_ces1',
    busyConversations: [],
  })

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  try {
    for (let i = 0; i < 100 && !host.querySelector('.project-open'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const button = host.querySelector<HTMLButtonElement>('.project-open')
    expect(button).not.toBeNull()
    expect(button?.disabled).toBe(false)
    expect(button?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.conv-row')?.textContent).toContain('飞鸟骑行')

    button?.click()
    expect(button?.getAttribute('aria-expanded')).toBe('false')
    expect(host.querySelector('.conv-row')).toBeNull()
    expect(store.state.activeConversation).toBe('cv_ces1')

    button?.click()
    expect(button?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.conv-row')?.textContent).toContain('飞鸟骑行')
  } finally {
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    store.setWorkspace(previousWorkspace)
    store.setState(previous)
  }
})

/**
 * 原始失败形状：有两个项目时只有当前项目能展开；点击另一个项目即切换过去，原项目的会话列表随之收起，
 * 两个项目的会话无法同时显示。
 */
test('两个项目可以同时展开：点击项目行只展开或收起，点击另一个项目中的会话才切换过去', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const originalApi = store.client.api
  const previousWorkspace = store.workspace()
  const previous = {
    connection: store.state.connection,
    conversations: store.state.conversations,
    activeConversation: store.state.activeConversation,
    busyConversations: store.state.busyConversations,
  }
  const A = { id: 'ws_multi_a', rootPath: 'C:/work/multi-a', name: '甲' }
  const B = { id: 'ws_multi_b', rootPath: 'C:/work/multi-b', name: '乙' }
  const listB = [
    { id: 'cv_b1', title: '乙的第一条', updatedAt: Date.now() },
    { id: 'cv_b2', title: '乙的第二条', updatedAt: Date.now() },
  ]
  const requests: string[] = []
  // 切换项目后会话历史等读取不经 `client.api`，直接发出请求；一律应答 404，不留下未结束的请求。
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as unknown as typeof fetch
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path, init) => {
    requests.push(`${init?.method ?? 'GET'} ${path}`)
    if (path === '/api/workspaces' && init?.method === 'POST') {
      return { workspace: B, conversations: listB }
    }
    if (path === '/api/workspaces') {
      return {
        workspaces: [
          { ...A, lastOpenedAt: 2, conversations: 1 },
          { ...B, lastOpenedAt: 1, conversations: 2 },
        ],
      }
    }
    if (path === `/api/conversations?ws=${B.id}`) return { conversations: listB }
    throw new Error(`意外请求：${path}`)
  }
  store.setWorkspace({ id: A.id, root: A.rootPath, name: A.name })
  store.setState({
    connection: 'ready',
    conversations: [{ id: 'cv_a1', title: '甲的会话', updatedAt: Date.now() } as never],
    activeConversation: 'cv_a1',
    busyConversations: [],
  })

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  const wait = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const titles = () => [...host.querySelectorAll('.conv-open')].map((el) => el.textContent)
  const opens = () => [...host.querySelectorAll<HTMLButtonElement>('.project-open')]
  try {
    await wait(() => opens().length === 2)
    // 缺省值：当前项目展开，另一个项目收起；每个项目都有「新建对话」。
    expect(opens().map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'false'])
    expect(host.querySelectorAll('.project-new')).toHaveLength(2)
    expect(titles()).toEqual(['甲的会话'])

    // 展开另一个项目：读取它的列表，当前项目与当前会话不变，两份列表同时显示。
    opens()[1]!.click()
    await wait(() => titles().length === 3)
    expect(titles()).toEqual(['甲的会话', '乙的第一条', '乙的第二条'])
    expect(opens().map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'true'])
    expect(store.workspace()?.id).toBe(A.id)
    expect(store.state.activeConversation).toBe('cv_a1')
    expect(requests.some((r) => r.startsWith('POST'))).toBe(false)

    // 再次点击收起，不影响另一个项目。
    opens()[1]!.click()
    expect(titles()).toEqual(['甲的会话'])
    opens()[1]!.click()
    await wait(() => titles().length === 3)

    // 点击另一个项目中的会话：切换到该项目并打开这条会话；原项目仍展开，显示切换前的列表。
    host.querySelectorAll<HTMLButtonElement>('.conv-open')[2]!.click()
    await wait(() => store.workspace()?.id === B.id && store.state.activeConversation === 'cv_b2')
    expect(store.workspace()?.id).toBe(B.id)
    expect(store.state.activeConversation).toBe('cv_b2')
    await wait(
      () => host.querySelector('.conv-row.active')?.textContent?.includes('乙的第二条') === true,
    )
    expect(titles()).toEqual(['甲的会话', '乙的第一条', '乙的第二条'])
    expect(host.querySelectorAll('.conv-row.active')).toHaveLength(1)
    // 等待打开会话后的读取结束：恢复接口之后才发出的请求会留到本文件注销 DOM 时被中止。
    await wait(() => store.state.views.cv_b2?.history.loading !== 'initial')
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    globalThis.fetch = originalFetch
    store.setWorkspace(previousWorkspace)
    store.setState(previous)
    sessionStorage.clear()
  }
})

/** 原始失败形状：手机上远程访问时，左栏没有「无限画布」入口，主指针不是鼠标的客户端不渲染该行。 */
test('主指针不是鼠标时左栏仍有「无限画布」入口，点击后打开画布检索面板', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const originalApi = store.client.api
  const originalMatchMedia = window.matchMedia
  // 触屏客户端：没有精确指针，也没有悬停。
  window.matchMedia = ((query: string) => ({
    matches: query.includes('coarse') || query.includes('hover: none'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path === '/api/workspaces') return { workspaces: [] }
    throw new Error(`意外请求：${path}`)
  }

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  try {
    const entry = [...host.querySelectorAll<HTMLButtonElement>('.sidebar-foot .nav-item')].find(
      (el) => el.textContent?.includes('无限画布'),
    )
    expect(entry).toBeDefined()
    entry?.click()
    expect(store.canvasPickerOpen()).toBe(true)
  } finally {
    store.setCanvasPickerOpen(false)
    dispose()
    host.remove()
    window.matchMedia = originalMatchMedia
    ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
  }
})

/**
 * 原始失败形状：服务重启期间读取另一个展开项目的会话列表失败，侧栏显示「无法读取会话列表」；
 * 重新连接后列表读取成功，该提示仍在，直到下一次侧栏操作。
 */
test('非当前项目的会话列表读取失败后再次读取成功：清除读取失败的提示', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const originalApi = store.client.api
  const previousWorkspace = store.workspace()
  const previous = {
    connection: store.state.connection,
    conversations: store.state.conversations,
    activeConversation: store.state.activeConversation,
    busyConversations: store.state.busyConversations,
  }
  const A = { id: 'ws_list_a', rootPath: 'C:/work/list-a', name: '甲' }
  const B = { id: 'ws_list_b', rootPath: 'C:/work/list-b', name: '乙' }
  let listFails = true
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path === '/api/workspaces') {
      return {
        workspaces: [
          { ...A, lastOpenedAt: 2, conversations: 1 },
          { ...B, lastOpenedAt: 1, conversations: 1 },
        ],
      }
    }
    if (path === `/api/conversations?ws=${B.id}`) {
      if (listFails) throw new Error('未收到服务响应')
      return { conversations: [{ id: 'cv_lb', title: '乙的会话', updatedAt: Date.now() }] }
    }
    throw new Error(`意外请求：${path}`)
  }
  store.setWorkspace({ id: A.id, root: A.rootPath, name: A.name })
  store.setState({
    connection: 'ready',
    conversations: [{ id: 'cv_la', title: '甲的会话', updatedAt: Date.now() } as never],
    activeConversation: 'cv_la',
    busyConversations: [],
  })

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  const wait = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const opens = () => [...host.querySelectorAll<HTMLButtonElement>('.project-open')]
  const errors = () => [...host.querySelectorAll('.side-error')].map((el) => el.textContent)
  try {
    await wait(() => opens().length === 2)
    opens()[1]!.click()
    await wait(() => errors().length > 0)
    expect(errors()).toEqual(['无法读取会话列表：未收到服务响应'])

    // 任一会话的忙闲变化使展开的非当前项目重新读取列表。
    listFails = false
    store.setState('busyConversations', ['cv_la'])
    await wait(() => host.textContent?.includes('乙的会话') === true)
    expect(host.textContent).toContain('乙的会话')
    expect(errors()).toEqual([])
  } finally {
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof originalApi }).api = originalApi
    store.setWorkspace(previousWorkspace)
    store.setState(previous)
    sessionStorage.clear()
  }
})
