/**
 * 覆盖 `MemorySettings.tsx` 与 `MemoryEditor.tsx`：点击条目打开编辑区并读取该层的正文，保存后回到列表并重新读取；
 * 「新增」打开空白的编辑区，名称与正文都填写后才能保存；「取消」不写入。
 * 编辑区与未保存的草稿在设置关闭后重新打开时恢复，保存或取消后清除；保存请求期间继续输入时编辑区与这段输入保留。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let store: typeof import('../../lib/store/index.ts')
let originalApi: typeof store.client.api

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  store = await import('../../lib/store/index.ts')
  originalApi = store.client.api
})
afterAll(async () => {
  store.client.api = originalApi
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/**
 * 直接调用 Solid 注册在元素上的委托处理函数，并把 `currentTarget` 指向该元素：输入的处理函数读取它。
 * 不要改为 `dispatchEvent`：委托监听在组件模块首次求值时注册到全局 `document` 上，
 * 每个测试文件注册各自的 happy-dom 窗口，本文件的 `document` 上不一定有这个监听。
 */
function fire(target: HTMLElement, type: 'click' | 'input') {
  const event = new Event(type, { bubbles: true })
  Object.defineProperty(event, 'currentTarget', { configurable: true, value: target })
  const delegated = (target as unknown as Record<string, ((e: Event) => void) | undefined>)[
    `$$${type}`
  ]
  if (delegated) delegated.call(target, event)
  else target.dispatchEvent(event)
}

function type(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  field.value = value
  fire(field, 'input')
}

/** 原始失败形状：设置页的记忆只能列出与删除，修改正文必须到层目录中编辑文件。 */
test('点击条目修改正文并保存；新增写入当前查看的层；取消不写入', async () => {
  const bodies = new Map([['style', '统一写法\n第二行\n']])
  const puts: { path: string; content: string }[] = []
  let lists = 0
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/memory') {
      lists++
      return {
        dirs: [{ scope: 'project', dir: 'D:\\ws\\.agents\\memory' }],
        maxChars: 4000,
        entries: [...bodies].map(([key, body]) => ({
          key,
          preview: body.split('\n')[0],
          scope: 'project',
          shadowedBy: null,
        })),
      } as T
    }
    const match = /^\/api\/memory\/([^?]+)\?scope=project$/.exec(path)
    if (!match) throw new Error(`unexpected ${path}`)
    const key = decodeURIComponent(match[1]!)
    if (init?.method === 'PUT') {
      const content = JSON.parse(String(init.body)).content as string
      puts.push({ path, content })
      bodies.set(key, content)
      return { ok: true, key } as T
    }
    return { content: bodies.get(key) ?? '' } as T
  }

  const { render } = await import('solid-js/web')
  const { default: MemorySettings } = await import('./MemorySettings.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <MemorySettings />, host)
  try {
    await tick()
    const area = () => host.querySelector<HTMLTextAreaElement>('textarea.doc-area')
    const named = (name: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent === name)
    expect(area()).toBeNull()

    // 打开已有条目：读取该层的正文，未修改时不能保存。
    fire(host.querySelector<HTMLButtonElement>('button.entry-main')!, 'click')
    await tick()
    expect(area()!.value).toBe('统一写法\n第二行\n')
    expect(named('保存')!.disabled).toBe(true)
    expect(named('新增')).toBeUndefined()
    type(area()!, '统一写法\n第二行改过')
    fire(named('保存')!, 'click')
    await tick()
    expect(puts).toEqual([
      { path: '/api/memory/style?scope=project', content: '统一写法\n第二行改过' },
    ])
    expect(area()).toBeNull()
    expect(lists).toBe(2)

    // 新增：名称与正文都填写后才能保存。
    fire(named('新增')!, 'click')
    await tick()
    const name = host.querySelector<HTMLInputElement>('input.memory-edit-name')!
    expect(area()!.value).toBe('')
    type(area()!, '用 bun 运行测试')
    expect(named('保存')!.disabled).toBe(true)
    type(name, 'build')
    expect(named('保存')!.disabled).toBe(false)
    fire(named('保存')!, 'click')
    await tick()
    expect(puts[1]).toEqual({ path: '/api/memory/build?scope=project', content: '用 bun 运行测试' })
    expect(host.querySelectorAll('.entry-card')).toHaveLength(2)

    // 取消：回到列表，不写入。
    fire(named('新增')!, 'click')
    await tick()
    type(area()!, '不保存的内容')
    fire(named('取消')!, 'click')
    await tick()
    expect(area()).toBeNull()
    expect(puts).toHaveLength(2)
  } finally {
    dispose()
    host.remove()
  }
})

/** 原始失败形状：编辑记忆时按 Esc 关闭设置或切换到其他类目，再回到记忆页，已输入的正文全部丢失。 */
test('关闭设置后重新打开，编辑区与未保存的名称和正文恢复；取消后清除', async () => {
  const bodies = new Map([['style', '统一写法\n']])
  const puts: string[] = []
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/memory') {
      return {
        dirs: [{ scope: 'project', dir: 'D:\\ws\\.agents\\memory' }],
        maxChars: 4000,
        entries: [...bodies].map(([key, body]) => ({
          key,
          preview: body.split('\n')[0],
          scope: 'project',
          shadowedBy: null,
        })),
      } as T
    }
    const match = /^\/api\/memory\/([^?]+)\?scope=project$/.exec(path)
    if (!match) throw new Error(`unexpected ${path}`)
    if (init?.method === 'PUT') {
      puts.push(path)
      return { ok: true, key: decodeURIComponent(match[1]!) } as T
    }
    return { content: bodies.get(decodeURIComponent(match[1]!)) ?? '' } as T
  }

  const { render } = await import('solid-js/web')
  const { default: MemorySettings } = await import('./MemorySettings.tsx')
  const mount = async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <MemorySettings />, host)
    await tick()
    return {
      host,
      area: () => host.querySelector<HTMLTextAreaElement>('textarea.doc-area'),
      named: (label: string) =>
        Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label),
      close: () => {
        dispose()
        host.remove()
      },
    }
  }

  let page = await mount()
  try {
    fire(page.host.querySelector<HTMLButtonElement>('button.entry-main')!, 'click')
    await tick()
    type(page.area()!, '统一写法\n尚未保存')
    page.close()

    page = await mount()
    expect(page.area()!.value).toBe('统一写法\n尚未保存')
    expect(page.named('保存')!.disabled).toBe(false)
    fire(page.named('取消')!, 'click')
    await tick()
    expect(page.area()).toBeNull()

    fire(page.named('新增')!, 'click')
    await tick()
    type(page.host.querySelector<HTMLInputElement>('input.memory-edit-name')!, 'build')
    type(page.area()!, '用 bun 运行测试')
    page.close()

    page = await mount()
    expect(page.host.querySelector<HTMLInputElement>('input.memory-edit-name')!.value).toBe('build')
    expect(page.area()!.value).toBe('用 bun 运行测试')
    fire(page.named('取消')!, 'click')
    await tick()
    fire(page.named('新增')!, 'click')
    await tick()
    expect(page.host.querySelector<HTMLInputElement>('input.memory-edit-name')!.value).toBe('')
    expect(page.area()!.value).toBe('')
    fire(page.named('取消')!, 'click')
    await tick()
    expect(puts).toEqual([])
  } finally {
    page.close()
  }
})

/**
 * 原始失败形状：点击保存之后、保存返回之前继续输入的正文，在保存返回后随编辑区一同关闭而丢弃。
 * 保存返回后编辑区保留，已保存的正文作为比较的基准，继续输入的部分可以再次保存；之后取消时列表重新读取。
 */
test('保存请求期间继续输入的正文在保存返回后保留', async () => {
  const bodies = new Map([['style', '统一写法']])
  let release: () => void = () => {}
  const puts: string[] = []
  let lists = 0
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/memory') {
      lists++
      return {
        dirs: [{ scope: 'project', dir: 'D:\\ws\\.agents\\memory' }],
        maxChars: 4000,
        entries: [...bodies].map(([key, body]) => ({
          key,
          preview: body,
          scope: 'project',
          shadowedBy: null,
        })),
      } as T
    }
    const match = /^\/api\/memory\/([^?]+)\?scope=project$/.exec(path)
    if (!match) throw new Error(`unexpected ${path}`)
    const key = decodeURIComponent(match[1]!)
    if (init?.method === 'PUT') {
      const content = JSON.parse(String(init.body)).content as string
      puts.push(content)
      await new Promise<void>((resolve) => {
        release = resolve
      })
      bodies.set(key, content)
      return { ok: true, key } as T
    }
    return { content: bodies.get(key) ?? '' } as T
  }
  const page = await memoryPage()
  try {
    fire(page.host.querySelector<HTMLButtonElement>('button.entry-main')!, 'click')
    await tick()
    type(page.area()!, '统一写法，补充一句')
    fire(page.named('保存')!, 'click')
    await tick()
    expect(puts).toEqual(['统一写法，补充一句'])
    type(page.area()!, '统一写法，补充一句，再补充一句')
    release()
    await tick()
    expect(page.area()!.value).toBe('统一写法，补充一句，再补充一句')
    expect(page.named('保存')!.disabled).toBe(false)
    const before = lists
    fire(page.named('取消')!, 'click')
    await tick()
    expect(page.area()).toBeNull()
    expect(lists).toBe(before + 1)
  } finally {
    page.close()
  }
})

/** 挂载记忆页；`api` 替换 `client.api`。 */
async function memoryPage() {
  const { render } = await import('solid-js/web')
  const { default: MemorySettings } = await import('./MemorySettings.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <MemorySettings />, host)
  await tick()
  return {
    host,
    area: () => host.querySelector<HTMLTextAreaElement>('textarea.doc-area'),
    named: (label: string) =>
      Array.from(host.querySelectorAll('button')).find((b) => b.textContent === label),
    close: () => {
      dispose()
      host.remove()
    },
  }
}

/** 按当前项目分别保存的项目层记忆；`GET` 未找到时以 404 失败。 */
async function serveByWorkspace(bodies: Record<string, Map<string, string>>) {
  const { ApiError } = await import('../../lib/client.ts')
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    const own = bodies[store.workspace()?.id ?? ''] ?? new Map<string, string>()
    if (path === '/api/memory') {
      return {
        dirs: [{ scope: 'project', dir: 'D:\\ws\\.agents\\memory' }],
        maxChars: 4000,
        entries: [...own].map(([key, body]) => ({
          key,
          preview: body,
          scope: 'project',
          shadowedBy: null,
        })),
      } as T
    }
    const match = /^\/api\/memory\/([^?]+)\?scope=project$/.exec(path)
    if (!match) throw new Error(`unexpected ${path}`)
    const key = decodeURIComponent(match[1]!)
    if (init?.method === 'PUT') throw new Error('本用例不保存')
    const body = own.get(key)
    if (body === undefined) {
      throw new ApiError(404, path, JSON.stringify({ message: '记忆条目不存在' }))
    }
    return { content: body } as T
  }
}

/** 原始失败形状：在项目 A 中编辑记忆后关闭设置、切换到项目 B，记忆页直接显示 A 的编辑区与草稿，保存写入 B 的同名条目。 */
test('编辑区与项目层草稿按项目区分：切换项目后显示列表，同名条目显示该项目的正文', async () => {
  await serveByWorkspace({
    ws_a: new Map([['style', 'A 的正文']]),
    ws_b: new Map([['style', 'B 的正文']]),
  })
  store.setWorkspace({ id: 'ws_a', root: 'C:\\a', name: 'a' })
  let page = await memoryPage()
  try {
    fire(page.host.querySelector<HTMLButtonElement>('button.entry-main')!, 'click')
    await tick()
    type(page.area()!, 'A 的草稿')
    page.close()

    store.setWorkspace({ id: 'ws_b', root: 'C:\\b', name: 'b' })
    page = await memoryPage()
    expect(page.area()).toBeNull()
    fire(page.host.querySelector<HTMLButtonElement>('button.entry-main')!, 'click')
    await tick()
    expect(page.area()!.value).toBe('B 的正文')
    fire(page.named('取消')!, 'click')
    await tick()
    page.close()

    // 回到项目 A：草稿仍在。
    store.setWorkspace({ id: 'ws_a', root: 'C:\\a', name: 'a' })
    page = await memoryPage()
    fire(page.host.querySelector<HTMLButtonElement>('button.entry-main')!, 'click')
    await tick()
    expect(page.area()!.value).toBe('A 的草稿')
    fire(page.named('取消')!, 'click')
    await tick()
  } finally {
    page.close()
    store.setWorkspace(null)
  }
})

/** 原始失败形状：正在编辑的条目被会话中的记忆工具删除后，记忆页只显示「记忆条目不存在」与重试，无法回到列表。 */
test('正在编辑的条目已不存在时回到列表', async () => {
  const own = new Map([['style', '统一写法']])
  await serveByWorkspace({ '': own })
  let page = await memoryPage()
  try {
    fire(page.host.querySelector<HTMLButtonElement>('button.entry-main')!, 'click')
    await tick()
    expect(page.area()).not.toBeNull()
    page.close()

    own.delete('style')
    page = await memoryPage()
    await tick()
    expect(page.host.querySelector('.settings-error')).toBeNull()
    expect(page.named('新增')).toBeDefined()
    expect(page.host.querySelectorAll('.entry-card')).toHaveLength(0)
  } finally {
    page.close()
  }
})

/** 原始失败形状：已有条目的正文清空后保存按钮可用，服务端以「content 为空」拒绝。 */
test('已有条目的正文清空后不能保存', async () => {
  await serveByWorkspace({ '': new Map([['style', '统一写法']]) })
  const page = await memoryPage()
  try {
    fire(page.host.querySelector<HTMLButtonElement>('button.entry-main')!, 'click')
    await tick()
    type(page.area()!, '  \n')
    expect(page.named('保存')!.disabled).toBe(true)
    fire(page.named('取消')!, 'click')
    await tick()
  } finally {
    page.close()
  }
})
