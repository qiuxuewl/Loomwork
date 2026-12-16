/**
 * 覆盖 `SettingsDialog.tsx` 的关闭流程：设置中的确认框按 Esc 只关闭确认框；输入法组字中的 Esc 不关闭设置；
 * 失焦保存的输入框中按 Esc 关闭设置时输入仍保存。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { RedactedConfig } from '../../lib/store/index.ts'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input'])
})
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

/** 打开设置的「模型」页；服务端由内存中的一份配置模拟，`puts` 记录每次写入的配置。 */
async function openModels(
  check: (fixture: {
    host: HTMLElement
    puts: RedactedConfig[]
    idle: () => Promise<void>
  }) => Promise<void>,
) {
  const { render } = await import('solid-js/web')
  const { Show } = await import('solid-js')
  const store = await import('../../lib/store/index.ts')
  const { writeSession } = await import('../../lib/session.ts')
  const { configBusy, reloadConfig } = await import('./configStore.ts')
  const { SettingsDialog } = await import('./SettingsDialog.tsx')
  const originalApi = store.client.api
  let stored: RedactedConfig = {
    providers: {
      first: { kind: 'openai_chat_completions', hasApiKey: false, models: { chat: {} } },
    },
    active: { provider: 'first', model: 'chat' },
  }
  const puts: RedactedConfig[] = []
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models')
      return { providers: [], library: [], media: [], mediaLibrary: [] } as T
    if (path === '/api/cloud/state') return { state: 'unavailable' } as T
    if (init?.method === 'PUT') {
      stored = JSON.parse(String(init.body)).config
      puts.push(stored)
      return { ok: true } as T
    }
    return {
      config: structuredClone(stored),
      path: '',
      version: 'v',
      notices: [],
      problems: [],
      defaultEnvAllowList: [],
    } as T
  }
  const idle = async () => {
    const deadline = Date.now() + 3000
    while (configBusy() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
    expect(configBusy()).toBe(false)
  }
  writeSession('qywork.settings.models.library', false)
  writeSession('qywork.settings.models.picked', 'first')
  await reloadConfig()
  store.openSettings('models')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Show when={store.settingsPage()}>
        <SettingsDialog />
      </Show>
    ),
    host,
  )
  try {
    await check({ host, puts, idle })
  } finally {
    await idle()
    store.closeSettings()
    dispose()
    host.remove()
    store.client.api = originalApi
  }
}

/** 在当前焦点元素上按下一个键；焦点不在任何元素上时派发到 document。 */
function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  ;(document.activeElement ?? document).dispatchEvent(event)
  return event
}

/** 原始失败形状：设置中删除接口的确认框打开时按 Esc，确认框与整个设置一同关闭。 */
test('确认框打开时 Esc 只关闭确认框，设置保持打开', async () => {
  const store = await import('../../lib/store/index.ts')
  await openModels(async ({ host }) => {
    host.querySelector<HTMLButtonElement>('[aria-label="删除接口 first"]')!.click()
    expect(document.querySelector('.confirm-dialog')).not.toBeNull()
    press('Escape')
    expect(document.querySelector('.confirm-dialog')).toBeNull()
    expect(store.settingsPage()).toBe('models')
    expect(host.querySelector('.settings-dialog')).not.toBeNull()

    press('Escape')
    expect(store.settingsPage()).toBeNull()
  })
})

/**
 * 原始失败形状：在设置的输入框中用输入法组字时按 Esc 取消候选（macOS 的 WebKit 上 `keyCode` 为 229），
 * 整个设置随之关闭。
 */
test('输入法组字中的 Esc 不关闭设置', async () => {
  const store = await import('../../lib/store/index.ts')
  await openModels(async ({ host }) => {
    const url = [...host.querySelectorAll<HTMLElement>('.setting-row')]
      .find((row) => row.querySelector('.setting-row-label')?.textContent === 'Base URL')!
      .querySelector('input')!
    url.focus()
    press('Escape', { keyCode: 229 } as KeyboardEventInit)
    press('Escape', { isComposing: true })
    expect(store.settingsPage()).toBe('models')
    press('Escape')
    expect(store.settingsPage()).toBeNull()
  })
})

/**
 * 原始失败形状：在 API Key 或 Base URL 中输入后直接按 Esc 关闭设置，输入框随设置一同移除而没有失焦事件，
 * 输入未保存。
 */
test('失焦保存的输入框中按 Esc 关闭设置，输入仍保存', async () => {
  const store = await import('../../lib/store/index.ts')
  await openModels(async ({ host, puts, idle }) => {
    const url = [...host.querySelectorAll<HTMLElement>('.setting-row')]
      .find((row) => row.querySelector('.setting-row-label')?.textContent === 'Base URL')!
      .querySelector('input')!
    url.focus()
    url.value = 'https://api.example.com/v1'
    press('Escape')
    expect(store.settingsPage()).toBeNull()
    await idle()
    expect(puts.at(-1)?.providers.first?.baseUrl).toBe('https://api.example.com/v1')
  })
  await openModels(async ({ host, puts, idle }) => {
    const key = host.querySelector<HTMLInputElement>('input[aria-label="API Key"]')!
    key.focus()
    key.value = 'sk-test-typed'
    press('Escape')
    expect(store.settingsPage()).toBeNull()
    await idle()
    expect(puts.at(-1)?.providers.first).toMatchObject({ hasApiKey: true, apiKey: 'sk-test-typed' })
  })
})
