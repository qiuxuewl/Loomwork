/**
 * 覆盖 `WorkbenchPanel.tsx` 的清单读取：读取失败时显示原因与「重试」，读取成功而清单中没有该工作台时写明，
 * 有该工作台时显示页面。桥接协议由真实浏览器验证，happy-dom 不执行 iframe 中的页面。
 *
 * DOM 在本文件中注册，用后注销，理由同 `settings/LoadState.test.tsx`。
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
})

let dispose: (() => void) | undefined
let restore: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  restore?.()
  restore = undefined
  document.body.replaceChildren()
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

/** 原始失败形状：恢复的工作台页签读取清单失败时页面一片空白，没有原因，也无法重试。 */
test('工作台清单读取失败：显示原因与「重试」，重试成功后显示页面；清单中没有该工作台时写明', async () => {
  const store = await import('../lib/store/index.ts')
  const original = store.client.api
  let failing = true
  let listed = [
    { plugin: 'demo', id: 'board', title: '看板', path: '/plugin-ui/k/demo/index.html' },
  ]
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    if (path !== '/api/plugins') throw new Error(`未预期请求：${path}`)
    if (failing) throw new Error('服务暂时不可用')
    return { workbenches: listed }
  }
  restore = () => {
    ;(store.client as unknown as { api: typeof original }).api = original
  }
  const { render } = await import('solid-js/web')
  const { default: WorkbenchPanel } = await import('./WorkbenchPanel.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <WorkbenchPanel workbench="demo/board" />, host)

  await waitFor(
    () => !!host.querySelector('.preview-note'),
    () => host.innerHTML,
  )
  expect(host.querySelector('.preview-note')?.textContent).toBe('服务暂时不可用 重试')
  failing = false
  host.querySelector<HTMLButtonElement>('.preview-note button')!.click()
  await waitFor(
    () => !!host.querySelector('iframe.workbench-frame'),
    () => host.innerHTML,
  )
  expect(host.querySelector('.preview-note')).toBeNull()

  dispose()
  listed = []
  await store.refreshWorkbenches()
  dispose = render(() => <WorkbenchPanel workbench="demo/board" />, host)
  await waitFor(
    () => host.querySelector('.preview-note')?.textContent === '工作台不存在',
    () => host.innerHTML,
  )
})
