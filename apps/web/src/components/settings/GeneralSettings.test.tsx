/**
 * 通用设置：新对话默认权限（配置读取、即时保存、连续切换、失败回滚，不修改当前会话）；
 * 上下文压缩（三档自动压缩比例滑块与闲时自动压缩开关）；目标评估模型的选择与取消；
 * 主题三项始终可选，选择后提交到电脑上的界面偏好；「个性化」一行打开个性化弹窗（颜色选择可选空值，修改后保存，恢复默认需确认）；
 * 个性化弹窗中选择图片后界面与服务端一致（`PersonalizationDialog.tsx`）；运行环境一行在安装窗口打开期间与关闭后的显示。
 */
import { afterAll, beforeAll, beforeEach, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { DEFAULT_PERSONALIZATION } from '@qywork/core'
import type { ConfigPayload, RedactedConfig } from '../../lib/store/index.ts'

let store: typeof import('../../lib/store/index.ts')
let configStore: typeof import('./configStore.ts')
let originalApi: typeof store.client.api
let originalSend: typeof store.client.send
let stored: RedactedConfig
let failNext = false
let pendingSave: Promise<void> | undefined
let commands: unknown[] = []
let personalCalls: string[] = []
/** 为真时保存个性化（PUT）失败。 */
let failPersonal = false
let preferenceCalls: unknown[] = []

const payload = (): ConfigPayload => ({
  path: 'config.json',
  config: structuredClone(stored),
  version: 'test',
  notices: [],
  problems: [],
  defaultEnvAllowList: [],
})

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input'])
  store = await import('../../lib/store/index.ts')
  configStore = await import('./configStore.ts')
  originalApi = store.client.api
  originalSend = store.client.send
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/models')
      return { providers: [], media: [], mediaLibrary: [], library: [] } as T
    if (path === '/api/pairing') return { available: false, enabled: false, tunnel: null } as T
    // 「远程访问」一节在本机界面中显示（`LanSettings.tsx`），关闭状态。
    if (path === '/api/lan') {
      return {
        enabled: false,
        port: 7718,
        listening: false,
        error: null,
        addresses: [],
        address: null,
        externalUrl: null,
        url: null,
        code: null,
        devices: [],
      } as T
    }
    // 「运行环境」一节在页面显示时获取检测结果（`environmentStore.ts`）。
    if (path === '/api/host/environment') return { environment: [] } as T
    if (path === '/api/preferences') {
      const patch = init?.method === 'PUT' ? JSON.parse(String(init.body)) : {}
      if (init?.method === 'PUT') preferenceCalls.push(patch)
      return {
        preferences: { theme: 'system', fontScale: 1, followUpMode: 'queue', ...patch },
        updatedAt: 1,
      } as T
    }
    if (path === '/api/personalization') {
      personalCalls.push(init?.method ?? 'GET')
      if (init?.method === 'PUT' && failPersonal) throw new Error('磁盘空间不足')
      const body = init?.method === 'PUT' ? JSON.parse(String(init.body)) : DEFAULT_PERSONALIZATION
      return { personalization: body, updatedAt: 1 } as T
    }
    if (path !== '/api/config') throw new Error(`unexpected ${path}`)
    if (init?.method === 'PUT') {
      const waiting = pendingSave
      pendingSave = undefined
      if (waiting) await waiting
      if (failNext) {
        failNext = false
        throw new Error('无法保存默认权限')
      }
      stored = JSON.parse(String(init.body)).config
      return { ok: true } as T
    }
    return payload() as T
  }
})

beforeEach(async () => {
  stored = {
    mode: 'auto',
    providers: { existing: { kind: 'openai_chat_completions', hasApiKey: true, models: {} } },
    updates: { autoCheck: false, autoDownload: true },
  }
  failNext = false
  pendingSave = undefined
  commands = []
  await configStore.reloadConfig()
})

afterAll(async () => {
  store.client.api = originalApi
  store.client.send = originalSend
  await GlobalRegistrator.unregister()
})

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('等待设置保存超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

async function mount() {
  const { render } = await import('solid-js/web')
  const { GeneralSettings } = await import('./GeneralSettings.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <GeneralSettings />, host)
  const buttons = [
    ...host.querySelectorAll<HTMLButtonElement>('[aria-label="新对话默认权限"] button'),
  ]
  const select = (label: string) => buttons.find((button) => button.textContent === label)!.click()
  const selected = () =>
    buttons.find((button) => button.getAttribute('aria-pressed') === 'true')?.textContent
  return {
    host,
    select,
    selected,
    close: () => {
      dispose()
      host.remove()
    },
  }
}

test('默认权限即时保存，重新读取后保持选项，不发送当前会话权限指令', async () => {
  const ui = await mount()
  const unchanged = structuredClone(stored)
  try {
    expect(ui.selected()).toBe('自动审批')
    ui.select('完全访问')
    expect(ui.selected()).toBe('完全访问')
    await until(() => !configStore.configBusy())
    expect(stored).toEqual({ ...unchanged, mode: 'full' })
    await configStore.reloadConfig()
    expect(ui.selected()).toBe('完全访问')
    expect(commands).toEqual([])
  } finally {
    ui.close()
  }
})

test('连续切换时保留最后选择，保存失败时回滚并显示错误', async () => {
  const ui = await mount()
  try {
    const gate = Promise.withResolvers<void>()
    pendingSave = gate.promise
    ui.select('完全访问')
    ui.select('自动审批')
    expect(ui.selected()).toBe('自动审批')
    gate.resolve()
    await until(() => !configStore.configBusy())
    expect(stored.mode).toBe('auto')
    expect(ui.selected()).toBe('自动审批')
    failNext = true
    ui.select('完全访问')
    await until(() => !configStore.configBusy())
    expect(stored.mode).toBe('auto')
    expect(ui.selected()).toBe('自动审批')
    expect(ui.host.querySelector('.settings-error')?.textContent).toContain('无法保存默认权限')
    ui.select('完全访问')
    await until(() => !configStore.configBusy())
    expect(stored.mode).toBe('full')
    expect(ui.host.querySelector('.settings-error')).toBeNull()
  } finally {
    ui.close()
  }
})

/** 选择目标评估模型写入 `goalEvaluator`；改回「与会话相同」时删除该字段，不写入空值。 */
test('目标评估模型：列出全部对话模型，选择后写入，改回与会话相同时删除该字段', async () => {
  stored = {
    ...stored,
    providers: {
      main: {
        kind: 'openai_chat_completions',
        hasApiKey: true,
        models: { 'big/one': {}, small: {} },
      },
    },
  }
  await configStore.reloadConfig()
  const ui = await mount()
  try {
    const select = [...ui.host.querySelectorAll('select')].find((el) =>
      el.closest('.setting-row')?.textContent?.includes('评估模型'),
    )!
    expect([...select.options].map((o) => o.textContent)).toEqual([
      '与会话相同',
      'main / big/one',
      'main / small',
    ])
    select.value = select.options[1]!.value
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await until(() => !configStore.configBusy())
    expect(stored.goalEvaluator).toEqual({ provider: 'main', model: 'big/one' })

    select.value = ''
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await until(() => !configStore.configBusy())
    expect('goalEvaluator' in stored).toBe(false)
  } finally {
    ui.close()
  }
})

test('上下文压缩：三档自动压缩比例滑块与闲时自动压缩开关位于通用页，拖动中只更新读数，松开后写入', async () => {
  stored = {
    ...stored,
    compactPercent: { small: 70 },
  }
  await configStore.reloadConfig()
  let puts = 0
  const api = store.client.api
  store.client.api = (async (path: string, init?: RequestInit) => {
    if (path === '/api/config' && init?.method === 'PUT') puts++
    return api(path, init)
  }) as typeof api
  const ui = await mount()
  const sliderOf = (tier: string) =>
    ui.host.querySelector<HTMLInputElement>(
      `input[type="range"][aria-label="自动压缩比例 · ${tier}"]`,
    )
  const slide = (input: HTMLInputElement, type: 'input' | 'change', value: number) => {
    input.value = String(value)
    input.dispatchEvent(new Event(type, { bubbles: true }))
  }
  try {
    const heads = [...ui.host.querySelectorAll('.settings-block-head')].map((el) =>
      el.textContent?.trim(),
    )
    expect(heads.indexOf('上下文压缩')).toBeGreaterThan(heads.indexOf('偏好'))
    expect(heads.indexOf('上下文压缩')).toBeLessThan(heads.indexOf('运行环境'))

    const ranges = ['1M', '500K', '256K'].map((label) => {
      const input = sliderOf(label)!
      return [label, input.min, input.max, input.step, input.value]
    })
    expect(ranges).toEqual([
      ['1M', '30', '80', '5', '40'],
      ['500K', '30', '80', '5', '80'],
      ['256K', '60', '80', '5', '70'],
    ])

    const large = sliderOf('1M')!
    const readout = () => large.parentElement?.querySelector('.personal-slider-value')?.textContent
    slide(large, 'input', 60)
    slide(large, 'input', 50)
    expect(readout()).toBe('50%')
    expect(puts).toBe(0)

    slide(large, 'change', 50)
    expect(configStore.config()?.compactPercent).toEqual({ small: 70, large: 50 })
    await until(() => puts === 1 && !configStore.configBusy())
    expect(stored.compactPercent).toEqual({ small: 70, large: 50 })
    expect(readout()).toBe('50%')

    const idleSwitch = ui.host.querySelector<HTMLInputElement>(
      'input[role="switch"][aria-label="闲时自动压缩"]',
    )
    expect(idleSwitch).not.toBeNull()
    expect(idleSwitch!.checked).toBe(false)
    idleSwitch!.checked = true
    idleSwitch!.dispatchEvent(new Event('change', { bubbles: true }))
    await until(() => puts === 2 && !configStore.configBusy())
    expect(stored.idleCompaction).toBe(true)
    idleSwitch!.checked = false
    idleSwitch!.dispatchEvent(new Event('change', { bubbles: true }))
    await until(() => puts === 3 && !configStore.configBusy())
    expect(stored.idleCompaction).toBe(false)

    const idleTokens = ui.host.querySelector<HTMLInputElement>(
      'input[type="range"][aria-label="闲时压缩触发阈值"]',
    )!
    expect([idleTokens.min, idleTokens.max, idleTokens.step, idleTokens.value]).toEqual([
      '100000',
      '800000',
      '50000',
      '200000',
    ])
    const idleReadout = () =>
      idleTokens.parentElement?.querySelector('.personal-slider-value')?.textContent
    expect(idleReadout()).toBe('200K')
    slide(idleTokens, 'input', 300_000)
    expect(idleReadout()).toBe('300K')
    expect(puts).toBe(3)
    slide(idleTokens, 'change', 300_000)
    expect(configStore.config()?.idleCompactionMinTokens).toBe(300_000)
    await until(() => puts === 4 && !configStore.configBusy())
    expect(stored.idleCompactionMinTokens).toBe(300_000)
    expect(idleReadout()).toBe('300K')

    // 按执行轮数压缩按接口设置，不在本页。
    expect(ui.host.querySelector('[aria-label="按执行轮数压缩"]')).toBeNull()
    expect(ui.host.querySelector('[aria-label="压缩间隔轮数"]')).toBeNull()
  } finally {
    ui.close()
    store.client.api = api
  }
})

test('主题三项始终可选，个性化不影响主题的选中项；选择后提交到电脑上', async () => {
  preferenceCalls = []
  store.paintPersonalization({
    personalization: { ...DEFAULT_PERSONALIZATION, accent: '#7c3aed' },
    imageUrl: null,
  })
  const view = await mount()
  try {
    const themes = [...view.host.querySelectorAll<HTMLButtonElement>('.seg-item')].filter((b) =>
      ['跟随系统', '浅色', '深色'].includes(b.textContent ?? ''),
    )
    themes.find((b) => b.textContent === '浅色')!.click()
    expect(store.theme()).toBe('light')
    expect(themes.find((b) => b.textContent === '浅色')!.classList.contains('active')).toBe(true)
    expect(store.paintedPersonalization()?.personalization.accent).toBe('#7c3aed')
    await until(() => preferenceCalls.length === 1)
    expect(preferenceCalls).toEqual([{ theme: 'light' }])
  } finally {
    store.editPreferences({ theme: 'system' })
    await until(() => preferenceCalls.length === 2)
    store.paintPersonalization(null)
    view.close()
  }
})

test('个性化一行打开弹窗：雾面可选颜色与「无」，修改后保存，恢复默认需确认', async () => {
  personalCalls = []
  const view = await mount()
  try {
    const row = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent === '默认',
    )!
    row.click()
    await until(() => view.host.querySelector('dialog.personal-dialog') !== null)
    const dialog = view.host.querySelector('dialog.personal-dialog')!
    const labels = [...dialog.querySelectorAll('.setting-row-label')].map((l) => l.textContent)
    expect(labels).toEqual(['背景', '颜色', '雾面', '界面不透明度', '强调色', '流动色'])
    expect(dialog.textContent).not.toContain('模式')

    const fog = dialog.querySelector<HTMLButtonElement>('button[aria-label="雾面颜色"]')!
    expect(fog.querySelector('.color-swatch.empty')).not.toBeNull()
    // 面板打开时，弹窗的关闭请求（Escape）只关闭面板，弹窗保留。
    fog.click()
    expect(dialog.querySelector('.color-panel')).not.toBeNull()
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(dialog.querySelector('.color-panel')).toBeNull()
    expect(view.host.querySelector('dialog.personal-dialog')).not.toBeNull()
    await new Promise((r) => setTimeout(r, 0))
    fog.click()
    const panel = dialog.querySelector('.color-panel')!
    expect(panel.textContent).toContain('无')
    panel.querySelector<HTMLButtonElement>('button[aria-label="#3b82f6"]')!.click()
    // 从背景不可见改为设置雾面：不透明度同一次降为 85%，浓度与速度两行出现。
    expect(store.currentPersonalization().fog).toEqual({
      color: '#3b82f6',
      density: 0.5,
      speed: 0.4,
    })
    expect(store.currentPersonalization().opacity).toBe(0.85)
    expect([...dialog.querySelectorAll('.setting-row-label')].map((l) => l.textContent)).toContain(
      '浓度',
    )
    await until(() => personalCalls.includes('PUT'))

    ;[...dialog.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === '恢复默认')!
      .click()
    await until(() => dialog.querySelector('dialog.personal-reset-dialog') !== null)
    const confirm = dialog.querySelector('dialog.personal-reset-dialog')!
    ;[...confirm.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === '恢复默认')!
      .click()
    await until(() => personalCalls.includes('DELETE'))
    expect(store.currentPersonalization()).toEqual(DEFAULT_PERSONALIZATION)

    ;[...dialog.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === '完成')!
      .click()
    await until(() => view.host.querySelector('dialog.personal-dialog') === null)
  } finally {
    store.paintPersonalization(null)
    view.close()
  }
})

/** 原始失败形状：修改后立即点「完成」，停顿后的保存在弹窗关闭之后失败，界面上没有任何提示。 */
test('个性化弹窗关闭之后保存失败：「个性化」一行下显示失败原因', async () => {
  personalCalls = []
  failPersonal = true
  const view = await mount()
  try {
    ;[...view.host.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === '默认')!
      .click()
    await until(() => view.host.querySelector('dialog.personal-dialog') !== null)
    const dialog = view.host.querySelector('dialog.personal-dialog')!
    const slider = dialog.querySelector<HTMLInputElement>('input[aria-label="界面不透明度"]')!
    slider.value = '0.8'
    slider.dispatchEvent(new Event('input', { bubbles: true }))
    ;[...dialog.querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.textContent === '完成')!
      .click()
    await until(() => view.host.querySelector('dialog.personal-dialog') === null)
    expect(personalCalls).not.toContain('PUT')
    await until(() => view.host.querySelector('.settings-error') !== null)
    expect(view.host.querySelector('.settings-error')?.textContent).toBe('磁盘空间不足')
  } finally {
    failPersonal = false
    store.paintPersonalization(null)
    const { setPersonalizationError } = await import(
      '../../lib/store/appearance/personalization.ts'
    )
    setPersonalizationError(null)
    view.close()
  }
})

/**
 * 原始失败形状：点击安装后按钮仍在，再次点击打开第二个安装窗口；窗口中安装结束后界面不更新。
 * 安装窗口打开期间该行显示「安装中」、没有按钮；窗口关闭后不重新打开本页即显示结果。
 */
test('安装窗口打开期间不提供安装按钮，窗口关闭后自动显示结果', async () => {
  let open = false
  let path: string | null = null
  const installs: string[] = []
  const api = store.client.api
  store.client.api = (async (p: string, init?: RequestInit) => {
    if (p === '/api/host/install') {
      installs.push(JSON.parse(String(init?.body)).id)
      open = true
      return { started: true, note: '安装窗口已打开。安装完成后重新打开本页即显示结果。' }
    }
    if (p !== '/api/host/environment') return api(p, init)
    const row = { id: 'ripgrep', label: 'ripgrep', path, required: false, hint: '较慢。' }
    return {
      environment: [
        { ...row, canInstall: !open && path === null, ...(open ? { installing: true } : {}) },
      ],
    }
  }) as typeof api
  const settle = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setImmediate(r))
    return check()
  }
  const ui = await mount()
  const button = () => [...ui.host.querySelectorAll('button')].find((b) => b.textContent === '安装')
  const text = (s: string) => () => ui.host.textContent?.includes(s) ?? false
  jest.useFakeTimers()
  try {
    expect(await settle(() => button() !== undefined)).toBe(true)
    button()?.click()
    expect(await settle(text('ripgrep · 安装中'))).toBe(true)
    expect(button()).toBeUndefined()
    expect(installs).toEqual(['ripgrep'])

    open = false
    path = 'C:\\tools\\rg.exe'
    jest.advanceTimersByTime(3000)
    expect(await settle(text('ripgrep · 已安装'))).toBe(true)
  } finally {
    jest.useRealTimers()
    ui.close()
    store.client.api = api
  }
})

/**
 * 原始失败形状：选择图片后服务端保存了 85% 的不透明度，界面仍为 100%，图片被骨架遮住，刷新后才显示。
 * 服务端先广播 `personalization.changed` 再返回响应；广播触发的读取晚于后续预览到达时覆盖预览。
 */
test('从背景不可见改为图片：只发一次请求，变更广播触发的读取到达后界面与服务端一致', async () => {
  const { revealBackdrop } = await import('@qywork/core')
  const { setPersonalizationChange } = await import('../../lib/store/appearance/personalization.ts')
  const { render } = await import('solid-js/web')
  const { PersonalizationDialog } = await import('./PersonalizationDialog.tsx')
  let server = DEFAULT_PERSONALIZATION
  let seq = 100
  const requests: string[] = []
  const api = store.client.api
  store.client.api = (async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    requests.push(`${method} ${path.split('?')[0]}`)
    if (path.startsWith('/api/personalization/image')) {
      server = revealBackdrop(server, {
        ...server,
        background: { kind: 'image', file: 'bg.png', fit: 'cover', dim: 0.2, blur: 0 },
      })
    } else if (method === 'PUT') server = JSON.parse(String(init?.body))
    if (method === 'PUT') {
      setPersonalizationChange(++seq)
      await new Promise((r) => setTimeout(r, 1))
      return { personalization: server, updatedAt: seq }
    }
    const snapshot = server
    await new Promise((r) => setTimeout(r, 20))
    return { personalization: snapshot, updatedAt: seq }
  }) as typeof api
  store.paintPersonalization({ personalization: DEFAULT_PERSONALIZATION, imageUrl: null })
  const stop = store.observePersonalization()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <PersonalizationDialog onClose={() => {}} />, host)
  /*
   * 桩的响应延迟与编辑停顿后的保存都由假计时器推进，共推进 400ms，超过保存的停顿：
   * 期间到期的保存都已发出。每推进一段让出一轮事件循环，使到期的响应处理完毕。
   */
  jest.useFakeTimers()
  try {
    const input = host.querySelector<HTMLInputElement>('input.personal-file')!
    const file = new File([new Uint8Array([1, 2, 3])], 'bg.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { value: [file], configurable: true })
    input.dispatchEvent(new Event('change'))
    await until(() => requests.includes('GET /api/personalization'))
    for (let elapsed = 0; elapsed < 400; elapsed += 10) {
      jest.advanceTimersByTime(10)
      await new Promise((r) => setImmediate(r))
    }
    expect(requests).toEqual(['PUT /api/personalization/image', 'GET /api/personalization'])
    expect(server.opacity).toBe(0.85)
    expect(store.currentPersonalization()).toEqual(server)
  } finally {
    jest.useRealTimers()
    dispose()
    host.remove()
    stop()
    store.client.api = api
    store.paintPersonalization(null)
  }
})
