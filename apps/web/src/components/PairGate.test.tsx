/**
 * 覆盖 `PairGate.tsx`：未配对时显示配对页，输入配对码后保存设备令牌并刷新；地址带配对码时自动提交并从地址栏清除；
 * 配对码错误时显示原因；配对接口不存在（主监听器）与桌面外壳中不显示。
 *
 * 测试 DOM 在本文件内注册，结束后注销，理由同 `LoadState.test.tsx`。
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input'])
})

let dispose: (() => void) | undefined
let restore: (() => void)[] = []

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  for (const r of restore.reverse()) r()
  restore = []
  localStorage.clear()
  history.replaceState(null, '', '/')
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

/**
 * 挂载配对页。`pair` 应答 POST；`host` 为 GET 的应答，null 表示配对接口不存在（404）。
 * `location.reload` 换为计数：happy-dom 的刷新会发起导航。
 */
async function mount(opts: {
  pair?: (code: string) => { token: string } | Promise<never>
  host?: { name: string } | null
}) {
  const store = await import('../lib/store/index.ts')
  const { ApiError } = await import('../lib/client.ts')
  const original = store.client.api
  const posted: string[] = []
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path: string, init?: RequestInit) => {
    if (path !== '/api/pair') throw new Error(`未替换的接口：${path}`)
    if (init?.method === 'POST') {
      const { code } = JSON.parse(String(init.body)) as { code: string }
      posted.push(code)
      return opts.pair ? opts.pair(code) : { token: 'device-token' }
    }
    if (opts.host === null) throw new ApiError(404, path, '{"message":"接口不存在"}')
    return opts.host ?? { name: 'DESKTOP-1' }
  }
  const reloads: number[] = []
  const reload = Object.getOwnPropertyDescriptor(location, 'reload')
  Object.defineProperty(location, 'reload', {
    value: () => reloads.push(1),
    configurable: true,
  })
  const previousConnection = store.state.connection
  store.setState('connection', 'unauthorized')
  restore.push(() => {
    ;(store.client as unknown as { api: typeof original }).api = original
    if (reload) Object.defineProperty(location, 'reload', reload)
    else Reflect.deleteProperty(location, 'reload')
    store.setState('connection', previousConnection)
  })

  const { render } = await import('solid-js/web')
  const { PairGate } = await import('./PairGate.tsx')
  const el = document.createElement('div')
  document.body.append(el)
  dispose = render(() => <PairGate />, el as unknown as HTMLElement)
  return { el, posted, reloads }
}

test('未配对时显示本机名称与配对码输入框；提交后保存设备令牌并刷新', async () => {
  const { DEVICE_TOKEN_KEY } = await import('../lib/client.ts')
  const { el, posted, reloads } = await mount({})
  await waitFor(
    () => el.querySelector('.pair-gate') !== null,
    () => el.innerHTML,
  )
  expect(el.querySelector('.pair-gate-title')?.textContent).toBe('DESKTOP-1')
  const submit = el.querySelector<HTMLButtonElement>('button[type="submit"]')!
  expect(submit.disabled).toBe(true)

  const input = el.querySelector<HTMLInputElement>('input[aria-label="配对码"]')!
  input.value = '12 34-56'
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await waitFor(
    () => !submit.disabled,
    () => el.innerHTML,
  )
  el.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await waitFor(
    () => reloads.length === 1,
    () => el.innerHTML,
  )
  expect(posted).toEqual(['123456'])
  expect(localStorage.getItem(DEVICE_TOKEN_KEY)).toBe('device-token')
})

test('扫码打开时地址带配对码：自动提交，并从地址栏清除', async () => {
  history.replaceState(null, '', '/#p=654321')
  const { posted, reloads } = await mount({})
  await waitFor(
    () => reloads.length === 1,
    () => JSON.stringify(posted),
  )
  expect(posted).toEqual(['654321'])
  expect(location.hash).toBe('')
})

test('配对码无效时显示原因，不保存令牌、不刷新', async () => {
  const { ApiError, DEVICE_TOKEN_KEY } = await import('../lib/client.ts')
  history.replaceState(null, '', '/#p=000000')
  const { el, reloads } = await mount({
    pair: () => Promise.reject(new ApiError(401, '/api/pair', '{"message":"配对码无效或已过期"}')),
  })
  await waitFor(
    () => el.querySelector('.pair-gate-error')?.textContent === '配对码无效或已过期',
    () => el.innerHTML,
  )
  expect(reloads).toEqual([])
  expect(localStorage.getItem(DEVICE_TOKEN_KEY)).toBeNull()
})

test('配对接口不存在（主监听器）时不显示；桌面外壳中不显示', async () => {
  const { el } = await mount({ host: null })
  await new Promise((r) => setTimeout(r, 20))
  expect(el.querySelector('.pair-gate')).toBeNull()
  dispose?.()
  document.body.replaceChildren()

  const internals = globalThis as Record<string, unknown>
  internals.__TAURI_INTERNALS__ = { metadata: { currentWebview: { label: 'main' } } }
  restore.push(() => Reflect.deleteProperty(internals, '__TAURI_INTERNALS__'))
  const shell = await mount({})
  await new Promise((r) => setTimeout(r, 20))
  expect(shell.el.querySelector('.pair-gate')).toBeNull()
})
