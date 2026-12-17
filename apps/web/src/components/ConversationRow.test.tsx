/**
 * 覆盖 `ConversationRow.tsx` 的删除路径，以及 `Sidebar.tsx` 中承接它的提示区域
 * （`.side-error`）。两种失败语义必须显示在同一处，因此连同侧栏一起挂载测试。
 * 另覆盖重命名输入框的失焦：失焦即提交，Esc 不提交，输入法组字中的 Esc 不取消重命名。原始失败形状：手机键盘的「完成」只使输入框失焦，
 * 失焦即取消时输入的名称被丢弃。
 * 另覆盖会话行与项目行（`ProjectRow.tsx`）的右键：打开与 `⋯` 相同的菜单。原始失败形状：在行上按右键没有菜单。
 * 另覆盖左栏的三项：会话行行内的归档与删除、每个项目默认列出的会话数（`Sidebar.tsx`）、项目的重命名。
 * 另覆盖会话的置顶、已完成与未读（行上的标记、菜单项、打开即已读、忙闲变为空闲时重新读取该行、当前会话的一轮结束时记为已读；
 * `lib/store/actions.ts` 与 `events/global.ts`、`events/run.ts` 中的对应处理），以及项目的「已归档」列表（`ArchivedDialog.tsx`）。
 *
 * 原始失败形状：会话已删除、空间未回收，而界面上没有任何提示。服务端分别返回这两件事
 * （`{ ok: true, reclaimError }`），前端也必须分别处理：会话行照常消失，该提示显示在既有的提示区域中，
 * 不显示为「删除失败」：显示为删除失败会使用户再次删除，第二次请求返回 404。
 *
 * 测试 DOM 在本文件内注册，结束后注销，理由同 `LoadState.test.tsx`。
 *
 * **注册后必须重新调用 `delegateEvents(['click'])`。** Solid 把 `onClick` 编译为事件委托：监听器注册在
 * `document` 上，由编译产物在模块求值时调用一次 `delegateEvents` 完成注册，并把已注册的事件名记录在该
 * `document` 对象上。`App.tsx` 静态导入了 `Sidebar.tsx` → `ConversationRow.tsx`，因此这两个
 * 模块已在 `App.test.tsx` 的 `document` 上求值；该 `document` 被其 `afterAll` 注销之后，
 * 此处 `register()` 创建的是新的 `document`，而模块已缓存，`delegateEvents` 不会再次执行，新文档上没有任何
 * click 监听器，`.click()` 均无响应。重新调用是为了修复测试隔离，不是放宽判据。
 * 经由 `lazy()` 加载的组件（`SidePanel.tsx`、设置页）不受此影响，它们在各自的测试中才首次求值。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ConversationSummary } from '@qywork/core'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'contextmenu'])
})

let dispose: (() => void) | undefined
let restoreApi: (() => void) | undefined

const CONVERSATION: ConversationSummary = {
  id: 'cv_1' as ConversationSummary['id'],
  workspaceId: 'ws_1' as ConversationSummary['workspaceId'],
  title: '删掉这一条',
  provider: 'fake',
  model: 'deepseek-v4-flash',
  cacheGeneration: 0,
  source: null,
  sourceRef: null,
  externalSession: null,
  parentConversationId: null,
  worktree: null,
  mode: 'auto',
  createdAt: 1,
  updatedAt: 2,
  pinnedAt: null,
  completedAt: null,
  unread: false,
}

beforeEach(async () => {
  const store = await import('../lib/store/index.ts')
  // 每个用例使用一份副本：store 就地修改列表中的对象，改名的用例会改写共用的 `CONVERSATION`。
  store.setState({
    connection: 'ready',
    conversations: [{ ...CONVERSATION }],
    activeConversation: null,
  })
  store.setWorkspace({ id: 'ws_1', root: 'C:\\work', name: 'work' })
})

afterEach(async () => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  // 项目的展开状态在挂载之间保留（刷新恢复）：收起项目的用例不清除时，之后挂载的侧栏不列出任何会话。
  const { flushSession } = await import('../lib/session.ts')
  flushSession()
  sessionStorage.clear()
  restoreApi?.()
  restoreApi = undefined
  const store = await import('../lib/store/index.ts')
  store.setWorkspace(null)
  store.setState({ conversations: [], activeConversation: null })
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

/** 项目清单中 `ws_1` 的名称；项目改名的请求改写它，随后的清单请求返回新名称。 */
let projectName = 'work'

/**
 * 挂载侧栏需要一份项目清单；删除请求按调用方提供的应答返回，重命名请求的标题记入 `renamed`。
 * `other` 处理其余请求，返回 undefined 时按未预期请求处理。
 */
async function mountSidebar(
  onDelete: () => unknown,
  renamed: string[] = [],
  other?: (path: string, init?: RequestInit) => unknown,
) {
  projectName = 'work'
  const store = await import('../lib/store/index.ts')
  const original = store.client.api
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path: string, init?: RequestInit) => {
    if (path === '/api/workspaces') {
      return {
        workspaces: [
          {
            id: 'ws_1',
            rootPath: 'C:\\work',
            name: projectName,
            lastOpenedAt: 1,
            conversations: 1,
          },
        ],
      }
    }
    if (path.startsWith('/api/conversations/cv_1') && init?.method === 'DELETE') return onDelete()
    if (path.startsWith('/api/conversations/cv_1') && init?.method === 'PATCH') {
      const { title } = JSON.parse(String(init.body)) as { title: string }
      renamed.push(title)
      return { conversation: { ...CONVERSATION, title } }
    }
    const answered = other?.(path, init)
    if (answered !== undefined) return answered
    throw new Error(`未预期请求：${path}`)
  }
  restoreApi = () => {
    ;(store.client as unknown as { api: typeof original }).api = original
  }

  const { render } = await import('solid-js/web')
  const { Sidebar } = await import('./Sidebar.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <Sidebar />, host as unknown as HTMLElement)
  await waitFor(
    () => host.querySelector('.conv-row') !== null,
    () => host.textContent ?? '',
  )
  return host
}

/** 菜单中名为「删除」的菜单项。 */
function deleteItem(host: HTMLElement): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === '删除',
  )
}

/** 依次执行「⋯ → 删除 → 确认」。 */
async function confirmDelete(host: HTMLElement) {
  host.querySelector<HTMLButtonElement>('.conv-more')?.click()
  await waitFor(
    () => deleteItem(host) !== undefined,
    () => '菜单未展开',
  )
  deleteItem(host)?.click()
  await waitFor(
    () => host.querySelector('.confirm-actions .btn-primary') !== null,
    () => '确认框未显示',
  )
  host.querySelector<HTMLButtonElement>('.confirm-actions .btn-primary')?.click()
}

describe('删除确认中的目标会话', () => {
  test.each([
    '待删除的会话',
    '',
    `https://example.com/${'long-title-'.repeat(30)}标题末尾`,
    '<img src=x onerror=alert(1)> & "带引号的标题"',
  ])('右键删除未打开的会话时显示完整标题，取消不删除：%s', async (title) => {
    let deleted = 0
    const host = await mountSidebar(() => {
      deleted += 1
      return { ok: true }
    })
    const store = await import('../lib/store/index.ts')
    store.setState({
      conversations: [
        { ...CONVERSATION, title },
        {
          ...CONVERSATION,
          id: 'cv_current' as ConversationSummary['id'],
          title: '当前打开的另一条会话',
        },
      ],
      activeConversation: 'cv_current',
    })
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 2,
      () => host.textContent ?? '',
    )
    host
      .querySelector('.conv-open')
      ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await waitFor(
      () => deleteItem(host) !== undefined,
      () => '右键菜单未展开',
    )
    deleteItem(host)?.click()
    await waitFor(
      () => host.querySelector('[role="alertdialog"]') !== null,
      () => '确认框未显示',
    )
    const dialog = host.querySelector('[role="alertdialog"]')!
    const expected = `删除会话「${title || '新对话'}」？`
    expect(dialog.querySelector('.confirm-title')?.textContent).toBe(expected)
    expect(dialog.getAttribute('aria-label')).toBe(expected)
    expect(dialog.querySelector('img')).toBeNull()
    expect(deleted).toBe(0)
    expect(store.state.activeConversation).toBe('cv_current')

    dialog.querySelector<HTMLButtonElement>('.btn-ghost')!.click()
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()
    expect(deleted).toBe(0)
    expect(host.querySelectorAll('.conv-row')).toHaveLength(2)
  })
})

test('新建工作区：按钮、弹窗标题与无障碍名称一致', async () => {
  const host = await mountSidebar(() => ({ ok: true }))
  const entry = host.querySelector<HTMLButtonElement>('.new-work')!
  expect(entry.textContent?.trim()).toBe('新建工作区')
  entry.click()
  await waitFor(
    () => host.querySelector('.new-project') !== null,
    () => '新建工作区弹窗未显示',
  )
  const dialog = host.querySelector('.new-project')!
  expect(dialog.getAttribute('aria-label')).toBe('新建工作区')
  expect(dialog.querySelector('.confirm-title')?.textContent).toBe('新建工作区')
  dialog.querySelector<HTMLButtonElement>('.btn-ghost')!.click()
  expect(host.querySelector('.new-project')).toBeNull()
})

describe('删除会话的两种失败语义', () => {
  test('会话已删除但空间未回收：行照常消失，提示显示在侧栏既有的提示区域中', async () => {
    const host = await mountSidebar(() => ({
      ok: true,
      reclaimError: '正文回收失败：database is locked',
    }))
    await confirmDelete(host)

    await waitFor(
      () => host.querySelector('.side-error') !== null,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.side-error')?.textContent).toBe('正文回收失败：database is locked')
    // 会话已删除：该提示不是「删除失败」，再点击一次只会得到 404。
    expect(host.querySelectorAll('.conv-row').length).toBe(0)
  })

  test('删除本身失败：同一提示区域显示原文，会话行保留', async () => {
    const { ApiError } = await import('../lib/client.ts')
    const host = await mountSidebar(() => {
      throw new ApiError(
        404,
        '/api/conversations/cv_1',
        '{"error":"conversation not found","message":"会话不存在"}',
      )
    })
    await confirmDelete(host)

    await waitFor(
      () => host.querySelector('.side-error') !== null,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.side-error')?.textContent).toBe('会话不存在')
    expect(host.querySelectorAll('.conv-row').length).toBe(1)
  })

  /** 原始失败形状：删除被拒绝（会话正在执行）之后再次删除成功，侧栏仍显示上一次的拒绝原因。 */
  test('删除失败的提示在下一次操作开始时清除，之后删除成功不再显示', async () => {
    const { ApiError } = await import('../lib/client.ts')
    let calls = 0
    const host = await mountSidebar(() => {
      calls += 1
      if (calls === 1) {
        throw new ApiError(
          409,
          '/api/conversations/cv_1',
          '{"error":"该会话正在执行，请先中断再删除"}',
        )
      }
      return { ok: true }
    })
    await confirmDelete(host)
    await waitFor(
      () => host.querySelector('.side-error') !== null,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.side-error')?.textContent).toBe('该会话正在执行，请先中断再删除')

    await confirmDelete(host)
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 0,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.side-error')).toBeNull()
  })

  test('删除正在执行的会话：先发出停止，忙态解除后再删除', async () => {
    const store = await import('../lib/store/index.ts')
    const order: string[] = []
    const host = await mountSidebar(() => {
      order.push('delete')
      return { ok: true }
    })
    store.setState('busyConversations', ['cv_1'])
    const send = store.client.send
    ;(store.client as unknown as { send: (frame: { type: string }) => boolean }).send = (frame) => {
      order.push(frame.type)
      // 服务端停止后广播忙态解除。
      if (frame.type === 'conversation.interrupt') {
        setTimeout(() => store.setState('busyConversations', []), 20)
      }
      return true
    }
    try {
      await confirmDelete(host)
      await waitFor(
        () => host.querySelectorAll('.conv-row').length === 0,
        () => host.textContent ?? '',
      )
    } finally {
      ;(store.client as unknown as { send: typeof send }).send = send
      store.setState('busyConversations', [])
    }
    expect(order).toEqual(['conversation.interrupt', 'delete'])
    expect(host.querySelector('.side-error')).toBeNull()
  })

  /** 原始失败形状：断线时删除正在执行的会话，停止指令未能发出，界面仍等待 15 秒才显示失败。 */
  test('停止指令未能发出时不等待停止，直接发出删除并显示结果', async () => {
    const store = await import('../lib/store/index.ts')
    const { ApiError } = await import('../lib/client.ts')
    let deletes = 0
    const host = await mountSidebar(() => {
      deletes += 1
      throw new ApiError(0, '/api/conversations/cv_1', '')
    })
    store.setState('busyConversations', ['cv_1'])
    const send = store.client.send
    ;(store.client as unknown as { send: () => boolean }).send = () => false
    try {
      await confirmDelete(host)
      await waitFor(
        () => host.querySelector('.side-error') !== null,
        () => host.textContent ?? '',
      )
    } finally {
      ;(store.client as unknown as { send: typeof send }).send = send
      store.setState('busyConversations', [])
    }
    expect(deletes).toBe(1)
    expect(host.querySelectorAll('.conv-row').length).toBe(1)
  })

  /**
   * 原始失败形状：删除正在执行的会话要等待停止，期间确认框保持打开、没有任何变化，用户再次点击「删除」，
   * 第二次删除请求在第一次之后到达，返回 404，侧栏显示「会话不存在」。
   */
  test('删除正在执行的会话：确认后立即关闭确认框，等待停止期间再次删除不发出第二次请求', async () => {
    const store = await import('../lib/store/index.ts')
    let deletes = 0
    const host = await mountSidebar(() => {
      deletes += 1
      if (deletes > 1) {
        throw new Error('会话不存在')
      }
      return { ok: true }
    })
    store.setState('busyConversations', ['cv_1'])
    const send = store.client.send
    let interrupted = false
    ;(store.client as unknown as { send: (frame: { type: string }) => boolean }).send = (frame) => {
      if (frame.type === 'conversation.interrupt' && !interrupted) {
        interrupted = true
        setTimeout(() => store.setState('busyConversations', []), 80)
      }
      return true
    }
    try {
      await confirmDelete(host)
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(host.querySelector('[role="alertdialog"]')).toBeNull()
      expect(store.state.busyConversations).toEqual(['cv_1'])

      await confirmDelete(host)
      await waitFor(
        () => host.querySelectorAll('.conv-row').length === 0,
        () => host.textContent ?? '',
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
    } finally {
      ;(store.client as unknown as { send: typeof send }).send = send
      store.setState('busyConversations', [])
    }
    expect(deletes).toBe(1)
    expect(host.querySelector('.side-error')).toBeNull()
  })

  test('回收也成功时不显示任何提示', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    await confirmDelete(host)

    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 0,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.side-error')).toBeNull()
  })
})

describe('在行上按右键', () => {
  const rightClick = (el: Element | null) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    el?.dispatchEvent(event)
    return event
  }
  const items = (host: HTMLElement, menu: string) =>
    [...host.querySelectorAll(`${menu} [role="menuitem"]`)].map((i) => i.textContent?.trim())

  test('会话行：打开与 ⋯ 相同的菜单，不显示系统菜单', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    const event = rightClick(host.querySelector('.conv-open'))
    await waitFor(
      () => deleteItem(host) !== undefined,
      () => '菜单未展开',
    )
    expect(event.defaultPrevented).toBe(true)
    expect(items(host, '.conv-menu')).toEqual([
      '重命名',
      '置顶',
      '标记为已完成',
      '标记为未读',
      '归档',
      '删除',
    ])
    expect(host.querySelector('.conv-more')?.getAttribute('aria-expanded')).toBe('true')
    // 只打开被点击的一行的菜单。
    expect(host.querySelector('.project-menu')).toBeNull()
  })

  test('项目行：打开与 ⋯ 相同的菜单', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    const event = rightClick(host.querySelector('.project-open'))
    await waitFor(
      () => host.querySelector('.project-menu') !== null,
      () => '菜单未展开',
    )
    expect(event.defaultPrevented).toBe(true)
    expect(host.querySelector('.project-more')?.getAttribute('aria-expanded')).toBe('true')
    expect(host.querySelector('.conv-menu')).toBeNull()
  })

  test('重命名期间不打开菜单，保留输入框的系统菜单', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    rightClick(host.querySelector('.conv-open'))
    await waitFor(
      () => host.querySelector('.conv-menu') !== null,
      () => '菜单未展开',
    )
    ;[...host.querySelectorAll<HTMLButtonElement>('.conv-menu [role="menuitem"]')]
      .find((item) => item.textContent?.trim() === '重命名')
      ?.click()
    await waitFor(
      () => host.querySelector('.conv-rename') !== null,
      () => '输入框未显示',
    )
    const event = rightClick(host.querySelector('.conv-rename'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(event.defaultPrevented).toBe(false)
    expect(host.querySelector('.conv-menu')).toBeNull()
  })
})

describe('重命名输入框的失焦', () => {
  async function startRename(renamed: string[]) {
    const host = await mountSidebar(() => ({ ok: true }), renamed)
    host.querySelector<HTMLButtonElement>('.conv-more')?.click()
    await waitFor(
      () => host.querySelector('[role="menuitem"]') !== null,
      () => '菜单未展开',
    )
    ;[...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.trim() === '重命名')
      ?.click()
    await waitFor(
      () => host.querySelector('.conv-rename') !== null,
      () => '输入框未显示',
    )
    const input = host.querySelector<HTMLInputElement>('.conv-rename')!
    input.value = '新的标题'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return { host, input }
  }

  test('失焦即提交输入的标题', async () => {
    const renamed: string[] = []
    const { input } = await startRename(renamed)
    input.dispatchEvent(new FocusEvent('blur'))
    await waitFor(
      () => renamed.length === 1,
      () => JSON.stringify(renamed),
    )
    expect(renamed).toEqual(['新的标题'])
  })

  test('按 Esc 取消后，输入框移除时的失焦不提交', async () => {
    const renamed: string[] = []
    const { host, input } = await startRename(renamed)
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    input.dispatchEvent(new FocusEvent('blur'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(renamed).toEqual([])
    expect(host.querySelector('.conv-rename')).toBeNull()
  })

  /**
   * 原始失败形状：用输入法输入标题时按 Esc 取消候选（macOS 的 WebKit 上 `keyCode` 为 229），重命名随之取消，
   * 输入框移除，已输入的标题丢失。
   */
  test('输入法组字中的 Esc 不取消重命名', async () => {
    const renamed: string[] = []
    const { host, input } = await startRename(renamed)
    input.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        keyCode: 229,
        bubbles: true,
      } as KeyboardEventInit),
    )
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }),
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(host.querySelector<HTMLInputElement>('.conv-rename')?.value).toBe('新的标题')
    input.dispatchEvent(new FocusEvent('blur'))
    await waitFor(
      () => renamed.length === 1,
      () => JSON.stringify(renamed),
    )
    expect(renamed).toEqual(['新的标题'])
  })
})

/** 列出 `count` 条会话，标题依次为「会话 1」至「会话 count」，先后顺序即列表顺序。 */
function conversations(count: number): ConversationSummary[] {
  return Array.from({ length: count }, (_, i) => ({
    ...CONVERSATION,
    id: `cv_${i + 1}` as ConversationSummary['id'],
    title: `会话 ${i + 1}`,
  }))
}

const titles = (host: HTMLElement) =>
  [...host.querySelectorAll('.conv-open .truncate')].map((el) => el.textContent)

describe('会话行行内的归档与删除', () => {
  /** 原始失败形状：归档与删除只在 `⋯` 菜单与右键菜单中，每次操作都要先打开菜单。 */
  test('行内「删除」打开带会话标题的确认框，取消不删除', async () => {
    let deleted = 0
    const host = await mountSidebar(() => {
      deleted += 1
      return { ok: true }
    })
    const act = host.querySelector<HTMLButtonElement>('.conv-act.danger')!
    expect(act.getAttribute('aria-label')).toBe('删除 删掉这一条')
    act.click()
    await waitFor(
      () => host.querySelector('[role="alertdialog"]') !== null,
      () => '确认框未显示',
    )
    const dialog = host.querySelector('[role="alertdialog"]')!
    expect(dialog.querySelector('.confirm-title')?.textContent).toBe('删除会话「删掉这一条」？')
    // 没有经过菜单。
    expect(host.querySelector('.conv-menu')).toBeNull()
    dialog.querySelector<HTMLButtonElement>('.btn-ghost')!.click()
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()
    expect(deleted).toBe(0)
    expect(host.querySelectorAll('.conv-row')).toHaveLength(1)
  })

  test('行内「归档」的确认框带会话标题，确认后发出归档请求并移除该行', async () => {
    const archived: string[] = []
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (path.endsWith('/archive') && init?.method === 'POST') {
          archived.push(path)
          return { ok: true }
        }
        // 归档当前项目的最后一条会话之后，界面重新读取列表。
        if (path.startsWith('/api/conversations')) return { conversations: [] }
        return undefined
      },
    )
    const act = host.querySelector<HTMLButtonElement>('.conv-act:not(.danger)')!
    expect(act.getAttribute('aria-label')).toBe('归档 删掉这一条')
    act.click()
    await waitFor(
      () => host.querySelector('[role="alertdialog"]') !== null,
      () => '确认框未显示',
    )
    const dialog = host.querySelector('[role="alertdialog"]')!
    expect(dialog.querySelector('.confirm-title')?.textContent).toBe('归档会话「删掉这一条」？')
    // 归档的会话可经「已归档」恢复，确认框不再声明无法恢复。
    expect(dialog.querySelector('.confirm-message')).toBeNull()
    dialog.querySelector<HTMLButtonElement>('.confirm-actions .btn-primary')!.click()
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 0,
      () => host.textContent ?? '',
    )
    expect(archived).toEqual(['/api/conversations/cv_1/archive'])
  })

  /** 原始失败形状：移除工作区的请求期间确认框保持打开，再次确认发出第二次移除，返回的失败显示在侧栏。 */
  test('项目行的确认框在确认后立即关闭，请求期间不能再次确认', async () => {
    const removed: string[] = []
    let finish: (() => void) | undefined
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (path === '/api/workspaces/ws_1' && init?.method === 'DELETE') {
          removed.push(path)
          return new Promise((resolve) => {
            finish = () => resolve({ ok: true })
          })
        }
        return undefined
      },
    )
    host.querySelector<HTMLButtonElement>('.project-more')!.click()
    await waitFor(
      () => host.querySelector('.project-menu') !== null,
      () => '菜单未展开',
    )
    ;[...host.querySelectorAll<HTMLButtonElement>('.project-menu [role="menuitem"]')]
      .find((item) => item.textContent?.trim() === '移除')!
      .click()
    await waitFor(
      () => host.querySelector('[role="alertdialog"]') !== null,
      () => '确认框未显示',
    )
    host.querySelector<HTMLButtonElement>('.confirm-actions .btn-primary')!.click()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(removed).toEqual(['/api/workspaces/ws_1'])
    expect(host.querySelector('[role="alertdialog"]')).toBeNull()
    finish?.()
  })
})

describe('每个项目默认列出的会话数', () => {
  /** 原始失败形状：一个项目的会话全部列出，会话多时其余项目被推到视野之外。 */
  test('超过 5 条时只列出最近 5 条，按钮展开为全部并可收回', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    const store = await import('../lib/store/index.ts')
    store.setState({ conversations: conversations(8), activeConversation: 'cv_1' })
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 5,
      () => titles(host).join(),
    )
    expect(titles(host)).toEqual(['会话 1', '会话 2', '会话 3', '会话 4', '会话 5'])
    const fold = () => host.querySelector<HTMLButtonElement>('.conv-fold')!
    expect(fold().textContent).toBe('显示全部 8 条')
    expect(fold().getAttribute('aria-expanded')).toBe('false')

    fold().click()
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 8,
      () => titles(host).join(),
    )
    expect(fold().textContent).toBe('只显示最近 5 条')
    expect(fold().getAttribute('aria-expanded')).toBe('true')

    fold().click()
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 5,
      () => titles(host).join(),
    )
  })

  test('不超过 5 条时全部列出，没有展开按钮', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    const store = await import('../lib/store/index.ts')
    store.setState({ conversations: conversations(5), activeConversation: 'cv_1' })
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 5,
      () => titles(host).join(),
    )
    expect(host.querySelector('.conv-fold')).toBeNull()
  })

  test('当前会话与正在执行的会话不在最近 5 条中时仍然列出', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    const store = await import('../lib/store/index.ts')
    store.setState({
      conversations: conversations(9),
      activeConversation: 'cv_7',
      busyConversations: ['cv_9'],
    })
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 7,
      () => titles(host).join(),
    )
    expect(titles(host)).toEqual([
      '会话 1',
      '会话 2',
      '会话 3',
      '会话 4',
      '会话 5',
      '会话 7',
      '会话 9',
    ])
    expect(host.querySelector('.conv-row.active .truncate')?.textContent).toBe('会话 7')
    store.setState({ busyConversations: [] })
  })
})

describe('项目行', () => {
  /** 原始失败形状：项目建立之后名称无法修改。 */
  test('菜单中的「重命名」在行内编辑名称，回车后提交并显示新名称', async () => {
    const patched: unknown[] = []
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (path === '/api/workspaces/ws_1' && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as { name: string }
          patched.push(body)
          projectName = body.name
          return { ok: true }
        }
        return undefined
      },
    )
    host.querySelector<HTMLButtonElement>('.project-more')?.click()
    await waitFor(
      () => host.querySelector('.project-menu') !== null,
      () => '菜单未展开',
    )
    const items = [...host.querySelectorAll<HTMLButtonElement>('.project-menu [role="menuitem"]')]
    expect(items[0]?.textContent?.trim()).toBe('重命名')
    items[0]?.click()
    await waitFor(
      () => host.querySelector('.project-rename') !== null,
      () => '输入框未显示',
    )
    const input = host.querySelector<HTMLInputElement>('.project-rename')!
    expect(input.value).toBe('work')
    input.value = '资料整理'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(
      () => host.querySelector('.project-name')?.textContent === '资料整理',
      () => host.querySelector('.project-head')?.textContent ?? '',
    )
    expect(patched).toEqual([{ name: '资料整理' }])
    expect(host.querySelector('.project-rename')).toBeNull()
  })

  test('名称未改动时不发出请求', async () => {
    const patched: unknown[] = []
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (init?.method === 'PATCH') {
          patched.push(path)
          return { ok: true }
        }
        return undefined
      },
    )
    host.querySelector<HTMLButtonElement>('.project-more')?.click()
    await waitFor(
      () => host.querySelector('.project-menu') !== null,
      () => '菜单未展开',
    )
    host.querySelector<HTMLButtonElement>('.project-menu [role="menuitem"]')?.click()
    await waitFor(
      () => host.querySelector('.project-rename') !== null,
      () => '输入框未显示',
    )
    host
      .querySelector<HTMLInputElement>('.project-rename')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(
      () => host.querySelector('.project-rename') === null,
      () => '输入框未移除',
    )
    expect(patched).toEqual([])
  })

  test('当前项目带 current 标记，展开与收起切换文件夹图标所在的按钮状态', async () => {
    const host = await mountSidebar(() => ({ ok: true }))
    const head = host.querySelector('.project-head')!
    expect(head.classList.contains('current')).toBe(true)
    const open = host.querySelector<HTMLButtonElement>('.project-open')!
    expect(open.getAttribute('aria-expanded')).toBe('true')
    open.click()
    await waitFor(
      () => host.querySelector('.project-open')?.getAttribute('aria-expanded') === 'false',
      () => '项目未收起',
    )
    expect(host.querySelectorAll('.conv-row')).toHaveLength(0)
    // 收起后仍标明当前所在的项目。
    expect(host.querySelector('.project-head')?.classList.contains('current')).toBe(true)
  })
})

describe('会话的置顶、已完成与未读', () => {
  const SECOND: ConversationSummary = {
    ...CONVERSATION,
    id: 'cv_2' as ConversationSummary['id'],
    title: '第二条',
  }
  const menuItem = (host: HTMLElement, label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('.conv-menu [role="menuitem"]')].find(
      (item) => item.textContent?.trim() === label,
    )
  /** 打开第 `index` 行的 `⋯` 菜单并点击名为 `label` 的菜单项。 */
  async function clickItem(host: HTMLElement, index: number, label: string) {
    host.querySelectorAll<HTMLButtonElement>('.conv-more')[index]?.click()
    await waitFor(
      () => menuItem(host, label) !== undefined,
      () =>
        [...host.querySelectorAll('.conv-menu [role="menuitem"]')]
          .map((i) => i.textContent)
          .join('、'),
    )
    menuItem(host, label)?.click()
  }
  const row = (host: HTMLElement, title: string) =>
    [...host.querySelectorAll('.conv-row')].find(
      (r) => r.querySelector('.conv-open .truncate')?.textContent === title,
    )

  /** 原始失败形状：会话只按最近修改时间排列，常用的会话随其他会话的更新下移，没有固定位置。 */
  test('「置顶」之后按服务端的顺序排到最前并显示图钉，菜单项变为「取消置顶」', async () => {
    let pinnedAt: number | null = null
    const second = () => ({ ...SECOND, pinnedAt })
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (path === '/api/conversations/cv_2/pin' && init?.method === 'POST') {
          pinnedAt = (JSON.parse(String(init.body)) as { pinned: boolean }).pinned ? 5 : null
          return { conversation: second() }
        }
        if (path === '/api/conversations') {
          return {
            conversations: pinnedAt ? [second(), CONVERSATION] : [CONVERSATION, second()],
          }
        }
        return undefined
      },
    )
    const store = await import('../lib/store/index.ts')
    store.setState({ conversations: [{ ...CONVERSATION }, second()], activeConversation: 'cv_1' })
    await waitFor(
      () => titles(host).join() === '删掉这一条,第二条',
      () => titles(host).join(),
    )
    expect(host.querySelector('.pinned-mark')).toBeNull()

    await clickItem(host, 1, '置顶')
    await waitFor(
      () => titles(host).join() === '第二条,删掉这一条',
      () => titles(host).join(),
    )
    expect(row(host, '第二条')?.querySelector('.pinned-mark')).not.toBeNull()
    expect(row(host, '删掉这一条')?.querySelector('.pinned-mark')).toBeNull()

    await clickItem(host, 0, '取消置顶')
    await waitFor(
      () => titles(host).join() === '删掉这一条,第二条',
      () => titles(host).join(),
    )
    expect(host.querySelector('.pinned-mark')).toBeNull()
  })

  test('「标记为已完成」显示对勾，「取消已完成」后移除', async () => {
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (path === '/api/conversations/cv_1/complete' && init?.method === 'POST') {
          const { completed } = JSON.parse(String(init.body)) as { completed: boolean }
          return { conversation: { ...CONVERSATION, completedAt: completed ? 7 : null } }
        }
        return undefined
      },
    )
    await clickItem(host, 0, '标记为已完成')
    await waitFor(
      () => host.querySelector('.conv-open .conv-mark') !== null,
      () => host.querySelector('.conv-open')?.innerHTML ?? '',
    )
    await clickItem(host, 0, '取消已完成')
    await waitFor(
      () => host.querySelector('.conv-open .conv-mark') === null,
      () => host.querySelector('.conv-open')?.innerHTML ?? '',
    )
  })

  /** 原始失败形状：后台结束的一轮在侧栏中没有任何标记，看过的会话也无法再标记为待查看。 */
  test('「标记为未读」显示圆点；打开该会话即记为已读，圆点消失', async () => {
    const reads: boolean[] = []
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (path === '/api/conversations/cv_1/read' && init?.method === 'POST') {
          const { read } = JSON.parse(String(init.body)) as { read: boolean }
          reads.push(read)
          return { conversation: { ...CONVERSATION, unread: !read } }
        }
        return undefined
      },
    )
    expect(host.querySelector('.conv-open .conv-unread')).toBeNull()
    await clickItem(host, 0, '标记为未读')
    await waitFor(
      () => host.querySelector('.conv-open .conv-unread') !== null,
      () => host.querySelector('.conv-open')?.innerHTML ?? '',
    )
    host.querySelector<HTMLButtonElement>('.conv-open')?.click()
    await waitFor(
      () => host.querySelector('.conv-open .conv-unread') === null,
      () => host.querySelector('.conv-open')?.innerHTML ?? '',
    )
    expect(reads).toEqual([false, true])
  })

  /**
   * 原始失败形状：其他会话的一轮在后台结束，未打开它的客户端的侧栏没有变化。`run.finished` 只发送给打开了该会话的客户端，
   * 未打开的客户端只收到工作区级的 `conversation.busy`。
   */
  test('其他会话变为空闲时重新读取该行并显示未读；当前会话的一轮结束时记为已读', async () => {
    const reads: string[] = []
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (path === '/api/conversations/cv_2' && !init?.method) {
          return { conversation: { ...SECOND, unread: true }, workspace: null }
        }
        if (path === '/api/conversations/cv_1/read' && init?.method === 'POST') {
          reads.push(path)
          return { conversation: { ...CONVERSATION, unread: false } }
        }
        return undefined
      },
    )
    const store = await import('../lib/store/index.ts')
    store.setState({
      conversations: [{ ...CONVERSATION, unread: true }, { ...SECOND }],
      activeConversation: 'cv_1',
    })
    await waitFor(
      () => host.querySelectorAll('.conv-row').length === 2,
      () => host.textContent ?? '',
    )
    expect(row(host, '第二条')?.querySelector('.conv-unread')).toBeNull()

    store.applyEvent({
      seq: 1,
      at: 0,
      event: { type: 'conversation.busy', conversationId: 'cv_2' as never, busy: false },
    })
    await waitFor(
      () => row(host, '第二条')?.querySelector('.conv-unread') != null,
      () => row(host, '第二条')?.innerHTML ?? '',
    )

    store.applyEvent({
      seq: 2,
      at: 0,
      conversationId: 'cv_1' as never,
      event: {
        type: 'run.finished',
        runId: 'rn_1',
        status: 'done',
        stopReason: 'completed',
        usage: { inputTokens: 0, outputTokens: 0 },
        fileChanges: [],
      } as never,
    })
    await waitFor(
      () => row(host, '删掉这一条')?.querySelector('.conv-unread') == null,
      () => row(host, '删掉这一条')?.innerHTML ?? '',
    )
    expect(reads).toEqual(['/api/conversations/cv_1/read'])
  })
})

describe('项目的已归档列表', () => {
  /** 原始失败形状：归档之后界面上没有恢复入口，会话只能按 id 读取。 */
  test('「已归档」列出已归档的会话，「恢复」后该条移出列表、弹窗保持打开，侧栏重新读取并显示它', async () => {
    const OLD: ConversationSummary = {
      ...CONVERSATION,
      id: 'cv_old' as ConversationSummary['id'],
      title: '旧会话',
    }
    let restored = false
    const host = await mountSidebar(
      () => ({ ok: true }),
      [],
      (path, init) => {
        if (path === '/api/conversations?ws=ws_1&archived=1') {
          return { conversations: restored ? [] : [OLD] }
        }
        if (path === '/api/conversations/cv_old/unarchive' && init?.method === 'POST') {
          restored = true
          return { conversation: OLD }
        }
        if (path === '/api/conversations') {
          return { conversations: restored ? [CONVERSATION, OLD] : [CONVERSATION] }
        }
        return undefined
      },
    )
    host.querySelector<HTMLButtonElement>('.project-more')?.click()
    await waitFor(
      () => host.querySelector('.project-menu') !== null,
      () => '菜单未展开',
    )
    ;[...host.querySelectorAll<HTMLButtonElement>('.project-menu [role="menuitem"]')]
      .find((item) => item.textContent?.trim() === '已归档')
      ?.click()
    await waitFor(
      () => host.querySelector('.archived-row') !== null,
      () => host.querySelector('.archived-dialog')?.textContent ?? '弹窗未打开',
    )
    expect(host.querySelector('.archived-row .truncate')?.textContent).toBe('旧会话')
    expect(titles(host)).toEqual(['删掉这一条'])

    host.querySelector<HTMLButtonElement>('.archived-row button')?.click()
    await waitFor(
      () => titles(host).join() === '删掉这一条,旧会话',
      () => titles(host).join(),
    )
    expect(host.querySelector('.archived-row')).toBeNull()
    expect(host.querySelector('.archived-dialog')).not.toBeNull()
    expect(host.querySelector('.archived-dialog .np-error')?.textContent).toBe('')
  })
})
