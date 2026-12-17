/**
 * 设置页「MCP」：已连接 / 未连接分组归并、空态展示、删除交互与 OAuth 登录按钮。
 *
 * 覆盖范围：`McpSettings.tsx` 的列表过滤、失败合并、空态判定、删除动作、「登录」「退出登录」的显示条件与动作；
 * `lib/store/shell.ts` 的 `openInBrowser` 在网页中的打开方式。
 *
 * 原始失败形状：全局层配置了一个启动失败的 server，前端 `missing()` 未排除已在 `failures()`
 * 中的项，导致「未连接」下出现一空一错两张同名卡片；同时上方空态框重复渲染「导入」「新增」按钮，
 * 且卡片上没有删除入口。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { McpPayload } from '../../lib/store/index.ts'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

function click(el: HTMLElement) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (el as unknown as { $$click?: (event: MouseEvent) => void }).$$click
  if (delegated) delegated.call(el, event)
  else el.dispatchEvent(event)
}

async function until(ok: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (ok()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return ok()
}

function basePayload(over: Partial<McpPayload> = {}): McpPayload {
  return {
    configPath: '.agents/mcp.json',
    files: [
      { scope: 'project', path: '/ws/.agents/mcp.json' },
      { scope: 'global', path: '/home/.qywork/mcp.json' },
    ],
    servers: [],
    failures: [],
    configured: [],
    error: null,
    login: true,
    ...over,
  }
}

async function mount(
  initial: McpPayload,
  options: {
    initialScope?: 'project' | 'global'
    onDelete?: (path: string) => Promise<{ ok: boolean }>
    onPost?: (path: string) => Promise<unknown>
  } = {},
) {
  const { render } = await import('solid-js/web')
  const { writeSession } = await import('../../lib/session.ts')
  const store = await import('../../lib/store/index.ts')
  const { default: McpSettings } = await import('./McpSettings.tsx')

  sessionStorage.clear()
  writeSession('qywork.settings.mcp.scope', options.initialScope)

  let payload = initial
  const calls: { path: string; method: string }[] = []
  const previousApi = store.client.api
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push({ path, method })
    if (path === '/api/mcp' && method === 'GET') return payload as T
    if (path.startsWith('/api/mcp/') && method === 'DELETE') {
      if (options.onDelete) return (await options.onDelete(path)) as T
      return { ok: true } as T
    }
    if (path.startsWith('/api/mcp/') && method === 'POST' && options.onPost) {
      return (await options.onPost(path)) as T
    }
    throw new Error(`unexpected ${method} ${path}`)
  }

  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <McpSettings />, host as unknown as HTMLElement)
  await until(() => host.querySelector('.scope-tabs') !== null)

  const cards = () =>
    Array.from(host.querySelectorAll<HTMLElement>('.entry-card')).map((el) => ({
      name: el.querySelector('.entry-name')?.textContent ?? '',
      desc: el.querySelector('.entry-desc')?.textContent ?? '',
      extras: Array.from(el.querySelectorAll<HTMLElement>('.entry-extra')).map(
        (e) => e.textContent ?? '',
      ),
      deleteBtn: el.querySelector<HTMLButtonElement>('button[aria-label^="删除 MCP 服务 "]'),
      tag: el.querySelector('.entry-tag')?.textContent ?? null,
      button: (label: string) =>
        Array.from(el.querySelectorAll<HTMLButtonElement>('.entry-actions button')).find(
          (b) => b.textContent === label,
        ) ?? null,
    }))

  const switchTab = (label: '全局' | '项目') => {
    const tab = Array.from(host.querySelectorAll<HTMLButtonElement>('.scope-tab')).find(
      (b) => b.textContent?.trim() === label,
    )
    if (!tab) throw new Error(`missing tab ${label}`)
    click(tab)
  }

  return {
    host,
    calls,
    cards,
    switchTab,
    setPayload: (next: McpPayload) => {
      payload = next
    },
    sections: () =>
      Array.from(host.querySelectorAll<HTMLElement>('.settings-block-head h3')).map(
        (h) => h.textContent ?? '',
      ),
    notices: () =>
      Array.from(host.querySelectorAll<HTMLElement>('.settings-notices')).map(
        (n) => n.textContent ?? '',
      ),
    done: () => {
      dispose()
      host.remove()
      store.client.api = previousApi
      writeSession('qywork.settings.mcp.scope', undefined)
      sessionStorage.clear()
    },
  }
}

test('连接失败的服务只渲染一张卡片，不显示空态框，且可点击删除', async () => {
  const page = await mount(
    basePayload({
      configured: [{ name: 'broken', scope: 'global' }],
      failures: [{ server: 'broken', reason: 'MCP server 退出 code=1: missing API key' }],
    }),
    {
      initialScope: 'global',
      onDelete: async () => {
        page.setPayload(basePayload())
        return { ok: true }
      },
    },
  )
  try {
    expect(page.sections()).toEqual(['未连接'])
    expect(page.host.querySelector('.empty-box')).toBeNull()
    const list = page.cards()
    expect(list).toHaveLength(1)
    expect(list[0]?.name).toBe('broken')
    expect(list[0]?.extras).toEqual(['MCP server 退出 code=1: missing API key'])
    expect(list[0]?.deleteBtn).not.toBeNull()

    click(list[0]?.deleteBtn as HTMLButtonElement)
    // 删除先经过确认框，标题写明被删除的服务；确认之前不发出请求。
    expect(document.querySelector('.confirm-dialog .confirm-title')?.textContent).toBe(
      '删除 MCP 服务「broken」？',
    )
    expect(page.calls.some((c) => c.method === 'DELETE')).toBe(false)
    click(document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')!)
    expect(await until(() => page.cards().length === 0)).toBe(true)
    expect(
      page.calls.some((c) => c.method === 'DELETE' && c.path === '/api/mcp/broken?scope=global'),
    ).toBe(true)
    expect(page.host.querySelector('.empty-box')?.textContent).toContain('暂无服务')
    // 空态框内不重复放置「导入」「新增」按钮。
    expect(page.host.querySelectorAll('.empty-box button')).toHaveLength(0)
  } finally {
    page.done()
  }
})

test('停用与待确认服务各自只显示一张卡片，同名全局已连接服务不遮蔽项目层待确认项', async () => {
  const page = await mount(
    basePayload({
      servers: [
        {
          name: 'demo',
          scope: 'global',
          serverInfo: {},
          protocolVersion: '2025-06-18',
          unsupported: [],
          tools: [{ name: 'ping', description: '' }],
        },
      ],
      configured: [
        { name: 'demo', scope: 'global' },
        { name: 'off', scope: 'global', disabled: true },
        { name: 'demo', scope: 'project', pendingCommand: 'npx demo-mcp' },
      ],
    }),
    { initialScope: 'global' },
  )
  try {
    expect(page.sections()).toEqual(['已连接', '未连接'])
    const globalCards = page.cards()
    expect(globalCards.map((c) => [c.name, c.extras])).toEqual([
      ['demo', ['ping']],
      ['off', ['已停用']],
    ])

    page.switchTab('项目')
    expect(await until(() => page.cards().length === 1)).toBe(true)
    const projectCards = page.cards()
    expect(projectCards[0]?.name).toBe('demo')
    expect(projectCards[0]?.desc).toBe('npx demo-mcp')
    expect(projectCards[0]?.extras).toEqual(['未启用'])
    expect(projectCards[0]?.deleteBtn).not.toBeNull()
  } finally {
    page.done()
  }
})

test('已连接服务的工具重名报错归入对应卡片，与顶层重复的配置文件报错不重复渲染', async () => {
  const page = await mount(
    basePayload({
      servers: [
        {
          name: 'docs',
          scope: 'project',
          serverInfo: {},
          protocolVersion: '2025-06-18',
          unsupported: [],
          tools: [{ name: 'read', description: '' }],
        },
      ],
      configured: [{ name: 'docs', scope: 'project' }],
      failures: [
        { server: 'docs', reason: '工具名冲突：mcp__docs__dup' },
        { server: '.agents/mcp.json', reason: '配置文件解析失败' },
        { server: 'cleanup', reason: '旧连接关闭失败' },
      ],
      error: '配置文件解析失败',
    }),
    { initialScope: 'project' },
  )
  try {
    expect(page.notices()).toEqual(['配置文件解析失败'])
    expect(page.sections()).toEqual(['已连接', '未连接'])
    const list = page.cards()
    expect(list).toHaveLength(2)
    expect(list[0]?.name).toBe('docs')
    expect(list[0]?.extras).toEqual(['read', '工具名冲突：mcp__docs__dup'])
    expect(list[0]?.deleteBtn).not.toBeNull()
    // 无法归属到具体已配置服务的失败照常展示，不提供删除按钮。
    expect(list[1]?.name).toBe('cleanup')
    expect(list[1]?.extras).toEqual(['旧连接关闭失败'])
    expect(list[1]?.deleteBtn).toBeNull()
  } finally {
    page.done()
  }
})

test('删除失败时显示报错且保留原卡片', async () => {
  const page = await mount(
    basePayload({
      configured: [{ name: 'broken', scope: 'global' }],
      failures: [{ server: 'broken', reason: '启动失败' }],
    }),
    {
      initialScope: 'global',
      onDelete: async () => {
        throw new Error('mcp.json 无法解析')
      },
    },
  )
  try {
    click(page.cards()[0]?.deleteBtn as HTMLButtonElement)
    click(document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')!)
    expect(await until(() => page.notices().length === 1)).toBe(true)
    expect(page.notices()[0]).toContain('mcp.json 无法解析')
    expect(page.cards()).toHaveLength(1)
  } finally {
    page.done()
  }
})

/**
 * 原始失败形状：导入后连接失败时，页面底部另显示一句「配置已保存，连接失败：…」；列表重新读取、
 * 该服务之后连接成功，卡片显示已连接，这句仍然显示。连接失败的原因已显示在该服务的卡片上。
 */
test('导入后连接失败的原因只显示在服务卡片上，重新读取后随卡片更新', async () => {
  const g = globalThis as Record<string, unknown>
  const previousShell = g.__TAURI_INTERNALS__
  g.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async (cmd: string) => (cmd === 'pick_files' ? ['D:\\conf\\mcp.json'] : null),
    transformCallback: () => 1,
  }
  const store = await import('../../lib/store/index.ts')
  const page = await mount(basePayload(), { initialScope: 'project' })
  const served = store.client.api
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path.startsWith('/api/mcp/import')) {
      page.setPayload(
        basePayload({
          configured: [{ name: 'docs', scope: 'project' }],
          failures: [{ server: 'docs', reason: '缺少环境变量 DOCS_TOKEN' }],
        }),
      )
      return {
        ok: true,
        names: ['docs'],
        saved: true,
        activation: {
          connected: false,
          failures: [{ server: 'docs', reason: '缺少环境变量 DOCS_TOKEN' }],
        },
      } as T
    }
    return served<T>(path, init)
  }
  try {
    const importButton = Array.from(page.host.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent === '导入',
    )!
    click(importButton)
    expect(
      await until(() => page.cards()[0]?.extras.includes('缺少环境变量 DOCS_TOKEN') === true),
    ).toBe(true)

    page.setPayload(
      basePayload({
        servers: [
          {
            name: 'docs',
            scope: 'project',
            serverInfo: {},
            protocolVersion: '2025-06-18',
            unsupported: [],
            tools: [{ name: 'read', description: '' }],
          },
        ],
        configured: [{ name: 'docs', scope: 'project' }],
      }),
    )
    store.invalidateExtensions()
    expect(await until(() => page.cards()[0]?.extras[0] === 'read')).toBe(true)
    expect(page.host.textContent).not.toContain('缺少环境变量 DOCS_TOKEN')
  } finally {
    store.client.api = served
    page.done()
    g.__TAURI_INTERNALS__ = previousShell
  }
})

/** 网页中的 `window.open`：记录打开的页，返回可导航的页对象。 */
function stubWindowOpen() {
  const opened: { location: { href: string }; opener: unknown; closed: boolean; close(): void }[] =
    []
  const previous = window.open
  window.open = (() => {
    const page = {
      location: { href: '' },
      opener: window as unknown,
      closed: false,
      close() {
        page.closed = true
      },
    }
    opened.push(page)
    return page
  }) as unknown as typeof window.open
  return {
    opened,
    restore: () => {
      window.open = previous
    },
  }
}

/**
 * 原始失败形状：要求 OAuth 登录的 HTTP 服务只显示「MCP server 拒绝鉴权：检查 headers」，没有任何登录入口，
 * 只能手工填写令牌，令牌过期后连接失败。
 */
test('要求登录的服务显示「登录」，点击后在新页中打开授权地址，原因不另显示', async () => {
  const browser = stubWindowOpen()
  let release!: (url: unknown) => void
  const page = await mount(
    basePayload({
      configured: [
        { name: 'docs', scope: 'global' },
        { name: 'plain', scope: 'global' },
      ],
      failures: [
        { server: 'docs', reason: 'MCP server 要求登录（HTTP 401）', login: true },
        { server: 'docs', reason: '工具名冲突：mcp__docs__dup' },
        { server: 'plain', reason: 'MCP server 拒绝鉴权（HTTP 401）：检查 headers' },
      ],
    }),
    {
      initialScope: 'global',
      onPost: () =>
        new Promise((resolve) => {
          release = resolve
        }),
    },
  )
  try {
    const [card, plain] = page.cards()
    expect(card!.extras).toEqual(['工具名冲突：mcp__docs__dup'])
    expect(card!.button('退出登录')).toBeNull()
    // 没有登录标记的鉴权失败（配置了请求头、或服务未给出 Bearer 质询）不提供登录。
    expect(plain?.button('登录')).toBeNull()
    expect(plain?.extras).toEqual(['MCP server 拒绝鉴权（HTTP 401）：检查 headers'])
    click(card!.button('登录')!)
    // 空白页在点击的处理过程中打开，早于授权地址返回：之后再打开会被浏览器拦截。
    expect(browser.opened).toHaveLength(1)
    expect(browser.opened[0]?.opener).toBeNull()
    expect(page.calls).toContainEqual({ path: '/api/mcp/docs/login', method: 'POST' })
    release({ url: 'https://auth.example.com/authorize?state=s' })
    expect(
      await until(
        () => browser.opened[0]?.location.href === 'https://auth.example.com/authorize?state=s',
      ),
    ).toBe(true)
  } finally {
    browser.restore()
    page.done()
  }
})

test('开始登录失败时关闭空白页并显示原因', async () => {
  const browser = stubWindowOpen()
  const page = await mount(
    basePayload({
      configured: [{ name: 'docs', scope: 'global' }],
      failures: [{ server: 'docs', reason: 'MCP server 要求登录（HTTP 401）', login: true }],
    }),
    {
      initialScope: 'global',
      onPost: async () => {
        throw new Error('授权服务不支持动态客户端注册，无法登录')
      },
    },
  )
  try {
    click(page.cards()[0]!.button('登录')!)
    expect(await until(() => page.notices().length === 1)).toBe(true)
    expect(page.notices()[0]).toContain('授权服务不支持动态客户端注册')
    expect(browser.opened[0]?.closed).toBe(true)
  } finally {
    browser.restore()
    page.done()
  }
})

test('经远程访问时不显示「登录」与「退出登录」，原因照常显示', async () => {
  const page = await mount(
    basePayload({
      login: false,
      configured: [
        { name: 'docs', scope: 'global' },
        { name: 'wiki', scope: 'global', signedIn: true },
      ],
      failures: [
        { server: 'docs', reason: 'MCP server 要求登录（HTTP 401）', login: true },
        { server: 'wiki', reason: 'MCP server 内部错误（HTTP 502）' },
      ],
    }),
    { initialScope: 'global' },
  )
  try {
    const [docs, wiki] = page.cards()
    expect(docs?.button('登录')).toBeNull()
    expect(docs?.extras).toEqual(['MCP server 要求登录（HTTP 401）'])
    expect(wiki?.tag).toBe('已登录')
    expect(wiki?.button('退出登录')).toBeNull()
  } finally {
    page.done()
  }
})

test('已登录的服务显示「已登录」与「退出登录」，退出后重新读取', async () => {
  const connected = basePayload({
    servers: [
      {
        name: 'docs',
        scope: 'global',
        serverInfo: {},
        protocolVersion: '2025-06-18',
        unsupported: [],
        tools: [{ name: 'read', description: '' }],
        signedIn: true,
      },
    ],
    configured: [{ name: 'docs', scope: 'global', signedIn: true }],
  })
  const page = await mount(connected, {
    initialScope: 'global',
    onPost: async () => {
      page.setPayload(
        basePayload({
          configured: [{ name: 'docs', scope: 'global' }],
          failures: [{ server: 'docs', reason: 'MCP server 要求登录（HTTP 401）', login: true }],
        }),
      )
      return { ok: true }
    },
  })
  try {
    const card = page.cards()[0]!
    expect(card.tag).toBe('已登录')
    expect(card.button('登录')).toBeNull()
    click(card.button('退出登录')!)
    expect(await until(() => page.cards()[0]?.button('登录') !== null)).toBe(true)
    expect(page.calls).toContainEqual({ path: '/api/mcp/docs/logout', method: 'POST' })
    expect(page.cards()[0]?.tag).toBeNull()
  } finally {
    page.done()
  }
})
