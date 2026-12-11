/**
 * 覆盖 `MemorySettings.tsx` 与 `MemoryEditor.tsx`：点击条目打开编辑区并读取该层的正文，保存后回到列表并重新读取；
 * 「新增」打开空白的编辑区，名称与正文都填写后才能保存；「取消」不写入。
 * 编辑区与未保存的草稿在设置关闭后重新打开时恢复，保存或取消后清除。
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
