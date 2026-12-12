/**
 * 覆盖 `side-panel/FileBrowser.tsx`、`side-panel/FileTree.tsx` 与 `side-panel/TreeMenu.tsx` 中失败提示的清除、
 * 名称输入框的错误、删除确认、已打开文件随上级目录的删除与重命名同步、按名称搜索的刷新与失败，以及搜索期间的新建与重命名。
 *
 * 原始失败形状：
 * - 展开失败的提示在再次展开成功或刷新后仍留在文件树顶部；
 * - 名称已存在的提示在改正名称后仍显示，改正后失焦不提交；
 * - 删除确认框在请求期间保持打开，再次点击发出第二次删除；
 * - 删除或重命名已打开文件的上级目录后，文件页仍指向原路径；
 * - 搜索结果在删除与文件变化后不更新，搜索失败时没有任何提示；
 * - 有搜索词时点击新建或在搜索结果上重命名，界面没有变化；
 * - 对文件执行「在资源管理器中显示」失败时，提示写作「无法打开目录」。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
})

let dispose: (() => void) | undefined
const restores: (() => void)[] = []

beforeEach(async () => {
  const store = await import('../../lib/store/index.ts')
  store.setState({ connection: 'ready', fileVersion: 0 })
})

afterEach(async () => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  for (const restore of restores.splice(0).reverse()) restore()
  const store = await import('../../lib/store/index.ts')
  store.setOpenFile(null)
  store.setSidePanel(null)
  store.setWorkspace(null)
  const { flushSession } = await import('../../lib/session.ts')
  flushSession()
  sessionStorage.clear()
  store.setState({ connection: 'connecting', fileVersion: 0 })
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

const file = (path: string) => ({
  name: path.split('/').at(-1)!,
  path,
  kind: 'file' as const,
  size: 1,
  mtime: 1,
})
const dir = (path: string, children?: unknown[]) => ({
  name: path.split('/').at(-1)!,
  path,
  kind: 'dir' as const,
  size: 0,
  mtime: 1,
  ...(children ? { children } : {}),
})

interface Fake {
  tree: () => unknown
  dir?: (path: string) => unknown
  find?: (query: string) => unknown
  create?: (body: { path: string; kind: string }) => unknown
  rename?: (body: { path: string; name: string }) => unknown
  remove?: (body: { path: string }) => unknown
}

/** 挂载文件页。请求按路径交给 `fake`，全部请求记入 `requests`。 */
async function mount(fake: Fake, opened: string | null = null) {
  const store = await import('../../lib/store/index.ts')
  const original = store.client.api
  const requests: { path: string; method: string }[] = []
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path, init) => {
    requests.push({ path, method: init?.method ?? 'GET' })
    const body = () => JSON.parse(String(init?.body))
    if (path.startsWith('/api/files/tree?path=')) {
      return fake.dir?.(new URLSearchParams(path.split('?')[1]).get('path') ?? '')
    }
    if (path.startsWith('/api/files/tree')) return fake.tree()
    if (path.startsWith('/api/files/find')) {
      return fake.find?.(new URLSearchParams(path.split('?')[1]).get('q') ?? '')
    }
    if (path === '/api/files/create') return fake.create?.(body())
    if (path === '/api/files/rename') return fake.rename?.(body())
    if (path === '/api/files/delete') return fake.remove?.(body())
    if (path.startsWith('/api/files/preview')) {
      return { path: 'x', kind: 'binary', note: '测试预览', truncated: false }
    }
    if (path.startsWith('/api/panel/')) return { ok: true }
    throw new Error(`未预期请求：${path}`)
  }
  restores.push(() => {
    store.client.api = original
  })
  store.setWorkspace({ id: 'ws_tree_recovery', root: 'C:/w', name: 'w' })
  store.setOpenFile(opened)
  store.setSidePanel('files')
  const { render } = await import('solid-js/web')
  const { default: SidePanel } = await import('../SidePanel.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <SidePanel />, host as unknown as HTMLElement)
  await waitFor(
    () => !!host.querySelector('.tree-top .tree-item'),
    () => host.innerHTML,
  )
  return { host, store, requests }
}

const row = (host: HTMLElement, path: string) =>
  host.querySelector<HTMLElement>(`[data-path="${path}"]`)!
const alert = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent ?? null
const hits = (host: HTMLElement) =>
  [...host.querySelectorAll('.tree-hits .tree-item .truncate')].map((el) => el.textContent)
const tree = (host: HTMLElement) => host.querySelector('.file-tree-col')?.textContent ?? ''

function press(el: HTMLElement) {
  el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  el.click()
}

function menu(host: HTMLElement, target: HTMLElement, label: string) {
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
  const item = [...host.querySelectorAll<HTMLElement>('.tree-menu-item')].find(
    (b) => b.textContent === label,
  )
  expect(item).toBeDefined()
  press(item!)
}

const confirmButton = () =>
  document.querySelector<HTMLButtonElement>('.confirm-actions .btn-primary')

function type(input: HTMLInputElement, value: string) {
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

async function search(host: HTMLElement, query: string) {
  type(host.querySelector<HTMLInputElement>('.tree-search')!, query)
  await waitFor(
    () => !!host.querySelector('.tree-hits'),
    () => host.innerHTML,
  )
}

describe('失败提示在下一次操作时清除', () => {
  test('展开失败的提示在再次展开成功后清除', async () => {
    let fail = true
    const { host } = await mount({
      tree: () => ({ nodes: [dir('深层'), file('a.txt')] }),
      dir: () => {
        if (fail) throw new Error('无法读取目录')
        return { nodes: [file('深层/b.txt')] }
      },
    })
    row(host, '深层').click()
    await waitFor(
      () => alert(host)?.includes('无法展开 深层') === true,
      () => host.innerHTML,
    )
    fail = false
    row(host, '深层').click()
    await waitFor(
      () => !!row(host, '深层/b.txt'),
      () => host.innerHTML,
    )
    expect(alert(host)).toBeNull()
  })

  test('展开失败的提示在点击刷新后清除', async () => {
    const { host } = await mount({
      tree: () => ({ nodes: [dir('深层'), file('a.txt')] }),
      dir: () => {
        throw new Error('无法读取目录')
      },
    })
    row(host, '深层').click()
    await waitFor(
      () => alert(host) !== null,
      () => host.innerHTML,
    )
    host.querySelector<HTMLButtonElement>('[aria-label="刷新"]')!.click()
    await waitFor(
      () => alert(host) === null,
      () => `${alert(host)}`,
    )
  })
})

describe('名称输入框', () => {
  test('名称已存在的提示在修改输入时清除，改正后失焦即提交', async () => {
    const created: string[] = []
    const { host } = await mount({
      tree: () => ({ nodes: [file('a.txt')] }),
      create: (body) => {
        if (body.path === 'a.txt') throw new Error('a.txt 已存在')
        created.push(body.path)
        return { node: file(body.path) }
      },
    })
    press(host.querySelector<HTMLElement>('[aria-label="新建文件"]')!)
    const input = host.querySelector<HTMLInputElement>('.tree-edit-input')!
    type(input, 'a.txt')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(
      () => host.querySelector('.tree-edit-error')?.textContent === 'a.txt 已存在',
      () => host.innerHTML,
    )
    type(input, 'b.txt')
    expect(host.querySelector('.tree-edit-error')?.textContent ?? null).toBeNull()
    input.dispatchEvent(new FocusEvent('blur'))
    await waitFor(
      () => created.length === 1,
      () => `${JSON.stringify(created)} ${host.innerHTML}`,
    )
    expect(created).toEqual(['b.txt'])
  })
})

describe('删除确认', () => {
  test('确认后在请求期间不能再次提交', async () => {
    let release: () => void = () => {}
    const deleted: string[] = []
    const { host } = await mount({
      tree: () => ({ nodes: [file('a.txt')] }),
      remove: async (body) => {
        deleted.push(body.path)
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { ok: true }
      },
    })
    menu(host, row(host, 'a.txt'), '删除')
    confirmButton()!.click()
    confirmButton()?.click()
    release()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(deleted).toEqual(['a.txt'])
    expect(confirmButton() === null).toBe(true)
  })
})

describe('已打开的文件随上级目录同步', () => {
  const TREE = { nodes: [dir('docs', [file('docs/a.md')])] }

  test('删除已打开文件的上级目录：文件页关闭，最近查看的文件清空', async () => {
    const { host, store, requests } = await mount(
      { tree: () => TREE, remove: () => ({ ok: true }) },
      'docs/a.md',
    )
    menu(host, row(host, 'docs'), '删除')
    confirmButton()!.click()
    await waitFor(
      () => store.openFile() === null,
      () => `${store.openFile()}`,
    )
    expect(requests).toContainEqual({
      path: `/api/panel/viewing?path=${encodeURIComponent('docs/a.md')}`,
      method: 'DELETE',
    })
  })

  test('重命名已打开文件的上级目录：文件页切换到新路径', async () => {
    const { host, store } = await mount(
      { tree: () => TREE, rename: () => ({ node: dir('notes') }) },
      'docs/a.md',
    )
    menu(host, row(host, 'docs'), '重命名')
    const input = host.querySelector<HTMLInputElement>('.tree-edit-input')!
    type(input, 'notes')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(
      () => store.openFile() === 'notes/a.md',
      () => `${store.openFile()}`,
    )
  })

  /** 原始失败形状：重命名或删除上级目录之后，画布与文件预览页签仍指向已不存在的路径。 */
  test('重命名与删除上级目录：其中文件的预览页签随之改为新路径或关闭', async () => {
    let current = TREE
    const { host, store, requests } = await mount({
      tree: () => current,
      rename: () => {
        current = { nodes: [dir('notes', [file('notes/a.md')])] }
        return { node: dir('notes') }
      },
      remove: () => ({ ok: true }),
    })
    store.openFileTab('docs/a.md')
    store.setSidePanel('files')
    const filePaths = () => store.panelTabs().flatMap((t) => (t.kind === 'file' ? [t.path] : []))
    expect(filePaths()).toEqual(['docs/a.md'])
    await waitFor(
      () => !!host.querySelector('[data-path="docs"]'),
      () => tree(host),
    )
    menu(host, row(host, 'docs'), '重命名')
    const input = host.querySelector<HTMLInputElement>('.tree-edit-input')!
    type(input, 'notes')
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await waitFor(
      () => filePaths()[0] === 'notes/a.md',
      () => JSON.stringify(filePaths()),
    )
    expect(requests).toContainEqual({ path: '/api/panel/move', method: 'POST' })
    await waitFor(
      () => !!host.querySelector('[data-path="notes"]'),
      () => tree(host),
    )
    menu(host, row(host, 'notes'), '删除')
    confirmButton()!.click()
    await waitFor(
      () => filePaths().length === 0,
      () => JSON.stringify(filePaths()),
    )
  })
})

describe('按名称搜索', () => {
  test('在搜索结果上删除后，结果重新获取', async () => {
    const files = ['a.txt', 'b.txt']
    const { host } = await mount({
      tree: () => ({ nodes: files.map(file) }),
      find: () => ({ matches: files.map(file), truncated: false }),
      remove: (body) => {
        files.splice(files.indexOf(body.path), 1)
        return { ok: true }
      },
    })
    await search(host, 'txt')
    await waitFor(
      () => hits(host).length === 2,
      () => host.innerHTML,
    )
    const target = [...host.querySelectorAll<HTMLElement>('.tree-hits .tree-item')].find(
      (el) => el.querySelector('.truncate')?.textContent === 'a.txt',
    )!
    menu(host, target, '删除')
    confirmButton()!.click()
    await waitFor(
      () => hits(host).join(',') === 'b.txt',
      () => hits(host).join(','),
    )
  })

  test('文件变化后搜索结果重新获取', async () => {
    const files = ['a.txt']
    const { host, store } = await mount({
      tree: () => ({ nodes: files.map(file) }),
      find: () => ({ matches: files.map(file), truncated: false }),
    })
    await search(host, 'txt')
    await waitFor(
      () => hits(host).length === 1,
      () => host.innerHTML,
    )
    files.push('c.txt')
    store.setState('fileVersion', 1)
    await waitFor(
      () => hits(host).join(',') === 'a.txt,c.txt',
      () => hits(host).join(','),
    )
  })

  test('搜索失败时显示原因', async () => {
    const { host } = await mount({
      tree: () => ({ nodes: [file('a.txt')] }),
      find: () => {
        throw new Error('搜索服务不可用')
      },
    })
    await search(host, 'txt')
    await waitFor(
      () => host.querySelector('.tree-hits')?.textContent?.includes('搜索服务不可用') === true,
      () => tree(host),
    )
  })

  test('有搜索词时点击新建，显示名称输入框', async () => {
    const { host } = await mount({
      tree: () => ({ nodes: [file('a.txt')] }),
      find: () => ({ matches: [file('a.txt')], truncated: false }),
    })
    await search(host, 'txt')
    press(host.querySelector<HTMLElement>('[aria-label="新建文件"]')!)
    await waitFor(
      () => !!host.querySelector('.tree-edit-input'),
      () => tree(host),
    )
  })

  test('在搜索结果上重命名，文件树中显示该行的名称输入框', async () => {
    const { host } = await mount({
      tree: () => ({ nodes: [dir('docs', [file('docs/a.md')])] }),
      find: () => ({ matches: [file('docs/a.md')], truncated: false }),
    })
    await search(host, 'a.md')
    await waitFor(
      () => hits(host).length === 1,
      () => host.innerHTML,
    )
    menu(host, host.querySelector<HTMLElement>('.tree-hits .tree-item')!, '重命名')
    await waitFor(
      () => host.querySelector<HTMLInputElement>('.tree-edit-input')?.value === 'a.md',
      () => tree(host),
    )
  })
})

test('对文件执行「在资源管理器中显示」失败时，提示写明该操作', async () => {
  const g = globalThis as Record<string, unknown>
  const previous = g.__TAURI_INTERNALS__
  g.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async () => {
      throw '文件不存在：C:\\w\\a.txt'
    },
  }
  restores.push(() => {
    g.__TAURI_INTERNALS__ = previous
  })
  const { host } = await mount({ tree: () => ({ nodes: [file('a.txt')] }) })
  menu(host, row(host, 'a.txt'), '在资源管理器中显示')
  await waitFor(
    () => alert(host) !== null,
    () => host.innerHTML,
  )
  expect(alert(host)).toContain('无法在资源管理器中显示')
  expect(alert(host)).not.toContain('无法打开目录')
})

describe('复制路径', () => {
  /** 原始失败形状：点击「复制路径」后菜单关闭，没有任何反馈；无法写入剪贴板时同样没有提示。 */
  test('复制成功后该项短暂显示「已复制」再关闭菜单；无法写入剪贴板时显示原因', async () => {
    const { host } = await mount({ tree: () => ({ nodes: [file('a.txt')] }) })
    await waitFor(
      () => !!host.querySelector('[data-path="a.txt"]'),
      () => tree(host),
    )
    const written: string[] = []
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    })
    // 显示时长由模拟计时器推进；写入剪贴板只经微任务完成。
    jest.useFakeTimers()
    try {
      menu(host, row(host, 'a.txt'), '复制相对路径')
      await Promise.resolve()
      await Promise.resolve()
      expect(written).toEqual(['a.txt'])
      expect(host.querySelector('.tree-menu')?.textContent).toContain('已复制')
      jest.advanceTimersByTime(799)
      expect(host.querySelector('.tree-menu')).not.toBeNull()
      jest.advanceTimersByTime(1)
      expect(host.querySelector('.tree-menu')).toBeNull()
      jest.useRealTimers()

      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
      menu(host, row(host, 'a.txt'), '复制路径')
      expect(host.querySelector('.tree-menu')).toBeNull()
      expect(alert(host)).toBe('无法复制：无法写入剪贴板')
    } finally {
      jest.useRealTimers()
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
      else Reflect.deleteProperty(navigator, 'clipboard')
    }
  })
})
