/**
 * 覆盖 `RunningCount.tsx`（经 `RunStatus.tsx` 挂载）与 `store/board.ts`：运行中的子 agent 与后台任务的计数随子 agent
 * 的开始与结束变化，本轮结束后仍显示，点击打开概要页；计数与概要页读取同一份清单，两处同时显示时只读取一次。
 *
 * DOM 在本文件内注册、用后注销，使用动态 import 的理由同 `settings/LoadState.test.tsx`。
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})

let restore: (() => void) | undefined
afterEach(async () => {
  const store = await import('../lib/store/index.ts')
  restore?.()
  restore = undefined
  document.body.replaceChildren()
  store.setState({
    activeConversation: null,
    backgroundCommands: [],
    busyConversations: [],
    conversations: [],
    views: {},
  })
  store.closePanel()
  store.setWorkspace(null)
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(done: () => boolean, detail: () => string) {
  for (let i = 0; i < 200; i += 1) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未在时限内更新：${detail()}`)
}

/** 渲染输入区上方的状态行，可同时渲染概要页。`boards` 为各会话 `/board` 接口的响应，记录每次请求的路径。 */
async function mount(boards: Record<string, unknown>, withOverview = false) {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { RunStatus } = await import('./RunStatus.tsx')
  const { OverviewPanel } = await import('./OverviewPanel.tsx')
  const calls: string[] = []
  const api = store.client.api
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    calls.push(path)
    return boards[path] ?? { subagents: [], canvases: [] }
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <>
        <RunStatus />
        {withOverview ? <OverviewPanel /> : null}
      </>
    ),
    host as unknown as HTMLElement,
  )
  restore = () => {
    dispose()
    store.client.api = api
  }
  return { host, calls, store }
}

const chipText = (host: Element) =>
  [...host.querySelectorAll('.run-status .changes-chip')].map((c) => c.textContent?.trim())

describe('文字', () => {
  test('子 agent 与后台任务分开计数，为零的一项不写，都为零时不显示', async () => {
    const { runningCountText } = await import('./RunningCount.tsx')
    expect(runningCountText({ subagents: 2, commands: 0 })).toBe('2 个子 agent 运行中')
    expect(runningCountText({ subagents: 0, commands: 1 })).toBe('1 个后台任务运行中')
    expect(runningCountText({ subagents: 1, commands: 2 })).toBe('1 个子 agent、2 个后台任务运行中')
    expect(runningCountText({ subagents: 0, commands: 0 })).toBeNull()
  })
})

describe('计数', () => {
  test('随子 agent 的开始与结束变化；本轮已结束时仍显示；全部结束后不显示', async () => {
    const { host, store } = await mount({
      '/api/conversations/cv_main/board': {
        subagents: [
          { id: 'cv_sa1', title: '代码审查', kind: 'temp' },
          { id: 'cv_sa2', title: '写测试', kind: 'temp' },
        ],
        canvases: [],
      },
    })
    store.openView('cv_main')
    store.setState({ activeConversation: 'cv_main', busyConversations: [] })
    expect(host.querySelector('.run-status')).toBeNull()

    // 派发方的一轮已结束：只有子 agent 的子会话与派发方（其忙态包含子 agent）忙碌。
    store.setState({ busyConversations: ['cv_main', 'cv_sa1'] })
    await waitFor(
      () => chipText(host).includes('1 个子 agent 运行中'),
      () => host.innerHTML,
    )
    store.setState({ busyConversations: ['cv_main', 'cv_sa1', 'cv_sa2'] })
    await waitFor(
      () => chipText(host).includes('2 个子 agent 运行中'),
      () => host.innerHTML,
    )
    store.setState({ busyConversations: ['cv_main', 'cv_sa2'] })
    await waitFor(
      () => chipText(host).includes('1 个子 agent 运行中'),
      () => host.innerHTML,
    )
    store.setState({ busyConversations: [] })
    await waitFor(
      () => host.querySelector('.run-status') === null,
      () => host.innerHTML,
    )
  })

  test('后台任务一并计数；忙碌的其他用户会话不计入', async () => {
    const { host, store } = await mount({
      '/api/conversations/cv_bg/board': {
        subagents: [{ id: 'cv_sa3', title: '检索', kind: 'temp' }],
        canvases: [],
      },
    })
    store.openView('cv_bg')
    store.setState({
      activeConversation: 'cv_bg',
      conversations: [{ id: 'cv_other_top', title: '另一条会话' }] as never,
      backgroundCommands: [{ id: 'cmd_1', command: 'npm run dev' }] as never,
      busyConversations: ['cv_other_top'],
    })
    await waitFor(
      () => chipText(host).includes('1 个后台任务运行中'),
      () => host.innerHTML,
    )
    store.setState({ busyConversations: ['cv_other_top', 'cv_bg', 'cv_sa3'] })
    await waitFor(
      () => chipText(host).includes('1 个子 agent、1 个后台任务运行中'),
      () => host.innerHTML,
    )
  })

  test('点击打开概要页', async () => {
    const { host, store } = await mount({})
    // 面板按项目记录，没有当前项目时不打开任何页。
    store.setWorkspace({ id: 'ws_count', root: 'C:/count', name: 'count' })
    store.openView('cv_click')
    store.setState({
      activeConversation: 'cv_click',
      backgroundCommands: [{ id: 'cmd_2', command: 'bun test --watch' }] as never,
    })
    const button = host.querySelector('.run-status button') as HTMLButtonElement
    expect(button.textContent).toBe('1 个后台任务运行中')
    // Solid 以委托方式绑定点击，直接调用委托的处理函数，理由同 `OverviewPanel.test.tsx`。
    ;(button as unknown as { $$click: (e: MouseEvent) => void }).$$click(new MouseEvent('click'))
    expect(store.sidePanel()).toBe('todos')
  })
})

describe('与概要页同一来源', () => {
  test('同时显示时只读取一次清单，计数与概要页的运行中行数一致', async () => {
    const { host, calls, store } = await mount(
      {
        '/api/conversations/cv_same/board': {
          subagents: [
            { id: 'cv_sb1', title: '甲', kind: 'temp' },
            { id: 'cv_sb2', title: '乙', kind: 'temp' },
          ],
          canvases: [],
        },
      },
      true,
    )
    store.openView('cv_same')
    store.setState({ activeConversation: 'cv_same', busyConversations: ['cv_same', 'cv_sb2'] })
    await waitFor(
      () =>
        chipText(host).includes('1 个子 agent 运行中') &&
        host.querySelectorAll('.overview-row.running').length === 1,
      () => `${host.innerHTML}；请求：${calls.join('、')}`,
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(calls.filter((p) => p === '/api/conversations/cv_same/board')).toHaveLength(1)
  })
})
