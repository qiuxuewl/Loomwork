/**
 * 覆盖 `remote-browser/RemoteBrowserPanel.tsx` 的报错清除、`remote-browser/RemotePrompt.tsx` 的选择文件，
 * 以及 `remote-browser/RemoteHtmlPreview.tsx` 打开失败后的重试。查看连接是假 WebSocket。
 *
 * 原始失败形状：
 * - 地址栏导航失败的报错在页面随后跳转到其他地址后仍显示；
 * - 上传失败只显示「上传失败」，不显示原因；选择文件的输入框不复位，再次选择同一个文件时浏览器不触发 change；
 * - HTML 预览打开隐藏页失败后只显示原因，没有重试入口，只能切换到其他文件再切回。
 */

import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

class FakeSocket {
  static readonly OPEN = 1
  readyState = 0
  binaryType = ''
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  constructor(readonly url: string) {}
  send(): void {}
  close(): void {
    this.readyState = 3
  }
}

let dispose: (() => void) | undefined
const restores: (() => void)[] = []

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
  Object.assign(globalThis, { WebSocket: FakeSocket })
})

afterEach(async () => {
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

/** 替换 `client.api`，全部请求记入返回的数组。 */
async function stubApi(reply: (path: string, init?: RequestInit) => unknown) {
  const store = await import('../../lib/store/index.ts')
  const original = store.client.api
  const requests: { path: string; method: string }[] = []
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path, init) => {
    requests.push({ path, method: init?.method ?? 'GET' })
    return reply(path, init)
  }
  restores.push(() => {
    store.client.api = original
  })
  return requests
}

async function mount(view: () => unknown) {
  const { render } = await import('solid-js/web')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(view as never, host as unknown as HTMLElement)
  return host
}

test('地址栏导航失败的报错在页面跳转到其他地址后清除', async () => {
  const { projectRemoteTabs } = await import('../../lib/store/browser.ts')
  const tab = (url: string) => ({ tabId: 'bt_r', url, title: '甲', workspaceId: 'ws_remote' })
  projectRemoteTabs([tab('http://a.test/')])
  restores.push(() => projectRemoteTabs([]))
  await stubApi(() => {
    throw new Error('无法解析地址')
  })
  const { default: RemoteBrowserPanel } = await import('./RemoteBrowserPanel.tsx')
  const host = await mount(() => <RemoteBrowserPanel id="bt_r" />)
  const input = host.querySelector<HTMLInputElement>('.web-url')!
  input.value = 'bad'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  host
    .querySelector('form')!
    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await waitFor(
    () => host.querySelector('.web-error')?.textContent === '无法解析地址',
    () => host.innerHTML,
  )
  projectRemoteTabs([tab('http://b.test/')])
  await waitFor(
    () => host.querySelector('.web-error') === null,
    () => `${host.querySelector('.web-error')?.textContent}`,
  )
})

test('上传失败时显示原因；每次选择后输入框复位，可以再次选择同一个文件', async () => {
  const store = await import('../../lib/store/index.ts')
  const original = store.client.uploadBrowserFile
  let calls = 0
  store.client.uploadBrowserFile = async () => {
    calls += 1
    if (calls === 1) throw new Error('该页面已关闭')
    return 'up_1'
  }
  restores.push(() => {
    store.client.uploadBrowserFile = original
  })
  const sent: unknown[] = []
  let done = 0
  const { default: RemotePrompt } = await import('./RemotePrompt.tsx')
  const host = await mount(() => (
    <RemotePrompt
      prompt={{ type: 'files', id: 'p_1', multiple: false, accept: '' } as never}
      tabId="bt_r"
      area={{ width: 400, height: 300, place: (r) => r }}
      send={(msg) => sent.push(msg)}
      onDone={() => {
        done += 1
      }}
    />
  ))
  const input = host.querySelector<HTMLInputElement>('.remote-files input[type="file"]')!
  const choose = () => {
    const picked = new DataTransfer()
    picked.items.add(new File(['x'], 'a.txt'))
    input.files = picked.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  }
  choose()
  await waitFor(
    () => host.querySelector('.remote-files p')?.textContent?.includes('该页面已关闭') === true,
    () => host.innerHTML,
  )
  expect(input.value).toBe('')
  choose()
  await waitFor(
    () => done === 1,
    () => host.innerHTML,
  )
  expect(sent).toEqual([{ type: 'files', id: 'p_1', uploads: ['up_1'] }])
})

test('HTML 预览打开失败后点击重试再次打开，成功后显示画面', async () => {
  const store = await import('../../lib/store/index.ts')
  const previous = store.workspace()
  store.setWorkspace({ id: 'ws_remote', root: 'C:/ws', name: 'ws' })
  restores.push(() => store.setWorkspace(previous))
  let calls = 0
  const requests = await stubApi((path, init) => {
    if (path === '/api/browser/pages' && init?.method === 'POST') {
      calls += 1
      if (calls === 1) throw new Error('内置浏览器未连接')
      return {
        tabId: 'bt_html',
        url: 'file:///C:/ws/page.html',
        title: '',
        workspaceId: 'ws_remote',
      }
    }
    return { ok: true }
  })
  const { default: RemoteHtmlPreview } = await import('./RemoteHtmlPreview.tsx')
  const host = await mount(() => <RemoteHtmlPreview path="page.html" mtime={1} />)
  await waitFor(
    () => host.querySelector('.preview-note')?.textContent?.includes('内置浏览器未连接') === true,
    () => host.innerHTML,
  )
  const retry = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === '重试',
  )
  expect(retry).toBeDefined()
  retry!.click()
  await waitFor(
    () => host.querySelector('.remote-view') !== null,
    () => `${host.innerHTML} ${JSON.stringify(requests)}`,
  )
  expect(host.querySelector('.preview-note')).toBeNull()
  expect(calls).toBe(2)
})
