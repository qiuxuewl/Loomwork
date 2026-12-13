/**
 * 覆盖 `LanSettings.tsx`：开关与能力边界的说明；开启后的访问地址、端口、外部地址；配对码与二维码（内容为访问地址加配对码）；
 * 配对完成后收起配对码并列出设备；吊销；监听失败的原因。
 *
 * 测试 DOM 在本文件内注册，结束后注销，理由同 `LoadState.test.tsx`。
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { LanSnapshot } from './LanSettings.tsx'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
})

let dispose: (() => void) | undefined
let restoreApi: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  restoreApi?.()
  restoreApi = undefined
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

const base: LanSnapshot = {
  enabled: false,
  port: 7718,
  listening: false,
  error: null,
  addresses: [{ name: 'WLAN', address: '192.168.1.23' }],
  address: '192.168.1.23',
  externalUrl: null,
  url: 'http://192.168.1.23:7718',
  code: null,
  devices: [],
}

const on: LanSnapshot = { ...base, enabled: true, listening: true }

/** 以 `respond` 应答 `/api/lan` 下的请求，记录每次请求的方法、路径与请求体。 */
async function mount(respond: (method: string, path: string, body: unknown) => LanSnapshot) {
  const store = await import('../../lib/store/index.ts')
  const original = store.client.api
  const calls: { method: string; path: string; body: unknown }[] = []
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, path, body })
    return respond(method, path, body)
  }
  restoreApi = () => {
    ;(store.client as unknown as { api: typeof original }).api = original
  }
  const { render } = await import('solid-js/web')
  const { LanSettings } = await import('./LanSettings.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <LanSettings pollMs={10} />, host as unknown as HTMLElement)
  await waitFor(
    () => host.querySelector('input[role="switch"]') !== null,
    () => host.innerHTML,
  )
  return { host, calls }
}

const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)

test('关闭时只有开关与能力边界；开启后显示访问地址、端口、外部地址与配对入口', async () => {
  let current = base
  const { host, calls } = await mount((method, _path, body) => {
    if (method === 'PUT')
      current = { ...current, ...(body as Partial<LanSnapshot>), listening: true }
    return current
  })
  expect(host.textContent).toContain('局域网内以 HTTP 明文传输')
  expect(host.textContent).toContain('已配对的设备具备与本机界面相同的全部能力')
  expect(host.textContent).toContain('防火墙')
  expect(host.textContent).not.toContain('访问地址')

  const box = host.querySelector<HTMLInputElement>('input[role="switch"]')!
  box.checked = true
  box.dispatchEvent(new Event('change', { bubbles: true }))
  await waitFor(
    () => host.textContent?.includes('访问地址') ?? false,
    () => host.innerHTML,
  )
  expect(calls.at(-1)).toEqual({ method: 'PUT', path: '/api/lan', body: { enabled: true } })
  expect(host.querySelector('code')?.textContent).toBe('http://192.168.1.23:7718')
  expect(host.querySelector<HTMLInputElement>('input[aria-label="端口"]')?.value).toBe('7718')
  expect(host.querySelector('input[aria-label="外部地址"]')).not.toBeNull()
  expect(button(host, '生成配对码')?.disabled).toBe(false)
})

test('生成配对码后显示码与二维码，二维码内容为外部地址加配对码；配对完成后收起配对码并列出设备', async () => {
  const { qrImage } = await import('./LanSettings.tsx')
  const external: LanSnapshot = {
    ...on,
    externalUrl: 'https://qy.example.com',
    url: 'https://qy.example.com',
  }
  const withCode: LanSnapshot = {
    ...external,
    code: {
      code: '482913',
      expiresAt: Date.now() + 300_000,
      url: 'https://qy.example.com/#p=482913',
    },
  }
  const paired: LanSnapshot = {
    ...external,
    devices: [{ id: 'd1', name: 'iPhone · Safari', pairedAt: Date.now(), lastSeenAt: null }],
  }
  let issued = false
  let reads = 0
  const { host } = await mount((method, path) => {
    if (method === 'POST' && path === '/api/lan/code') {
      issued = true
      return withCode
    }
    if (!issued) return external
    reads += 1
    return reads < 3 ? withCode : paired
  })
  expect(host.querySelector('code')?.textContent).toBe('https://qy.example.com')
  button(host, '生成配对码')?.click()
  await waitFor(
    () => host.querySelector('.lan-code-digits') !== null,
    () => host.innerHTML,
  )
  expect(host.querySelector('.lan-code-digits')?.textContent).toBe('482913')
  expect(host.querySelector<HTMLImageElement>('.lan-qr img')?.getAttribute('src')).toBe(
    qrImage('https://qy.example.com/#p=482913'),
  )
  expect(host.textContent).toMatch(/剩余 [45]:\d\d/)

  await waitFor(
    () => host.querySelector('.lan-code-digits') === null,
    () => host.innerHTML,
  )
  expect(host.textContent).toContain('iPhone · Safari')
  expect(host.textContent).toContain('最近访问 无')
})

test('吊销设备：发出 DELETE 并按返回的清单显示', async () => {
  const listed: LanSnapshot = {
    ...on,
    devices: [
      { id: 'd1', name: 'iPhone · Safari', pairedAt: 1, lastSeenAt: 2 },
      { id: 'd2', name: 'Android · Chrome', pairedAt: 1, lastSeenAt: null },
    ],
  }
  let current = listed
  const { host, calls } = await mount((method) => {
    if (method === 'DELETE') current = { ...listed, devices: listed.devices.slice(1) }
    return current
  })
  button(host, '吊销')?.click()
  await waitFor(
    () => !(host.textContent?.includes('iPhone · Safari') ?? true),
    () => host.innerHTML,
  )
  expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/lan/devices/d1' })
  expect(host.textContent).toContain('Android · Chrome')
})

test('有多个本机地址时以下拉框选择，选择写入设置；监听失败的原因显示在本节', async () => {
  const two: LanSnapshot = {
    ...on,
    listening: false,
    error: '端口 7718 已被占用',
    addresses: [
      { name: 'WLAN', address: '192.168.1.23' },
      { name: 'VMware Network Adapter VMnet8', address: '192.168.137.1' },
    ],
  }
  const { host, calls } = await mount(() => two)
  expect(host.querySelector('.settings-error')?.textContent).toBe('端口 7718 已被占用')
  expect(button(host, '生成配对码')?.disabled).toBe(true)
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="访问地址"]')!
  expect([...select.options].map((o) => o.textContent)).toEqual([
    'http://192.168.1.23:7718（WLAN）',
    'http://192.168.137.1:7718（VMware Network Adapter VMnet8）',
  ])
  select.value = '192.168.137.1'
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await waitFor(
    () => calls.some((c) => c.method === 'PUT'),
    () => JSON.stringify(calls),
  )
  expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({ address: '192.168.137.1' })
})
