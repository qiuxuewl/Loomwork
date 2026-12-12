/** 覆盖接口改名、名称冲突、默认模型的设置与取消（`DefaultToggle.tsx`）、检测结果显示、Base URL 的官方地址占位符、已登录时云端接口不在本页列出，以及模型库读取失败后的重试（`ModelLibrary.tsx`）。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ProbeResult, ProviderRename, RedactedConfig } from '../../lib/store/index.ts'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  // 组件可能已在其他测试文件导入；新的 document 需要重新注册 Solid 的点击委托。
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
})
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

async function settingsFixture(
  check: (fixture: {
    host: HTMLDivElement
    stored: () => RedactedConfig
    beforeRead: (action: () => void) => void
    idle: () => Promise<void>
  }) => Promise<void>,
  /** `/api/cloud/state` 的答复；缺省时视为未配置云端服务。 */
  cloud: unknown = { state: 'unavailable' },
) {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { writeSession } = await import('../../lib/session.ts')
  const { configBusy, reloadConfig } = await import('./configStore.ts')
  const { ModelSettings } = await import('./ModelSettings.tsx')
  const originalApi = store.client.api
  const provider = {
    kind: 'openai_chat_completions',
    hasApiKey: true,
    models: { chat: {} },
    media: { video: { kind: 'openai_videos' as const } },
  }
  let stored: RedactedConfig = {
    providers: { first: structuredClone(provider), second: structuredClone(provider) },
    active: { provider: 'second', model: 'chat' },
    mediaDefaults: { video: { provider: 'second', model: 'video' } },
    goalEvaluator: { provider: 'second', model: 'chat' },
  }
  let beforeRead: (() => void) | undefined
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models')
      return { providers: [], library: [], media: [], mediaLibrary: [] } as T
    if (path === '/api/cloud/state') return structuredClone(cloud) as T
    // 取回已保存的 key：按接口名给出一个可辨认的值。
    if (path === '/api/config/provider-key') {
      const { provider: asked } = JSON.parse(String(init?.body)) as { provider: string }
      return { apiKey: `sk-saved-${asked}` } as T
    }
    if (init?.method === 'PUT') {
      stored = JSON.parse(String(init.body)).config
      return { ok: true } as T
    }
    const action = beforeRead
    beforeRead = undefined
    action?.()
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
  await store.reloadModelCatalog()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModelSettings />, host)
  try {
    await check({
      host,
      stored: () => stored,
      beforeRead: (action) => {
        beforeRead = action
      },
      idle,
    })
  } finally {
    await idle()
    dispose()
    host.remove()
    store.client.api = originalApi
  }
}

for (const [index, output] of ['chat', 'video'].entries()) {
  test(`点击默认${output}模型后立即切换接口，保存仍指向点击时的接口`, async () => {
    await settingsFixture(async ({ host, stored, idle }) => {
      host.querySelectorAll<HTMLButtonElement>('.model-pick')[index]!.click()
      const second = [...host.querySelectorAll<HTMLButtonElement>('.tab-chip')].find(
        (button) => button.textContent === 'second',
      )!
      second.click()
      await idle()
      const ref = output === 'chat' ? stored().active : stored().mediaDefaults?.video
      expect(ref).toEqual({ provider: 'first', model: output })
    })
  })

  test(`默认${output}模型的按钮显示「默认」，点击取消默认，配置中不再有该默认值`, async () => {
    await settingsFixture(async ({ host, stored, idle }) => {
      const second = [...host.querySelectorAll<HTMLButtonElement>('.tab-chip')].find(
        (button) => button.textContent === 'second',
      )!
      second.click()
      await idle()
      const pick = host.querySelectorAll<HTMLButtonElement>('.model-pick')[index]!
      expect(pick.classList.contains('on')).toBe(true)
      expect(pick.querySelector('.model-pick-state')?.textContent).toBe('默认')
      expect(pick.querySelector('.model-pick-undo')?.textContent).toBe('取消默认')
      pick.click()
      await idle()
      if (output === 'chat') expect(stored().active).toBeUndefined()
      else expect(stored().mediaDefaults).toBeUndefined()
      expect(host.querySelectorAll<HTMLButtonElement>('.model-pick')[index]?.textContent).toBe(
        '设为默认',
      )
    })
  })
}

/** 原始失败形状：新建接口并添加模型后删除该接口，默认对话模型由用户设定的型号变为第一个接口的第一个模型。 */
test('新建接口、添加模型再删除该接口，默认对话与生成模型保持用户设定的值', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    host.querySelector<HTMLButtonElement>('.tab-chip.add')!.click()
    await idle()
    const input = host.querySelector<HTMLInputElement>('.model-row.add input')!
    input.value = 'claude-opus-5-5'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await idle()
    expect(stored().providers.新接口?.models).toEqual({ 'claude-opus-5-5': {} })
    expect(stored().active).toEqual({ provider: 'second', model: 'chat' })

    host.querySelector<HTMLButtonElement>('[aria-label="删除接口 新接口"]')!.click()
    document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')!.click()
    await idle()
    expect(stored().providers.新接口).toBeUndefined()
    expect(stored().active).toEqual({ provider: 'second', model: 'chat' })
    expect(stored().mediaDefaults).toEqual({ video: { provider: 'second', model: 'video' } })
  })
})

test('删除默认模型所在的接口或默认模型本身，默认值与目标评估模型删除，不改用其他模型', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    const tab = (name: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('.tab-chip')].find(
        (button) => button.textContent === name,
      )!
    tab('second').click()
    await idle()
    host.querySelector<HTMLButtonElement>('[aria-label="删除模型 chat"]')!.click()
    // 删除模型先经过确认框，标题写明被删除的模型。
    expect(document.querySelector('.confirm-dialog .confirm-title')?.textContent).toBe(
      '删除模型「chat」？',
    )
    document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')!.click()
    await idle()
    expect(stored().active).toBeUndefined()
    // 评估模型指向被删除的模型时一并删除：保留时保存被拒绝（指向不存在的模型）。
    expect(stored().goalEvaluator).toBeUndefined()

    host.querySelector<HTMLButtonElement>('[aria-label="删除接口 second"]')!.click()
    document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')!.click()
    await idle()
    expect(Object.keys(stored().providers)).toEqual(['first'])
    expect(stored().active).toBeUndefined()
    expect(stored().mediaDefaults).toBeUndefined()
  })
})

/** 原始失败形状：从接口中删除自行添加的型号后，模型库的「自定义」中仍列出它，而模型库没有删除入口。 */
test('删除型号或接口时，一并删除这些型号不再被使用的模型库覆盖', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    const key = 'chat|openai_chat_completions'
    stored().catalog = { [key]: { contextWindow: 1 }, 'video|openai_videos': { contextWindow: 2 } }

    // 另一个接口仍以同一协议使用该型号：覆盖保留。
    host.querySelector<HTMLButtonElement>('[aria-label="删除模型 chat"]')!.click()
    document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')!.click()
    await idle()
    expect(Object.keys(stored().providers.first!.models)).toEqual([])
    expect(Object.keys(stored().catalog ?? {})).toContain(key)

    // 最后一个使用它的接口被删除：覆盖随之删除，其余覆盖不受影响。
    ;[...host.querySelectorAll<HTMLButtonElement>('.tab-chip')]
      .find((button) => button.textContent === 'second')!
      .click()
    await idle()
    host.querySelector<HTMLButtonElement>('[aria-label="删除接口 second"]')!.click()
    document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')!.click()
    await idle()
    expect(Object.keys(stored().providers)).toEqual(['first'])
    expect(Object.keys(stored().catalog ?? {})).toEqual(['video|openai_videos'])
  })
})

test('重名和空名称恢复原名并显示错误，不留下看似已经保存的输入值', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    for (const value of ['second', '   ']) {
      const input = host.querySelector<HTMLInputElement>('.setting-row-control input')!
      input.value = value
      input.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
      await idle()
      expect(input.value).toBe('first')
      expect(host.querySelector('.settings-error')?.textContent).toContain('接口名称')
      expect(Object.keys(stored().providers)).toEqual(['first', 'second'])
    }
  })
})

/** 新建一个只渲染保存状态的挂载点，代表其他设置页（通用、权限）底部的同一组件。 */
async function otherPageStatus() {
  const { render } = await import('solid-js/web')
  const { ConfigStatus } = await import('./ConfigStatus.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ConfigStatus />, host)
  return {
    error: () => host.querySelector('.settings-error')?.textContent ?? null,
    close: () => {
      dispose()
      host.remove()
    },
  }
}

const pickTab = (host: HTMLElement, name: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('.tab-chip')].find((b) => b.textContent === name)!

/**
 * 原始失败形状：名称校验失败后输入框已恢复原名，提示却记在全局的保存失败上，
 * 切换接口、切换到通用或权限页、关闭再打开设置都仍显示，直到之后某次保存成功。
 */
test('名称校验失败的提示只在本页显示，切换接口后清除', async () => {
  await settingsFixture(async ({ host, idle }) => {
    const other = await otherPageStatus()
    try {
      const input = host.querySelector<HTMLInputElement>('.setting-row-control input')!
      input.value = ''
      input.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
      await idle()
      expect(input.value).toBe('first')
      expect(host.querySelector('.settings-error')?.textContent).toBe('接口名称不能为空')
      expect(other.error()).toBeNull()
      pickTab(host, 'second').click()
      await idle()
      expect(host.querySelector('.settings-error')).toBeNull()
    } finally {
      other.close()
    }
  })
})

/** 原始失败形状：「显示」取回失败的提示记在全局的保存失败上，切换到另一个接口后仍显示。 */
test('API Key 取回失败的提示只属于当前接口，切换接口后清除', async () => {
  await settingsFixture(async ({ host, idle }) => {
    const store = await import('../../lib/store/index.ts')
    const served = store.client.api
    store.client.api = async <T,>(path: string, init?: RequestInit) => {
      if (path === '/api/config/provider-key') throw new Error('该接口没有保存 API Key')
      return served<T>(path, init)
    }
    const other = await otherPageStatus()
    try {
      ;[...host.querySelectorAll<HTMLButtonElement>('.key-field button')]
        .find((b) => b.textContent?.trim() === '显示')!
        .click()
      await new Promise((r) => setTimeout(r, 10))
      expect(host.textContent).toContain('该接口没有保存 API Key')
      expect(other.error()).toBeNull()
      pickTab(host, 'second').click()
      await idle()
      expect(host.textContent).not.toContain('该接口没有保存 API Key')
    } finally {
      other.close()
      store.client.api = served
    }
  })
})

/** 使下一次 `PUT /api/config` 以 422 失败。 */
async function refuseNextSave() {
  const store = await import('../../lib/store/index.ts')
  const { ApiError } = await import('../../lib/client.ts')
  const served = store.client.api
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/config' && init?.method === 'PUT') {
      store.client.api = served
      throw new ApiError(422, path, JSON.stringify({ error: '配置不合法' }))
    }
    return served<T>(path, init)
  }
}

/** 原始失败形状：API Key 失焦后输入框立即清空，保存失败时需要重新粘贴。 */
test('API Key 保存失败时保留输入，保存成功后清空', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="API Key"]')!
    await refuseNextSave()
    input().value = 'sk-new'
    input().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await idle()
    expect(stored().providers.first?.apiKey).toBeUndefined()
    expect(input().value).toBe('sk-new')
    input().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await idle()
    expect(stored().providers.first?.apiKey).toBe('sk-new')
    expect(input().value).toBe('')
  })
})

/** 原始失败形状：回车添加模型时不论是否被接受都清空输入框，重复的 id 或保存失败后需要重新输入。 */
test('模型 ID 重复或保存失败时保留输入，添加成功后清空', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    const input = host.querySelector<HTMLInputElement>('.model-row.add input')!
    const enter = async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await idle()
    }
    input.value = 'chat'
    await enter()
    expect(input.value).toBe('chat')
    expect(host.querySelector('.settings-error')?.textContent).toContain('已存在')

    input.value = 'gpt-x'
    await refuseNextSave()
    await enter()
    expect(stored().providers.first?.models['gpt-x']).toBeUndefined()
    expect(input.value).toBe('gpt-x')

    await enter()
    expect(stored().providers.first?.models['gpt-x']).toEqual({})
    expect(input.value).toBe('')
  })
})

test('接口请求头：编辑后保存，解析失败时不提交，清空后提交空对象', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    const area = () =>
      host.querySelector<HTMLTextAreaElement>('textarea[placeholder^="user-agent"]')!
    expect(area().value).toBe('')
    area().value = 'user-agent: codex_cli_rs/0.20.0'
    area().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await idle()
    expect(stored().providers.first?.headers).toEqual({ 'user-agent': 'codex_cli_rs/0.20.0' })
    // 格式错误时不提交，恢复为已保存的内容并显示错误。
    area().value = 'user-agent codex'
    area().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await idle()
    expect(stored().providers.first?.headers).toEqual({ 'user-agent': 'codex_cli_rs/0.20.0' })
    expect(host.querySelector('.settings-error')?.textContent).toContain('冒号')
    // 删除全部行后提交空对象：服务端按清除处理。
    area().value = ''
    area().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await idle()
    expect(stored().providers.first?.headers).toEqual({})
  })
})

/** 原始失败形状：API Key 保存后输入框只显示「已设置」，无法再看到或复制已保存的值。 */
test('已保存的 API Key：点击「显示」取回并可复制，未改动时失焦不保存，隐藏或切换接口后清除', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    const input = () => host.querySelector<HTMLInputElement>('input[aria-label="API Key"]')!
    const button = (label: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('.key-field button')].find(
        (b) => b.textContent?.trim() === label,
      )
    const settle = () => new Promise((r) => setTimeout(r, 0))
    let clipboard = ''
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          clipboard = text
        },
      },
      configurable: true,
    })

    expect([input().type, input().value]).toEqual(['password', ''])
    expect(button('复制')).toBeUndefined()
    button('显示')!.click()
    await settle()
    expect([input().type, input().value]).toEqual(['text', 'sk-saved-first'])

    button('复制')!.click()
    await settle()
    expect(clipboard).toBe('sk-saved-first')
    expect(button('已复制')).toBeDefined()

    // 显示出的原值未改动时失焦不保存：否则每次查看都重写一次配置。
    input().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await idle()
    expect(stored().providers.first?.apiKey).toBeUndefined()
    expect(input().value).toBe('sk-saved-first')

    button('隐藏')!.click()
    expect([input().type, input().value]).toEqual(['password', ''])

    // 显示之后切换到另一个接口：不保留上一个接口的明文。
    button('显示')!.click()
    await settle()
    ;[...host.querySelectorAll<HTMLButtonElement>('.tab-chip')]
      .find((b) => b.textContent === 'second')!
      .click()
    await idle()
    expect([input().type, input().value]).toEqual(['password', ''])

    // 输入新值后失焦即保存，输入框清空。
    input().value = 'sk-new'
    input().dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await idle()
    expect(stored().providers.second?.apiKey).toBe('sk-new')
    expect(input().value).toBe('')
  })
})

/** 原始失败形状：按执行轮数压缩只有全局开关，只想让一个接口提前压缩时，其余接口的会话一并按轮数压缩。 */
test('按执行轮数压缩按接口设置：选定轮数只写入该接口，选「不启用」时删除该字段', async () => {
  await settingsFixture(async ({ host, stored, idle }) => {
    const select = () =>
      host.querySelector<HTMLSelectElement>('select[aria-label="按执行轮数压缩"]')!
    const pick = async (value: string) => {
      select().value = value
      select().dispatchEvent(new Event('change', { bubbles: true }))
      await idle()
    }
    expect(select().value).toBe('')
    const options = [...select().options].map((o) => o.value)
    expect(options.slice(0, 3)).toEqual(['', '20', '30'])
    expect(options.at(-1)).toBe('500')

    await pick('60')
    expect(stored().providers.first?.turnCompactionEvery).toBe(60)
    expect(stored().providers.second?.turnCompactionEvery).toBeUndefined()
    expect(select().value).toBe('60')

    await pick('')
    expect('turnCompactionEvery' in (stored().providers.first ?? {})).toBe(false)
  })
})

test('新增接口前其他窗口占用同名，保留其密钥标记、地址及模型', async () => {
  await settingsFixture(async ({ host, stored, beforeRead, idle }) => {
    const concurrent = {
      kind: 'openai_chat_completions',
      hasApiKey: true,
      baseUrl: 'https://other.example/v1',
      models: { existing: {} },
    }
    beforeRead(() => {
      stored().providers.新接口 = concurrent
    })
    host.querySelector<HTMLButtonElement>('.tab-chip.add')!.click()
    await idle()
    expect(stored().providers.新接口).toEqual(concurrent)
    expect(host.querySelector('.settings-error')?.textContent).toContain('接口名称')
  })
})

test('改名保存前其他窗口占用目标名称，两个接口均保持原配置', async () => {
  await settingsFixture(async ({ host, stored, beforeRead, idle }) => {
    const source = structuredClone(stored().providers.first!)
    const target = {
      kind: 'openai_chat_completions',
      hasApiKey: true,
      models: { existing: {} },
    }
    beforeRead(() => {
      stored().providers.target = target
    })
    const input = host.querySelector<HTMLInputElement>('.setting-row-control input')!
    input.value = 'target'
    input.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    await idle()
    expect(stored().providers.first).toEqual(source)
    expect(stored().providers.target).toEqual(target)
    expect(host.querySelector('.settings-error')?.textContent).toContain('接口名称')
  })
})

test('名称输入框提交改名关系，默认对话、生成模型与目标评估模型同步指向新名称', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { writeSession } = await import('../../lib/session.ts')
  const { configBusy, reloadConfig } = await import('./configStore.ts')
  const { ModelSettings } = await import('./ModelSettings.tsx')
  const originalApi = store.client.api
  let stored: RedactedConfig = {
    providers: {
      main: {
        kind: 'openai_chat_completions',
        hasApiKey: true,
        models: { chat: {} },
        media: { video: { kind: 'openai_videos' } },
      },
    },
    active: { provider: 'main', model: 'chat' },
    mediaDefaults: { video: { provider: 'main', model: 'video' } },
    goalEvaluator: { provider: 'main', model: 'chat' },
  }
  let relation: ProviderRename | undefined
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models')
      return { providers: [], library: [], media: [], mediaLibrary: [] } as T
    if (path === '/api/config' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as {
        config: RedactedConfig
        renameProvider: ProviderRename
      }
      stored = body.config
      relation = body.renameProvider
      return { ok: true } as T
    }
    return {
      config: stored,
      path: '',
      version: 'v',
      notices: [],
      problems: [],
      defaultEnvAllowList: [],
    } as T
  }
  writeSession('qywork.settings.models.library', false)
  writeSession('qywork.settings.models.picked', 'main')
  await reloadConfig()
  await store.reloadModelCatalog()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModelSettings />, host)
  try {
    const input = host.querySelector<HTMLInputElement>('.setting-row-control input')!
    input.value = '即梦'
    input.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
    const deadline = Date.now() + 3000
    while (configBusy() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
    expect(relation).toEqual({ from: 'main', to: '即梦' })
    expect(stored.providers.main).toBeUndefined()
    expect(stored.providers.即梦?.hasApiKey).toBe(true)
    expect(stored.active?.provider).toBe('即梦')
    expect(stored.mediaDefaults?.video?.provider).toBe('即梦')
    expect(stored.goalEvaluator).toEqual({ provider: '即梦', model: 'chat' })
    expect(host.querySelector<HTMLInputElement>('input[type="password"]')?.placeholder).toContain(
      '已设置',
    )
  } finally {
    dispose()
    host.remove()
    store.client.api = originalApi
  }
})

test('已登录云端账号时，云端接口不在接口标签中，默认显示其他接口且编辑入口照常', async () => {
  await settingsFixture(
    async ({ host }) => {
      const tabs = () =>
        [...host.querySelectorAll<HTMLButtonElement>('.tab-chip')].map((b) => b.textContent)
      const deadline = Date.now() + 3000
      while (tabs().includes('first') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      expect(tabs()).not.toContain('first')
      expect(tabs()).toContain('second')
      expect(host.querySelector('.settings-block-head h3')?.textContent).toBe('second')
      expect(host.querySelector('[aria-label="删除接口 second"]')).not.toBeNull()
      const labels = [...host.querySelectorAll('.setting-row-label')].map((l) => l.textContent)
      expect(labels.some((l) => l?.includes('Base URL'))).toBe(true)
    },
    { state: 'signed_in', email: 'me@example.com', credits: 1, provider: 'first' },
  )
})

test('地址占位符显示实际官方地址；混合厂商与未知模型不显示错误的统一默认', async () => {
  const { baseUrlPlaceholder } = await import('./ModelSettings.tsx')
  const deepseek = 'https://api.deepseek.com/v1'
  expect(baseUrlPlaceholder([deepseek, deepseek])).toBe(`留空使用 ${deepseek}`)
  expect(baseUrlPlaceholder([deepseek, 'https://api.xiaomimimo.com/v1'])).toBe(
    '留空按各模型使用官方地址',
  )
  expect(baseUrlPlaceholder([deepseek, undefined])).toBe('请填写接口地址')
  expect(baseUrlPlaceholder([])).toBe('请填写接口地址')
})

test('思考已观察但参数未确认时分别显示；未观察不显示为不支持', async () => {
  const { createSignal } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { ProbeSummary } = await import('./ModelSettings.tsx')
  const initial: ProbeResult = {
    outcome: {
      reachable: true,
      untested: [],
      inconclusive: ['effort'],
      effortSource: 'probe',
      effortLevels: ['low', 'high'],
      thinkingObserved: true,
      probes: [{ name: '非法值对照', ok: false, inconclusive: true, detail: '接口接受了非法档位' }],
    },
    transport: {},
  }
  const [result, setResult] = createSignal(initial)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ProbeSummary result={result()} />, host)
  try {
    expect(host.textContent).toContain('已观察到思考')
    expect(host.textContent).toContain('档位参数未确认')
    expect(host.querySelector('.bad')).toBeNull()
    expect(host.querySelector('[data-tip]')?.getAttribute('data-tip')).toContain(
      '接口接受了非法档位',
    )
    setResult({
      ...initial,
      outcome: { ...initial.outcome, inconclusive: [], thinkingObserved: false },
    })
    expect(host.textContent).toContain('未观察到思考')
    expect(host.textContent).toContain('接口接受：low / high')
    expect(host.textContent).not.toContain('不支持')
    expect(host.textContent).not.toContain('默认思考')
    setResult({
      ...initial,
      outcome: {
        ...initial.outcome,
        reachable: false,
        probes: [{ name: '最小请求', ok: false, detail: '连接超时' }],
      },
    })
    expect(host.querySelector('.bad')?.textContent).toContain('连接失败')
  } finally {
    dispose()
    host.remove()
  }
})

/** 原始失败形状：模型库读取失败后只显示原因，没有重试入口，只能重新打开设置或重新加载整个页面。 */
test('模型库读取失败后显示原因与「重试」，重试成功后显示模型库', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { ApiError } = await import('../../lib/client.ts')
  const { writeSession } = await import('../../lib/session.ts')
  const { reloadConfig } = await import('./configStore.ts')
  const { ModelSettings } = await import('./ModelSettings.tsx')
  const originalApi = store.client.api
  let failing = true
  store.client.api = async <T,>(path: string) => {
    if (path === '/api/models') {
      if (failing) throw new ApiError(500, path, '{"error":"内置模型库损坏"}')
      return { providers: [], library: [], media: [], mediaLibrary: [] } as T
    }
    if (path === '/api/cloud/state') return { state: 'unavailable' } as T
    return {
      config: { providers: {} },
      path: '',
      version: 'v',
      notices: [],
      problems: [],
      defaultEnvAllowList: [],
    } as T
  }
  writeSession('qywork.settings.models.library', true)
  await reloadConfig()
  await store.reloadModelCatalog()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <ModelSettings />, host)
  try {
    const retry = () =>
      [...host.querySelectorAll<HTMLButtonElement>('.lib-state button')].find(
        (b) => b.textContent === '重试',
      )
    expect(host.querySelector('.lib-state')?.textContent).toContain('内置模型库损坏')
    failing = false
    retry()!.click()
    const deadline = Date.now() + 3000
    while (!host.querySelector('.lib-tabs') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10))
    expect(host.querySelector('.lib-state')).toBeNull()
    expect(host.querySelector('.lib-tabs')).not.toBeNull()
  } finally {
    dispose()
    host.remove()
    writeSession('qywork.settings.models.library', false)
    store.client.api = originalApi
  }
})
