/**
 * 覆盖 `preview/HtmlPreview.tsx`、`preview/PdfPages.tsx` 与 Office 预览（`office/document.ts` 的 `createDocumentLoader`，
 * 经 `office/SheetView.tsx`、`office/docx/DocView.tsx`、`office/pptx/SlideView.tsx`）读取失败后的重试，以及 `preview/PreviewFailure.tsx`。
 *
 * 原始失败形状：打开隐藏页或读取 PDF 失败后只显示原因；读取只在打开或修改时间变化时发起，文件页的刷新不重新挂载预览，
 * 用户只能切换到其他文件再切回。
 */

import { afterAll, afterEach, beforeAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Component } from 'solid-js'

// Worker 脚本地址由 vite 的 `?url` 导入提供，测试运行时不经 vite；读取在创建 Worker 之前失败，地址不被使用。
mock.module('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: '' }))

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
})

let dispose: (() => void) | undefined
const restores: (() => void)[] = []

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  for (const restore of restores.splice(0).reverse()) restore()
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

async function mount(view: () => unknown) {
  const { render } = await import('solid-js/web')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(view as never, host as unknown as HTMLElement)
  return host
}

const retryButton = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLButtonElement>('.preview-note button')].find(
    (b) => b.textContent === '重试',
  )

test('HTML 预览打开隐藏页失败后点击重试再次打开', async () => {
  const store = await import('../../lib/store/index.ts')
  const g = globalThis as Record<string, unknown>
  const previousShell = g.__TAURI_INTERNALS__
  const previousCapabilities = store.state.capabilities
  const previousWorkspace = store.workspace()
  const opens: unknown[] = []
  g.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async (cmd: string, args: Record<string, unknown> | undefined) => {
      if (cmd !== 'browser_open') return undefined
      opens.push(args)
      if (opens.length === 1) throw '浏览器宿主未连接'
      return {
        tabId: 'bt_html',
        url: args?.url,
        title: '',
        workspaceId: args?.workspaceId,
        createdSeq: 1,
        zoom: 1,
        canGoBack: false,
        canGoForward: false,
        openerTabId: null,
        hidden: true,
      }
    },
    transformCallback: () => 1,
  }
  store.setState('capabilities', {
    sandbox: { backend: 'none', active: false, reason: '' },
    browser: { connected: true, runtimeSupported: true, presentation: 'embedded' },
  } as never)
  store.setWorkspace({ id: 'ws_html_retry', root: 'C:/ws', name: 'ws' })
  restores.push(() => {
    g.__TAURI_INTERNALS__ = previousShell
    store.setState('capabilities', previousCapabilities)
    store.setWorkspace(previousWorkspace)
  })
  const { default: HtmlPreview } = await import('./HtmlPreview.tsx')
  const host = await mount(() => <HtmlPreview path="page.html" mtime={1} />)
  await waitFor(
    () => host.querySelector('.preview-note')?.textContent?.includes('浏览器宿主未连接') === true,
    () => host.innerHTML,
  )
  expect(retryButton(host)).toBeDefined()
  retryButton(host)!.click()
  await waitFor(
    () => opens.length === 2 && host.querySelector('.preview-note') === null,
    () => `${opens.length} ${host.innerHTML}`,
  )
})

test('PDF 读取失败后点击重试重新读取', async () => {
  const store = await import('../../lib/store/index.ts')
  const original = store.client.raw
  const reads: string[] = []
  ;(store.client as unknown as { raw: (path: string) => Promise<Response> }).raw = async (path) => {
    reads.push(path)
    return new Response('', { status: 500 })
  }
  restores.push(() => {
    store.client.raw = original
  })
  const { default: PdfPages } = await import('./PdfPages.tsx')
  const host = await mount(() => <PdfPages path="a.pdf" mtime={1} />)
  await waitFor(
    () => host.querySelector('.preview-note')?.textContent?.includes('无法读取文件') === true,
    () => host.innerHTML,
  )
  expect(retryButton(host)).toBeDefined()
  retryButton(host)!.click()
  await waitFor(
    () => reads.length === 2,
    () => JSON.stringify(reads),
  )
})

test.each([
  ['表格', './../office/SheetView.tsx', 'a.xlsx'],
  ['文档', './../office/docx/DocView.tsx', 'a.docx'],
  ['演示文稿', './../office/pptx/SlideView.tsx', 'a.pptx'],
])('%s读取失败后点击重试重新读取', async (_, module, path) => {
  const store = await import('../../lib/store/index.ts')
  const original = store.client.raw
  const reads: string[] = []
  ;(store.client as unknown as { raw: (path: string) => Promise<Response> }).raw = async (p) => {
    reads.push(p)
    return new Response('', { status: 500 })
  }
  restores.push(() => {
    store.client.raw = original
  })
  const { default: View } = (await import(module)) as {
    default: Component<{ path: string; mtime: number }>
  }
  const host = await mount(() => <View path={path} mtime={1} />)
  await waitFor(
    () => host.querySelector('.preview-note') !== null,
    () => host.innerHTML,
  )
  expect(retryButton(host)).toBeDefined()
  retryButton(host)!.click()
  await waitFor(
    () => reads.length === 2,
    () => JSON.stringify(reads),
  )
})
