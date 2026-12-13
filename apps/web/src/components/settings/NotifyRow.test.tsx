/**
 * 覆盖 `settings/NotifyRow.tsx`：「任务完成时通知」开关只在当前端能显示系统通知时出现，切换时写入本机记录；
 * 浏览器已拒绝通知权限时写明。
 *
 * DOM 在本文件内注册、用后注销，使用动态 import 的理由同 `LoadState.test.tsx`。
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  // 在按桌面外壳运行之前加载：store 加载时在外壳中订阅外壳事件，本文件的外壳替身不提供订阅。
  await import('./NotifyRow.tsx')
})
afterEach(async () => {
  const notify = await import('../../lib/store/notify.ts')
  Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__')
  Reflect.deleteProperty(globalThis, 'Notification')
  notify.setNotifyEnabled(true)
  notify.resetNotifications()
  document.body.replaceChildren()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function mount() {
  const { render } = await import('solid-js/web')
  const { NotifyRow } = await import('./NotifyRow.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  render(() => <NotifyRow />, host as unknown as HTMLElement)
  return host
}

function browserPermission(permission: NotificationPermission) {
  ;(globalThis as Record<string, unknown>).Notification = {
    permission,
    requestPermission: async () => permission,
  }
}

test('桌面外壳中显示，切换时写入本机记录', async () => {
  ;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async () => {},
  }
  const notify = await import('../../lib/store/notify.ts')
  notify.resetNotifications()
  const host = await mount()
  const toggle = host.querySelector('input[role="switch"]') as HTMLInputElement
  expect(toggle.getAttribute('aria-label')).toBe('任务完成时通知')
  expect(toggle.checked).toBe(true)
  toggle.checked = false
  toggle.dispatchEvent(new Event('change', { bubbles: true }))
  expect(notify.notifyEnabled()).toBe(false)
  expect(localStorage.getItem('qywork.notify')).toBe('off')
  expect(toggle.checked).toBe(false)
})

test('浏览器不支持系统通知时不显示', async () => {
  const notify = await import('../../lib/store/notify.ts')
  notify.resetNotifications()
  const host = await mount()
  expect(host.querySelector('input[role="switch"]')).toBeNull()
})

test('浏览器已拒绝通知权限时写明', async () => {
  browserPermission('denied')
  const notify = await import('../../lib/store/notify.ts')
  notify.resetNotifications()
  const host = await mount()
  expect(host.querySelector('input[role="switch"]')).not.toBeNull()
  expect(host.querySelector('.settings-error')?.textContent).toBe('浏览器已阻止本站的通知')
})

test('浏览器已授权时不写说明', async () => {
  browserPermission('granted')
  const notify = await import('../../lib/store/notify.ts')
  notify.resetNotifications()
  const host = await mount()
  expect(host.querySelector('input[role="switch"]')).not.toBeNull()
  expect(host.querySelector('.settings-error')).toBeNull()
})
