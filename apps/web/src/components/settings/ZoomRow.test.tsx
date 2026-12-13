/**
 * 覆盖 `settings/ZoomRow.tsx`：「界面缩放」只在桌面外壳中显示，范围与当前值以百分比显示；拖动中只更新读数、
 * 不改变缩放；松开后经界面偏好把比例交给外壳的 `window_set_zoom` 并提交到电脑上。
 *
 * DOM 在本文件内注册、用后注销，使用动态 import 的理由同 `LoadState.test.tsx`。
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let store: typeof import('../../lib/store/index.ts')
let originalApi: typeof store.client.api
const puts: unknown[] = []
const calls: { cmd: string; args: unknown }[] = []

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  // 在按桌面外壳运行之前加载：store 加载时在外壳中订阅外壳事件，本文件的外壳替身不提供订阅。
  await import('./ZoomRow.tsx')
  store = await import('../../lib/store/index.ts')
  originalApi = store.client.api
  store.client.api = (async (path: string, init?: RequestInit) => {
    if (path !== '/api/preferences') throw new Error(`unexpected ${path}`)
    const patch = init?.method === 'PUT' ? JSON.parse(String(init.body)) : {}
    if (init?.method === 'PUT') puts.push(patch)
    return {
      preferences: { theme: 'system', fontScale: 1, followUpMode: 'queue', ...patch },
      updatedAt: 1,
    }
  }) as typeof store.client.api
})
afterEach(() => {
  Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__')
  document.body.replaceChildren()
})
afterAll(async () => {
  store.client.api = originalApi
  await GlobalRegistrator.unregister()
})

async function mount() {
  const { render } = await import('solid-js/web')
  const { ZoomRow } = await import('./ZoomRow.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  render(() => <ZoomRow />, host as unknown as HTMLElement)
  return host
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('浏览器中不显示：页面无法设置浏览器的缩放', async () => {
  const host = await mount()
  expect(host.querySelector('input[aria-label="界面缩放"]')).toBeNull()
  expect(host.textContent).toBe('')
})

test('桌面外壳中显示为百分比；拖动中只更新读数，松开后交给外壳并提交到电脑上', async () => {
  ;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async (cmd: string, args: unknown) => {
      calls.push({ cmd, args })
    },
  }
  const host = await mount()
  const slider = host.querySelector<HTMLInputElement>('input[type="range"][aria-label="界面缩放"]')!
  const readout = () => host.querySelector('.personal-slider-value')?.textContent
  expect([slider.min, slider.max, slider.value, readout()]).toEqual(['90', '200', '100', '100%'])

  slider.value = '160'
  slider.dispatchEvent(new Event('input', { bubbles: true }))
  slider.value = '125'
  slider.dispatchEvent(new Event('input', { bubbles: true }))
  expect(readout()).toBe('125%')
  expect(store.uiZoom()).toBe(1)
  expect(calls).toEqual([])

  slider.dispatchEvent(new Event('change', { bubbles: true }))
  expect(store.uiZoom()).toBe(1.25)
  expect(readout()).toBe('125%')
  await until(() => calls.length === 1)
  expect(calls).toEqual([{ cmd: 'window_set_zoom', args: { factor: 1.25 } }])
  await until(() => puts.length === 1)
  expect(puts).toEqual([{ fontScale: 1.25 }])
})
