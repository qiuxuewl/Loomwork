/**
 * 覆盖右侧面板放大时的输入区停靠交互。
 *
 * CSS 负责「隐藏位置与浮出方式」，本文件锁定状态边界：空输入默认收起、悬浮时展开并延迟
 * 收起；草稿属于用户未提交的数据，鼠标离开时也不得替用户隐藏。悬停或聚焦而展开的输入区按浮层计数，
 * 内置浏览器的原生子视图据此让位；只因草稿保持展开时不计数。
 *
 * 另锁定主按钮的一条判据：忙态包含运行中的子 agent，此时主按钮仍是停止。
 * 补全菜单以输入框定位，运行位置行的显隐不改变定位基准，选择候选不提交表单。
 * 草稿、待发送附件与异步上传按会话隔离，切回与刷新后均恢复所属会话的内容。
 * 视频附件只在模型既不接受视频也不接受图片时拦截。
 * 补全面板没有可选的候选时回车按正文发送，光标不在末尾时方向键与 Esc 按正文处理；附件上传完成前不发送；斜杠命令未执行时草稿保留；
 * 队列卡片的正文显示，且只列出用户本人的消息（`FollowUpCards.tsx`）；分支菜单的尺寸不随列表返回而变化（`BranchPicker.tsx`）。
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterEach(async () => {
  const store = await import('../lib/store/index.ts')
  const { flushSession } = await import('../lib/session.ts')
  store.setPanelMaximized(false)
  store.setState('context', null)
  // 草稿在挂载之间保留（刷新恢复），每条用例从空输入框开始。
  flushSession()
  sessionStorage.clear()
  document.body.replaceChildren()
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function mountComposer(maximized = true, empty: () => boolean = () => true) {
  const { render } = await import('solid-js/web')
  const { Composer } = await import('./Composer.tsx')
  const store = await import('../lib/store/index.ts')
  store.setPanelMaximized(maximized)
  if (!store.state.activeConversation) store.setState('activeConversation', 'cv_composer')
  // ModelPicker 挂载时会获取一次目录；本测试只测试停靠交互，不应依赖本地服务是否启动。
  const originalApi = store.client.api
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/models') return { providers: [], library: [] } as T
    return originalApi.call(store.client, path, init) as Promise<T>
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <Composer empty={empty()} />, host as unknown as HTMLElement)
  const wrap = host.querySelector('.composer-wrap') as HTMLDivElement
  const reveal = host.querySelector('.composer-reveal') as HTMLButtonElement
  const textarea = host.querySelector('.composer-input') as HTMLTextAreaElement
  return {
    dispose: () => {
      dispose()
      store.client.api = originalApi
    },
    host,
    reveal,
    textarea,
    wrap,
  }
}

function pointer(target: Element, type: 'pointerenter' | 'pointerleave') {
  target.dispatchEvent(new PointerEvent(type, { bubbles: true }))
}

function click(button: HTMLButtonElement) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (button as unknown as { $$click?: (event: MouseEvent) => void }).$$click
  if (delegated) {
    delegated.call(button, event)
    return
  }
  button.dispatchEvent(event)
}

function input(textarea: HTMLTextAreaElement, value: string) {
  textarea.value = value
  const delegated = (
    textarea as unknown as {
      $$input?: (event: Pick<InputEvent, 'currentTarget'>) => void
    }
  ).$$input
  if (delegated) {
    delegated.call(textarea, { currentTarget: textarea })
    return
  }
  textarea.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }))
}

/**
 * 原始失败形状：输入框测量高度前先设为 auto，这次强制布局中输入区变矮、会话流变高，浏览器收紧会话流的
 * 滚动位置；测量后高度复原，会话流尺寸没有净变化，贴底的会话流停在距底部数行处。
 */
test('输入框测量高度期间输入区外框高度不变，测量后解除', async () => {
  const { dispose, host, textarea } = await mountComposer(false)
  try {
    const body = host.querySelector<HTMLElement>('.composer-body')!
    Object.defineProperty(body, 'offsetHeight', { configurable: true, get: () => 96 })
    const measuredWith: string[] = []
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => {
        measuredWith.push(body.style.minHeight)
        return 84
      },
    })
    input(textarea, '第一行\n第二行\n第三行')
    expect(measuredWith).toEqual(['96px'])
    expect(body.style.minHeight).toBe('')
    expect(textarea.style.height).toBe('84px')
  } finally {
    dispose()
  }
})

test('切换会话与项目时草稿各自保留，发送只清空当前会话', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationsBefore = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_draft_a',
    busyConversations: [],
    followUps: [],
    conversations: ['cv_draft_a', 'cv_draft_b'].map((id) => ({
      id,
      provider: 'test',
      model: 'test-model',
    })) as never,
  })
  const { dispose, host, textarea } = await mountComposer(false)
  const beforeSend = store.client.send
  const commands: unknown[] = []
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  try {
    input(textarea, '会话 A 的草稿')
    store.setState('activeConversation', 'cv_draft_b')
    expect(textarea.value).toBe('')
    input(textarea, '会话 B 的草稿')
    store.setState('activeConversation', 'cv_draft_a')
    expect(textarea.value).toBe('会话 A 的草稿')
    store.setState('activeConversation', null)
    expect(textarea.value).toBe('')
    store.setState('activeConversation', 'cv_draft_b')
    expect(textarea.value).toBe('会话 B 的草稿')
    click(host.querySelector('.send-btn') as HTMLButtonElement)
    expect(commands).toContainEqual(
      expect.objectContaining({
        type: 'message.send',
        conversationId: 'cv_draft_b',
        content: '会话 B 的草稿',
      }),
    )
    expect(textarea.value).toBe('')
    store.setState('activeConversation', 'cv_draft_a')
    expect(textarea.value).toBe('会话 A 的草稿')
  } finally {
    store.client.send = beforeSend
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: conversationsBefore,
    })
  }
})

test('触屏上回车不发送：手机键盘没有 Shift，回车用于换行，经发送按钮发送', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationsBefore = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_touch',
    busyConversations: [],
    followUps: [],
    conversations: [{ id: 'cv_touch', provider: 'test', model: 'test-model' }] as never,
  })
  const originalMatch = globalThis.matchMedia
  globalThis.matchMedia = ((query: string) =>
    ({ matches: query === '(pointer: coarse)', media: query }) as MediaQueryList) as never
  const { dispose, textarea } = await mountComposer(false)
  const beforeSend = store.client.send
  const commands: unknown[] = []
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  try {
    input(textarea, '第一行')
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    textarea.dispatchEvent(event)
    expect(commands).toEqual([])
    expect(event.defaultPrevented).toBe(false)
  } finally {
    globalThis.matchMedia = originalMatch
    store.client.send = beforeSend
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: conversationsBefore,
    })
  }
})

test('输入法组合期间与确认选词的回车不发送，组合结束后的回车发送', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationsBefore = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_ime',
    busyConversations: [],
    followUps: [],
    conversations: [{ id: 'cv_ime', provider: 'test', model: 'test-model' }] as never,
  })
  const { dispose, textarea } = await mountComposer(false)
  const beforeSend = store.client.send
  const commands: unknown[] = []
  store.client.send = (command) => {
    commands.push(command)
    return true
  }
  /** 回车的 keydown；`keyCode` 以属性写入：事件构造参数不接受它。 */
  const enter = (init: { isComposing?: boolean; keyCode?: number }) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      isComposing: init.isComposing ?? false,
    })
    if (init.keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: init.keyCode })
    textarea.dispatchEvent(event)
  }
  try {
    input(textarea, '你好')
    enter({ isComposing: true })
    // macOS 的 WebKit：先结束组合，确认选词的 keydown 中 isComposing 为 false、keyCode 为 229。
    enter({ keyCode: 229 })
    expect(commands).toEqual([])
    expect(textarea.value).toBe('你好')
    enter({})
    expect(commands).toContainEqual(
      expect.objectContaining({ type: 'message.send', conversationId: 'cv_ime', content: '你好' }),
    )
  } finally {
    store.client.send = beforeSend
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: conversationsBefore,
    })
  }
})

test('附件上传期间切换会话，完成后只加入原会话草稿', async () => {
  const store = await import('../lib/store/index.ts')
  store.setState('activeConversation', 'cv_upload_a')
  const { dispose, host, textarea } = await mountComposer(false)
  const beforeApi = store.client.api
  let finish!: (value: unknown) => void
  let requestPath = ''
  store.client.api = async <T,>(path: string) => {
    requestPath = path
    return (await new Promise<unknown>((resolve) => {
      finish = resolve
    })) as T
  }
  try {
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', {
      value: { files: [new File(['attachment'], 'a.txt', { type: 'text/plain' })] },
    })
    textarea.dispatchEvent(paste)
    expect(requestPath).toContain('cv_upload_a')
    expect(host.textContent).toContain('上传中 1')
    store.setState('activeConversation', 'cv_upload_b')
    expect(host.textContent).not.toContain('上传中 1')
    finish({
      attachment: { type: 'file', name: 'a.txt', mime: 'text/plain', size: 10, path: 'C:/a.txt' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(host.querySelector('[aria-label="移除 a.txt"]')).toBeNull()
    store.setState('activeConversation', 'cv_upload_a')
    expect(host.querySelector('[aria-label="移除 a.txt"]')).not.toBeNull()
    expect(host.textContent).not.toContain('上传中')
  } finally {
    store.client.api = beforeApi
    dispose()
    store.setState('activeConversation', null)
  }
})

/**
 * 原始失败形状：从文件树把文件拖到输入框上松开没有任何反应。文件树以 HTML5 拖放投递，桌面外壳截获拖放后
 * Windows 上页面不触发 `drop` 事件；输入框也只接收系统拖入的文件。
 */
test('从文件树拖入输入框的文件以绝对路径加入附件，松开时不打开该文件', async () => {
  const store = await import('../lib/store/index.ts')
  const { attachTreeDrag } = await import('./side-panel/tree-drag.ts')
  const previous = store.workspace()
  store.setWorkspace({ id: 'ws_tree_drag', root: 'C:/work', name: 'work' })
  store.setState('activeConversation', 'cv_tree_drag')
  const { dispose, host, wrap } = await mountComposer(false)
  wrap.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 500,
      right: 800,
      bottom: 700,
      x: 0,
      y: 500,
      width: 800,
      height: 200,
    }) as DOMRect
  const row = document.createElement('button')
  document.body.append(row)
  let clicks = 0
  row.addEventListener('click', () => clicks++)
  attachTreeDrag(row, () => ({ path: 'output/成品.pptx', name: '成品.pptx' }))
  const at = (type: string, x: number, y: number) =>
    (type === 'pointerdown' ? row : window).dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        button: 0,
        pointerId: 1,
        pointerType: 'mouse',
        clientX: x,
        clientY: y,
      }),
    )
  try {
    at('pointerdown', 100, 100)
    at('pointermove', 150, 300)
    expect(document.querySelector('.tree-drag-ghost')?.textContent).toBe('成品.pptx')
    at('pointermove', 300, 600)
    expect(wrap.classList.contains('drag-over')).toBe(true)
    at('pointerup', 300, 600)
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(clicks).toBe(0)
    expect(document.querySelector('.tree-drag-ghost')).toBeNull()
    expect(wrap.classList.contains('drag-over')).toBe(false)
    expect(host.querySelector('.attach-chip.file')?.getAttribute('data-tip')).toBe(
      'C:/work/output/成品.pptx',
    )

    // 移动不超过阈值按点击处理，不加入附件。
    at('pointerdown', 100, 100)
    at('pointermove', 102, 101)
    at('pointerup', 102, 101)
    row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(clicks).toBe(1)
    expect(host.querySelectorAll('.attach-chip.file')).toHaveLength(1)
  } finally {
    row.remove()
    dispose()
    store.setWorkspace(previous)
    store.setState('activeConversation', null)
  }
})

test('重新打开技能候选或收到安装事件后重新读取，过期请求不得覆盖新结果', async () => {
  const { dispose, host, textarea } = await mountComposer(false)
  const store = await import('../lib/store/index.ts')
  const api = store.client.api
  let installed = false
  let resolveStale: ((value: unknown) => void) | undefined
  let requests = 0
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path !== '/api/skills') return api.call(store.client, path, init) as Promise<T>
    requests++
    if (requests === 1)
      return new Promise<unknown>((done) => {
        resolveStale = done
      }) as Promise<T>
    return {
      dirs: [],
      skills: installed
        ? [
            {
              name: 'demo',
              description: 'demo skill',
              scope: 'project',
              dir: '/workspace/.agents/skills/demo',
              shadowedBy: null,
            },
          ]
        : [],
    } as T
  }
  try {
    input(textarea, '#')
    await new Promise((done) => setTimeout(done, 0))
    input(textarea, '')
    installed = true
    input(textarea, '#')
    await new Promise((done) => setTimeout(done, 0))
    expect(host.textContent).toContain('demo')
    resolveStale?.({ dirs: [], skills: [] })
    await new Promise((done) => setTimeout(done, 0))
    expect(host.textContent).toContain('demo')
    installed = false
    store.invalidateExtensions()
    await new Promise((done) => setTimeout(done, 0))
    expect(host.querySelector('[role="listbox"]')?.textContent).not.toContain('demo')
    expect(requests).toBe(3)
  } finally {
    store.client.api = api
    dispose()
  }
})

test('补全菜单的定位基准不受运行位置行影响，选择候选不提交', async () => {
  const { createSignal } = await import('solid-js')
  const [empty, setEmpty] = createSignal(true)
  const { dispose, host, textarea } = await mountComposer(false, empty)
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../styles/app/composer.css', import.meta.url), 'utf8')
  document.head.append(style)
  try {
    const form = host.querySelector('form')!
    let submitted = false
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      submitted = true
    })
    for (const isEmpty of [true, false, true]) {
      setEmpty(isEmpty)
      input(textarea, '/')
      const menu = host.querySelector<HTMLElement>('[role="listbox"]')!
      expect(menu).not.toBeNull()
      expect(host.querySelector('.run-context') !== null).toBe(isEmpty)
      expect(window.getComputedStyle(menu).position).toBe('absolute')
      let anchor = menu.parentElement
      while (anchor) {
        const position = window.getComputedStyle(anchor).position
        if (position && position !== 'static') break
        anchor = anchor.parentElement
      }
      expect(anchor).toBe(form)
      const goal = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
        (option) => option.querySelector('code')?.textContent === '/goal',
      )!
      expect(goal.type).toBe('button')
      click(goal)
      expect(textarea.value).toBe('/goal ')
      expect(submitted).toBe(false)
    }
  } finally {
    style.remove()
    dispose()
  }
})

/** 原始失败形状：在补全菜单中选中 /new 即新建会话，用户无法先写下新会话要做的事。 */
test('选中 /new 只填入命令；写下要求后提交，新建会话并把要求作为第一条消息发送', async () => {
  const store = await import('../lib/store/index.ts')
  const conversationsBefore = [...store.state.conversations]
  store.setState({
    activeConversation: 'cv_slash_from',
    busyConversations: [],
    followUps: [],
    conversations: [{ id: 'cv_slash_from', provider: 'test', model: 'test-model' }] as never,
  })
  const { dispose, host, textarea } = await mountComposer(false)
  const mountedApi = store.client.api
  const created: string[] = []
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path === '/api/conversations' && init?.method === 'POST') {
      created.push(path)
      return {
        conversation: { id: 'cv_slash_opened', provider: 'test', model: 'test-model' },
      } as T
    }
    if (path === '/api/models') return mountedApi.call(store.client, path, init) as Promise<T>
    // 切换到新会话后读取其内容的请求不在本用例的范围内：直接失败，由切换会话的处理记录为该会话的错误。
    throw new Error(`本用例未提供 ${path}`)
  }
  const beforeSend = store.client.send
  const commands: { type: string; conversationId?: string; content?: string }[] = []
  store.client.send = (command) => {
    commands.push(command as (typeof commands)[number])
    return true
  }
  try {
    input(textarea, '/')
    const option = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]'),
    ).find((item) => item.querySelector('code')?.textContent === '/new')!
    click(option)
    expect(textarea.value).toBe('/new ')
    await new Promise((done) => setTimeout(done, 0))
    expect(created).toEqual([])

    input(textarea, '/new 排查登录超时')
    click(host.querySelector('.send-btn') as HTMLButtonElement)
    await until(() => commands.some((c) => c.type === 'message.send'), '新会话的第一条消息')
    expect(created).toHaveLength(1)
    expect(commands.filter((c) => c.type === 'message.send')).toEqual([
      expect.objectContaining({ conversationId: 'cv_slash_opened', content: '排查登录超时' }),
    ])
  } finally {
    store.client.send = beforeSend
    dispose()
    store.setState({
      activeConversation: null,
      busyConversations: [],
      followUps: [],
      conversations: conversationsBefore,
    })
  }
})

describe('放大面板中的输入区', () => {
  test('上下文详情不显示计量来源字段', async () => {
    const { dispose, host } = await mountComposer(false)
    try {
      const store = await import('../lib/store/index.ts')
      store.setState('context', {
        tokens: 32_000,
        limit: 200_000,
        percent: 16,
        compactAt: 160_000,
        breakdown: {
          systemPrompt: 1000,
          systemTools: 1000,
          mcpTools: 0,
          memory: 0,
          skills: 0,
          workspaceState: 0,
          historyMessages: 30_000,
          summary: 0,
          executionRecords: 0,
          intermediateContent: 0,
        },
        omitted: { historyOriginal: 0, intermediateOriginal: 0 },
      })
      click(host.querySelector('.ctx-meter') as HTMLButtonElement)

      const dialog = host.querySelector('[aria-label="上下文占用明细"]')
      expect(dialog).not.toBeNull()
      expect(dialog?.textContent).not.toContain('真值投影')
      expect(dialog?.textContent).not.toContain('真值校准')
      expect(dialog?.textContent).not.toContain('实际统计')
      expect(dialog?.textContent).not.toContain('估算统计')
      expect(dialog?.querySelector('.ctx-source')).toBeNull()
    } finally {
      dispose()
    }
  })

  /** 原始失败形状：会话绑定的接口已从配置中删除，读数整体消失，没有任何说明。 */
  test('上下文占用读取失败时读数显示 N/A，悬停提示为服务端原因', async () => {
    const { dispose, host } = await mountComposer(false)
    const store = await import('../lib/store/index.ts')
    try {
      store.setState('context', null)
      store.setState('contextError', '会话绑定的接口或模型已不在配置中')
      const meter = host.querySelector('.ctx-meter')!
      expect(meter.textContent).toBe('N/A')
      expect(meter.getAttribute('data-tip')).toBe('会话绑定的接口或模型已不在配置中')
    } finally {
      store.setState('contextError', null)
      dispose()
    }
  })

  test('空输入默认收起，悬浮时立即展开，离开后延迟收起', async () => {
    const { dispose, reveal, wrap } = await mountComposer()
    try {
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
      expect(reveal.getAttribute('aria-expanded')).toBe('false')

      pointer(wrap, 'pointerenter')
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)
      expect(reveal.getAttribute('aria-expanded')).toBe('true')

      pointer(wrap, 'pointerleave')
      await until(() => !wrap.classList.contains('panel-dock-open'), '鼠标离开后输入区收起')
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
    } finally {
      dispose()
    }
  })

  test('点击触发条后聚焦；已有草稿时鼠标离开仍保持展开', async () => {
    const { dispose, reveal, textarea, wrap } = await mountComposer()
    try {
      const nativeFocus = textarea.focus.bind(textarea)
      let focusCalls = 0
      textarea.focus = (options?: FocusOptions) => {
        focusCalls += 1
        nativeFocus(options)
      }
      click(reveal)
      expect(focusCalls).toBe(1)
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)

      input(textarea, '还没发送的草稿')
      // 收起的延迟由模拟计时器推进。失焦在微任务中处理：先让出一轮事件循环使其完成，
      // 再推进超过延迟，收起的判定随之执行。
      jest.useFakeTimers()
      textarea.blur()
      pointer(wrap, 'pointerleave')
      await new Promise((resolve) => setImmediate(resolve))
      jest.advanceTimersByTime(200)
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)
      expect(reveal.getAttribute('aria-expanded')).toBe('true')
    } finally {
      dispose()
      jest.useRealTimers()
    }
  })

  /**
   * 原始失败形状：面板放大且显示内置浏览器页时，展开的输入区绘制在原生子视图的矩形内，被网页遮挡，
   * 正在输入的内容不可见。
   */
  test('悬停或聚焦而展开时按浮层计数；鼠标离开且失焦后只因草稿保持展开时不计数', async () => {
    const store = await import('../lib/store/index.ts')
    const { dispose, reveal, textarea, wrap } = await mountComposer()
    try {
      expect(store.overlayOpen()).toBe(false)
      pointer(wrap, 'pointerenter')
      expect(store.overlayOpen()).toBe(true)

      click(reveal)
      input(textarea, '还没发送的草稿')
      jest.useFakeTimers()
      textarea.blur()
      pointer(wrap, 'pointerleave')
      await new Promise((resolve) => setImmediate(resolve))
      jest.advanceTimersByTime(200)
      expect(wrap.classList.contains('panel-dock-open')).toBe(true)
      expect(store.overlayOpen()).toBe(false)
    } finally {
      dispose()
      jest.useRealTimers()
    }
    expect(store.overlayOpen()).toBe(false)
  })

  /** 原始失败形状：整页刷新后未发送的草稿与附件丢失。刷新以 `flushSession` 后重新挂载模拟。 */
  test('未发送的草稿与附件在刷新后恢复', async () => {
    const { flushSession } = await import('../lib/session.ts')
    const store = await import('../lib/store/index.ts')
    store.setState('activeConversation', 'cv_refresh_draft')
    const first = await mountComposer(false)
    const beforeApi = store.client.api
    store.client.api = async <T,>() =>
      ({
        attachment: { type: 'file', name: 'a.txt', mime: 'text/plain', size: 1, path: 'C:/a.txt' },
      }) as T
    input(first.textarea, '刷新前的草稿')
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', {
      value: { files: [new File(['a'], 'a.txt', { type: 'text/plain' })] },
    })
    first.textarea.dispatchEvent(paste)
    await new Promise((resolve) => setTimeout(resolve, 0))
    store.client.api = beforeApi
    first.dispose()
    flushSession()
    const second = await mountComposer(false)
    try {
      expect(second.textarea.value).toBe('刷新前的草稿')
      expect(second.host.querySelector('[aria-label="移除 a.txt"]')).not.toBeNull()
      store.setState('activeConversation', 'cv_refresh_other')
      expect(second.textarea.value).toBe('')
      expect(second.host.querySelector('[aria-label="移除 a.txt"]')).toBeNull()
      store.setState('activeConversation', 'cv_refresh_draft')
      expect(second.textarea.value).toBe('刷新前的草稿')
      expect(second.host.querySelector('[aria-label="移除 a.txt"]')).not.toBeNull()
    } finally {
      second.dispose()
      store.setState('activeConversation', null)
    }
  })

  test('普通输入区不预先启用悬浮状态；放大后首帧直接收起，再启用过渡', async () => {
    const { dispose, reveal, wrap } = await mountComposer(false)
    try {
      pointer(wrap, 'pointerenter')
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
      expect(reveal.getAttribute('aria-expanded')).toBe('false')

      const store = await import('../lib/store/index.ts')
      store.setPanelMaximized(true)
      expect(wrap.classList.contains('panel-dock-open')).toBe(false)
      expect(wrap.classList.contains('panel-dock-ready')).toBe(false)

      await until(() => wrap.classList.contains('panel-dock-ready'), '放大后启用过渡')
      expect(wrap.classList.contains('panel-dock-ready')).toBe(true)
    } finally {
      dispose()
    }
  })
})

/**
 * 主按钮的判据是忙态，而忙态包含运行中的子 agent。本轮收尾之后仍有子 agent 在运行时，
 * 该按钮必须仍是停止，否则界面上没有其他入口能停止它们。
 */
describe('仅子 agent 运行中时主按钮仍是停止', () => {
  test('收尾条已位于会话流末尾且输入为空时，按钮是停止', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: 'cv_subagent_only',
      busyConversations: ['cv_subagent_only'],
      lastRunId: 'rn_1',
      followUps: [{ id: 'q_1', content: '顺带看看日志', steer: false }],
    })
    store.openView('cv_subagent_only')
    store.setState('views', 'cv_subagent_only', 'transcript', [
      {
        id: 'run_rn_1',
        kind: 'run',
        text: '',
        run: {
          runId: 'rn_1',
          stopReason: 'completed',
          usage: null,
          startedAt: 1,
          endedAt: 2,
          errorMessage: null,
        },
      },
    ] as never)

    const { dispose, host } = await mountComposer(false)
    try {
      expect(store.runClosed()).toBe(true)
      expect(store.isRunning()).toBe(true)
      expect(host.querySelector('.send-btn')?.getAttribute('aria-label')).toBe('停止')
      // 队列卡片上的按钮与 `sendMessage` 使用同一判据：没有运行中的 run 时显示「发送」；
      // 两处分别判定时，卡片上显示「加入队列」而服务端已立即启动一轮。
      expect(host.querySelector('.followup-act')?.textContent).toBe('发送')
    } finally {
      dispose()
      store.dropView('cv_subagent_only')
      store.setState({
        activeConversation: null,
        busyConversations: [],
        lastRunId: null,
        followUps: [],
      })
    }
  })
})

describe('系统拖入的文件', () => {
  /**
   * 原始失败形状：把文件拖到输入框，期望输入框中出现该文件的路径，实际只成为附件，正文没有变化；
   * 外壳以管理员身份运行时从资源管理器拖入文件，没有任何反应。
   */
  test('路径写入正文而不成为附件；管理员模式下外壳送回的路径走同一处理', async () => {
    const store = await import('../lib/store/index.ts')
    const g = globalThis as Record<string, unknown>
    const callbacks: ((raw: unknown) => void)[] = []
    const listeners = new Map<string, (raw: unknown) => void>()
    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'main' } },
      transformCallback: (cb: (raw: unknown) => void) => callbacks.push(cb) - 1,
      invoke: async (cmd: string, args?: { event?: string; handler?: number }) => {
        if (
          cmd === 'plugin:event|listen' &&
          args?.event !== undefined &&
          args.handler !== undefined
        ) {
          const cb = callbacks[args.handler]
          if (cb) listeners.set(args.event, cb)
        }
        return null
      },
    }
    const realFetch = globalThis.fetch
    store.installShellDrop(window, () => 1)
    store.setState({ activeConversation: 'cv_drop_paths' })
    const { dispose, host, textarea } = await mountComposer(false)
    try {
      await Promise.resolve()
      const drop = (event: string, paths: string[]) => {
        listeners.get(event)?.({ payload: { paths, position: { x: 0, y: 0 } } })
      }
      expect([...listeners.keys()].sort()).toEqual([
        'qywork://file-drop',
        'tauri://drag-drop',
        'tauri://drag-leave',
        'tauri://drag-over',
      ])

      drop('tauri://drag-drop', ['D:\\资料\\需求 文档.md', 'D:\\资料\\图'])
      expect(textarea.value).toBe('"D:\\资料\\需求 文档.md" D:\\资料\\图 ')
      expect(host.querySelectorAll('.attach-row.pending [data-tip]')).toHaveLength(0)

      drop('qywork://file-drop', ['D:\\b.txt'])
      expect(textarea.value).toBe('"D:\\资料\\需求 文档.md" D:\\资料\\图 D:\\b.txt ')

      // 外壳不截获时文件经 HTML5 事件到达输入框：只交给外壳换取路径，输入框为浏览器界面登记的处理不把它作为附件上传。
      const posted: string[] = []
      g.chrome = { webview: { postMessageWithAdditionalObjects: (m: string) => posted.push(m) } }
      const requested: string[] = []
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        requested.push(String(input))
        throw new Error('offline')
      }) as unknown as typeof fetch
      const html5 = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(html5, 'dataTransfer', {
        value: { types: ['Files'], files: [new File(['x'], 'c.txt')] },
      })
      textarea.dispatchEvent(html5)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(html5.defaultPrevented).toBe(true)
      expect(posted.map((m) => JSON.parse(m).type)).toEqual(['qywork-file-drop'])
      expect(requested.filter((url) => url.includes('/api/attachments'))).toEqual([])
      drop('qywork://file-drop', ['D:\\c.txt'])
      expect(textarea.value).toBe('"D:\\资料\\需求 文档.md" D:\\资料\\图 D:\\b.txt D:\\c.txt ')
    } finally {
      globalThis.fetch = realFetch
      delete g.chrome
      dispose()
      delete g.__TAURI_INTERNALS__
      store.setState({ activeConversation: null })
    }
  })
})

describe('撤回后放回输入框的内容', () => {
  /** 原始失败形状：撤回一条带附件的消息，输入框只恢复正文，附件须重新选择。 */
  test('一次性投递的附件并入待发送的附件，投递的信号随即清空', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({ activeConversation: 'cv_seed_files' })
    const { dispose, host } = await mountComposer(false)
    try {
      store.setComposerSeed({
        conversationId: 'cv_seed_files',
        text: '',
        attachments: [
          {
            type: 'file',
            name: '需求.md',
            mime: 'text/markdown',
            size: 0,
            path: 'D:/docs/需求.md',
          },
        ],
      })
      await Promise.resolve()
      const chips = [...host.querySelectorAll('.attach-row.pending .attach-chip.file')]
      expect(chips.map((c) => c.getAttribute('data-tip'))).toEqual(['D:/docs/需求.md'])
      expect(store.composerSeed()).toBeNull()
    } finally {
      dispose()
      store.setState({ activeConversation: null })
    }
  })

  /** 原始失败形状：撤回的请求返回之前切换到另一条会话，放回的正文写入了另一条会话的输入框。 */
  test('投递给另一条会话的内容写入该会话的草稿，当前会话的输入框不变', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({ activeConversation: 'cv_seed_now' })
    const { dispose, textarea } = await mountComposer(false)
    try {
      input(textarea, '当前会话的草稿')
      store.setComposerSeed({
        conversationId: 'cv_seed_left',
        text: '被撤回的正文',
        attachments: [],
      })
      await Promise.resolve()
      expect(textarea.value).toBe('当前会话的草稿')
      store.setState('activeConversation', 'cv_seed_left')
      expect(textarea.value).toBe('被撤回的正文')
    } finally {
      dispose()
      store.setState({ activeConversation: null })
    }
  })
})

describe('队列卡片的删除', () => {
  /** 原始失败形状：点击队列卡片上的删除，排队中的消息立即消失，其正文只保存在队列中，无法取回。 */
  test('先经确认：取消时不发送删除指令，确认后才发送', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: 'cv_queue_drop',
      followUps: [{ id: 'q_1', content: '顺带核对日志', steer: false }],
    })
    store.openView('cv_queue_drop')
    const sent: unknown[] = []
    const originalSend = store.client.send
    store.client.send = ((command: unknown) => {
      sent.push(command)
      return true
    }) as typeof store.client.send
    const { dispose, host } = await mountComposer(false)
    const button = (label: string) =>
      // 确认框挂在 body 上，不在输入区之内。
      [...document.querySelectorAll<HTMLButtonElement>('.confirm-dialog button')].find(
        (b) => b.textContent?.trim() === label,
      )
    try {
      const remove = () => host.querySelector<HTMLButtonElement>('.followup-act.danger')
      remove()?.click()
      expect(host.querySelector('.confirm-dialog')).toBeNull()
      expect(document.querySelector('.confirm-title')?.textContent).toBe(
        '删除排队中的消息「顺带核对日志」？',
      )
      button('取消')?.click()
      expect(document.querySelector('.confirm-dialog')).toBeNull()
      expect(sent).toEqual([])

      remove()?.click()
      button('删除')?.click()
      expect(sent).toEqual([{ type: 'followup.drop', conversationId: 'cv_queue_drop', id: 'q_1' }])
    } finally {
      dispose()
      store.client.send = originalSend
      store.dropView('cv_queue_drop')
      store.setState({ activeConversation: null, followUps: [] })
    }
  })
})

describe('视频附件', () => {
  /**
   * 要防止的形状：模型不接受原生视频时一律拦截，而后端对这种情况会把视频替换为一行说明，
   * 由模型调用 read_file 抽取关键帧读取。模型接受图片时照常发送，图片与视频都不接受时才拦截。
   */
  test('模型接受图片时可发送视频；图片与视频都不接受时拦截并保留附件', async () => {
    const store = await import('../lib/store/index.ts')
    const settings = await import('../lib/store/settings.ts')
    const conversationsBefore = [...store.state.conversations]
    const row = (id: string, vision: boolean) => ({
      id,
      label: id,
      chatToolSchema: 'native',
      effortLevels: [],
      effort: null,
      currency: 'USD',
      vision,
      video: false,
      known: true,
    })
    const beforeApi = store.client.api
    store.client.api = async <T,>(path: string) =>
      (path === '/api/models'
        ? {
            providers: [{ name: 'p', models: [row('frames', true), row('text', false)] }],
            media: [],
            mediaLibrary: [],
            library: [],
          }
        : {
            attachment: {
              type: 'video',
              name: 'a.mp4',
              mime: 'video/mp4',
              size: 1,
              path: 'C:/a.mp4',
            },
          }) as T
    await settings.reloadModelCatalog()
    store.setState({
      activeConversation: 'cv_video',
      busyConversations: [],
      followUps: [],
      conversations: [
        { id: 'cv_video', provider: 'p', model: 'frames' },
        { id: 'cv_video_text', provider: 'p', model: 'text' },
      ] as never,
    })
    const { dispose, host, textarea } = await mountComposer(false)
    const beforeSend = store.client.send
    const commands: { type: string; attachments?: unknown[] }[] = []
    store.client.send = (command) => {
      commands.push(command as never)
      return true
    }
    const attachVideo = async () => {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', {
        value: { files: [new File(['v'], 'a.mp4', { type: 'video/mp4' })] },
      })
      textarea.dispatchEvent(paste)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    try {
      await attachVideo()
      input(textarea, '这是录制好的视频')
      click(host.querySelector('.send-btn') as HTMLButtonElement)
      expect(commands.filter((c) => c.type === 'message.send')).toHaveLength(1)
      expect(commands[0]?.attachments).toHaveLength(1)
      expect(store.state.notice).toBeNull()

      store.setState('activeConversation', 'cv_video_text')
      await attachVideo()
      input(textarea, '这是录制好的视频')
      click(host.querySelector('.send-btn') as HTMLButtonElement)
      expect(commands.filter((c) => c.type === 'message.send')).toHaveLength(1)
      expect(store.state.notice?.reason).toBe('model_without_video')
      expect(host.querySelector('[aria-label="移除 a.mp4"]')).not.toBeNull()
    } finally {
      store.client.send = beforeSend
      store.client.api = beforeApi
      dispose()
      await settings.reloadModelCatalog().catch(() => {})
      store.setState({
        activeConversation: null,
        busyConversations: [],
        followUps: [],
        notice: null,
        conversations: conversationsBefore,
      })
    }
  })
})

/** 回车的 keydown，在输入框上派发；返回事件以便检查是否被拦截。 */
function pressEnter(textarea: HTMLTextAreaElement): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
  textarea.dispatchEvent(event)
  return event
}

describe('正文末尾的 # 与 @', () => {
  /**
   * 原始失败形状：「这段代码用 C#」按回车，有技能时正文被补全为「这段代码用 C#release 」而不发送；
   * 「编号 #1」「联系@」没有匹配的候选时回车没有任何响应。
   */
  test('语言名中的 # 不弹出候选；没有匹配的候选时回车照常发送', async () => {
    const store = await import('../lib/store/index.ts')
    const conversationsBefore = [...store.state.conversations]
    store.setState({
      activeConversation: 'cv_sigil',
      busyConversations: [],
      followUps: [],
      conversations: [{ id: 'cv_sigil', provider: 'test', model: 'test-model' }] as never,
    })
    const { dispose, host, textarea } = await mountComposer(false)
    const mountedApi = store.client.api
    store.client.api = async <T,>(path: string, init?: RequestInit) => {
      if (path === '/api/skills') {
        return {
          dirs: [],
          skills: [
            { name: 'release', description: '发布', scope: 'project', dir: '/w', shadowedBy: null },
          ],
        } as T
      }
      if (path === '/api/team') return { roles: [], error: null } as T
      if (path === '/api/team/cli') return { agents: [] } as T
      if (path === '/api/tools') return { tools: [] } as T
      return mountedApi.call(store.client, path, init) as Promise<T>
    }
    const beforeSend = store.client.send
    const sent: string[] = []
    store.client.send = (command) => {
      if (command.type === 'message.send') sent.push(command.content)
      return true
    }
    const settle = () => new Promise((done) => setTimeout(done, 0))
    try {
      input(textarea, '这段代码用 C#')
      await settle()
      expect(host.querySelector('[role="listbox"]')).toBeNull()
      pressEnter(textarea)
      expect(sent).toEqual(['这段代码用 C#'])

      input(textarea, '编号 #1')
      await settle()
      expect(host.querySelector('[role="listbox"]')?.textContent).toContain('没有匹配的技能')
      expect(pressEnter(textarea).defaultPrevented).toBe(true)
      expect(sent).toEqual(['这段代码用 C#', '编号 #1'])

      input(textarea, '联系@')
      await settle()
      expect(host.querySelector('[role="listbox"]')?.textContent).toContain('没有匹配的调用目标')
      pressEnter(textarea)
      expect(sent).toEqual(['这段代码用 C#', '编号 #1', '联系@'])

      // 有匹配的候选时回车仍选中候选，不发送。
      input(textarea, '请按 #rel')
      await settle()
      pressEnter(textarea)
      expect(textarea.value).toBe('请按 #release ')
      expect(sent).toHaveLength(3)

      /*
       * 原始失败形状：末尾有未完成的引用时，光标移到前一行后方向键仍移动候选游标、不移动光标，
       * Esc 删去末尾的引用。光标不在末尾时这些按键按正文处理。
       */
      input(textarea, '第一行\n请按 #rel')
      await settle()
      textarea.setSelectionRange(1, 1)
      const key = (k: string) => {
        const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })
        textarea.dispatchEvent(event)
        return event
      }
      expect(key('ArrowDown').defaultPrevented).toBe(false)
      expect(key('Escape').defaultPrevented).toBe(false)
      expect(textarea.value).toBe('第一行\n请按 #rel')
      textarea.setSelectionRange(textarea.value.length, textarea.value.length)
      expect(key('ArrowDown').defaultPrevented).toBe(true)
    } finally {
      store.client.send = beforeSend
      store.client.api = mountedApi
      dispose()
      store.setState({
        activeConversation: null,
        busyConversations: [],
        followUps: [],
        conversations: conversationsBefore,
      })
    }
  })
})

describe('上传中的附件', () => {
  /** 原始失败形状：附件上传完成前按回车，消息只带正文发出，附件随后落入已清空的草稿。 */
  test('上传完成前不发送；完成后发送的消息带上该附件', async () => {
    const store = await import('../lib/store/index.ts')
    const conversationsBefore = [...store.state.conversations]
    store.setState({
      activeConversation: 'cv_uploading_send',
      busyConversations: [],
      followUps: [],
      conversations: [{ id: 'cv_uploading_send', provider: 'test', model: 'test-model' }] as never,
    })
    const { dispose, host, textarea } = await mountComposer(false)
    const mountedApi = store.client.api
    let finish!: (value: unknown) => void
    store.client.api = async <T,>(path: string, init?: RequestInit) => {
      if (path.includes('/attachments')) {
        return (await new Promise<unknown>((resolve) => {
          finish = resolve
        })) as T
      }
      return mountedApi.call(store.client, path, init) as Promise<T>
    }
    const beforeSend = store.client.send
    const sent: { content: string; attachments?: unknown[] }[] = []
    store.client.send = (command) => {
      if (command.type === 'message.send') sent.push(command)
      return true
    }
    try {
      const paste = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(paste, 'clipboardData', {
        value: { files: [new File(['png'], 'shot.png', { type: 'image/png' })] },
      })
      textarea.dispatchEvent(paste)
      input(textarea, '看这张图')
      expect(host.textContent).toContain('上传中 1')
      pressEnter(textarea)
      click(host.querySelector('.send-btn') as HTMLButtonElement)
      expect(sent).toEqual([])
      expect((host.querySelector('.send-btn') as HTMLButtonElement).disabled).toBe(true)
      expect(textarea.value).toBe('看这张图')

      finish({
        attachment: {
          type: 'image',
          name: 'shot.png',
          mime: 'image/png',
          size: 3,
          path: 'C:/shot.png',
        },
      })
      await until(() => !host.textContent?.includes('上传中'), '上传完成')
      pressEnter(textarea)
      expect(sent).toEqual([
        expect.objectContaining({
          content: '看这张图',
          attachments: [expect.objectContaining({ path: 'C:/shot.png' })],
        }),
      ])
    } finally {
      store.client.send = beforeSend
      store.client.api = mountedApi
      dispose()
      store.setState({
        activeConversation: null,
        busyConversations: [],
        followUps: [],
        conversations: conversationsBefore,
      })
    }
  })
})

describe('斜杠命令未执行时保留草稿', () => {
  /** 原始失败形状：连接断开时输入「/goal 修复全部测试」按回车，指令未发出而输入框已清空。 */
  test('/goal 与 /compact 的指令未发出时草稿保留，发出后清空', async () => {
    const store = await import('../lib/store/index.ts')
    const conversationsBefore = [...store.state.conversations]
    store.setState({
      activeConversation: 'cv_slash_offline',
      busyConversations: [],
      followUps: [],
      conversations: [{ id: 'cv_slash_offline', provider: 'test', model: 'test-model' }] as never,
    })
    const { dispose, textarea } = await mountComposer(false)
    const beforeSend = store.client.send
    let online = false
    const sent: string[] = []
    store.client.send = (command) => {
      if (!online) return false
      sent.push(command.type)
      return true
    }
    const settle = () => new Promise((done) => setTimeout(done, 0))
    try {
      input(textarea, '/goal 修复全部测试')
      pressEnter(textarea)
      await settle()
      expect(textarea.value).toBe('/goal 修复全部测试')

      input(textarea, '/compact')
      pressEnter(textarea)
      await settle()
      expect(textarea.value).toBe('/compact')

      online = true
      input(textarea, '/goal 修复全部测试')
      pressEnter(textarea)
      await settle()
      expect(sent).toEqual(['goal.set'])
      expect(textarea.value).toBe('')
    } finally {
      store.client.send = beforeSend
      dispose()
      store.setState({
        activeConversation: null,
        busyConversations: [],
        followUps: [],
        conversations: conversationsBefore,
      })
    }
  })
})

describe('队列卡片的正文', () => {
  /** 原始失败形状：「Fix the failing tests」显示为「Fix the failing te t 」，字母 s 被替换为空格。 */
  test('正文原样显示，连续空白合并为一个空格', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: 'cv_queue_label',
      followUps: [
        { id: 'q_s', content: 'Fix the failing tests', steer: false },
        { id: 'q_ws', content: '第一行\n\n  第二行', steer: false },
      ],
    })
    const { dispose, host } = await mountComposer(false)
    try {
      expect([...host.querySelectorAll('.followup-text')].map((n) => n.textContent)).toEqual([
        'Fix the failing tests',
        '第一行 第二行',
      ])
    } finally {
      dispose()
      store.setState({ activeConversation: null, followUps: [] })
    }
  })

  /**
   * 原始失败形状：后台命令结束后，「[后台任务回执] 任务 cmd_85cf777b 已结束：命令执行成功」显示为队列卡片，
   * 带「加入队列」、修改与删除按钮，而该回执随即注入当前一轮。
   */
  test('回执不显示为队列卡片，用户本人的消息照常显示', async () => {
    const store = await import('../lib/store/index.ts')
    store.setState({
      activeConversation: 'cv_queue_receipt',
      followUps: [
        {
          id: 'rc_1',
          content: '[后台任务回执] 任务 cmd_85cf777b 已结束：命令执行成功（退出码 0）',
          steer: true,
          origin: 'command',
        },
        { id: 'q_own', content: '顺带核对日志', steer: false },
        {
          id: 'rc_2',
          content: '[workflow 回执] wf_1 节点 a1 已完成',
          steer: true,
          origin: 'workflow',
        },
      ],
    })
    const { dispose, host } = await mountComposer(false)
    try {
      expect([...host.querySelectorAll('.followup-text')].map((n) => n.textContent)).toEqual([
        '顺带核对日志',
      ])
      store.setState('followUps', (list) => list.filter((f) => f.id !== 'q_own'))
      expect(host.querySelector('.followup-cards')).toBeNull()
    } finally {
      dispose()
      store.setState({ activeConversation: null, followUps: [] })
    }
  })
})

describe('分支菜单', () => {
  /** 原始失败形状：点开时菜单是一个空框，分支列表返回后菜单变高变宽，用户瞄准的位置随之改变。 */
  test('点开后与列表返回后菜单的宽高相同，由样式固定', async () => {
    const store = await import('../lib/store/index.ts')
    const { render } = await import('solid-js/web')
    const { BranchPicker } = await import('./BranchPicker.tsx')
    const style = document.createElement('style')
    style.textContent = readFileSync(new URL('../styles/app/composer.css', import.meta.url), 'utf8')
    document.head.append(style)
    const originalApi = store.client.api
    let reply!: (value: unknown) => void
    store.client.api = async <T,>(path: string) => {
      if (path !== '/api/git/branches') throw new Error(`未预期请求：${path}`)
      return (await new Promise<unknown>((resolve) => {
        reply = resolve
      })) as T
    }
    store.setState('git', { branch: 'main' } as never)
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => <BranchPicker />, host)
    const size = () => {
      const menu = host.querySelector<HTMLElement>('.branch-menu')!
      const css = window.getComputedStyle(menu)
      return { width: css.width, height: css.height }
    }
    try {
      host.querySelector<HTMLButtonElement>('.mode-chip')!.click()
      const before = size()
      expect(before).toEqual({ width: '280px', height: '300px' })
      reply({
        branches: [
          { name: 'main', current: true },
          { name: 'feature/a-very-long-branch-name-for-layout', current: false },
          { name: 'fix/web', current: false },
        ],
      })
      await until(() => host.querySelectorAll('.branch-item').length === 3, '分支列表')
      expect(size()).toEqual(before)
    } finally {
      dispose()
      host.remove()
      style.remove()
      store.client.api = originalApi
      store.setState('git', null)
    }
  })
})

/**
 * `/goal` 的三种写法：带条件设定，`clear` 及其别名清除（不区分大小写），不带参数查看状态。
 * 原始失败形状：`/goal` 只接受条件，不带参数的回车停在「等待参数」，没有查看状态与清除的入口。
 */
test('/goal 带条件设定、clear 与别名清除、不带参数展开状态卡片', async () => {
  const store = await import('../lib/store/index.ts')
  const goal = {
    id: 'gl_composer',
    conversationId: 'cv_goal_cmd',
    objective: '把测试跑绿',
    status: 'active',
    revision: 3,
    blockedCode: null,
    blockedReason: null,
    createdAt: 0,
    updatedAt: 0,
  } as never
  store.setState({
    activeConversation: 'cv_goal_cmd',
    busyConversations: [],
    goal: null,
    notice: null,
  })
  const { dispose, host, textarea } = await mountComposer(false)
  const api = store.client.api
  const send = store.client.send
  const commands: { type: string; objective?: string }[] = []
  store.client.send = (command) => {
    commands.push(command as (typeof commands)[number])
    return true
  }
  // 命令异步执行，同一会话在上一条命令结束之前不执行下一条：每次提交后等待一个周期。
  const submit = async (text: string) => {
    input(textarea, text)
    click(host.querySelector('.send-btn') as HTMLButtonElement)
    await new Promise((done) => setTimeout(done, 0))
  }
  try {
    await submit('/goal 把测试跑绿')
    await submit('/goal STOP')
    await submit('/goal reset')
    expect(commands).toEqual([
      expect.objectContaining({ type: 'goal.set', objective: '把测试跑绿' }),
      expect.objectContaining({ type: 'goal.clear' }),
      expect.objectContaining({ type: 'goal.clear' }),
    ])

    // 没有目标时查看状态：提示，不发送指令。
    await submit('/goal')
    expect(store.state.notice?.message).toBe('该会话没有目标')
    expect(commands).toHaveLength(3)

    store.client.api = async <T,>(path: string, init?: RequestInit) => {
      if (path === '/api/conversations/cv_goal_cmd/goal') {
        const check = (n: number, createdAt: number, reason: string) => ({
          id: `gc_${n}`,
          goalId: 'gl_composer',
          conversationId: 'cv_goal_cmd',
          runId: `rn_${n}`,
          verdict: 'not_met',
          reason,
          provider: 'p',
          model: 'judge',
          inputTokens: 1000,
          outputTokens: 20,
          cachedTokens: null,
          cost: 0,
          currency: 'USD',
          createdAt,
        })
        // 运行开始于 100：之前的一次评估属于上一次运行，不计入。
        return {
          goal,
          checks: [
            check(1, 50, '旧的原因'),
            check(2, 150, '还差两个用例'),
            check(3, 160, '还差一个用例'),
          ],
          runningSince: 100,
        } as T
      }
      return api.call(store.client, path, init) as Promise<T>
    }
    store.setState('goal', goal)
    await submit('/goal')
    await until(() => host.querySelector('.goal-status') !== null, '状态卡片已展开')
    await until(
      () => host.querySelector('.goal-status')?.textContent?.includes('2 次') === true,
      '评估次数只统计本次运行',
    )
    const card = host.querySelector('.goal-status')!.textContent!
    expect(card).toContain('把测试跑绿')
    expect(card).toContain('输入 2,000 · 输出 40')
    expect(card).toContain('还差一个用例')
    expect(textarea.value).toBe('')
  } finally {
    store.client.send = send
    store.client.api = api
    store.setGoalStatusOpen(false)
    dispose()
    store.setState({ activeConversation: null, goal: null, notice: null })
  }
})
