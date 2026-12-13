/**
 * 覆盖 `store/shell.ts`：只有外壳界面窗口按桌面端运行；外壳拖放与从文件树拖出的文件按落点交给命中的接收方，悬停状态广播给全部接收方，注销后不再接收；
 * 落点在 Windows 上按物理像素换算，在 macOS 与 Linux 上按界面缩放的比例换算为 CSS 像素；外壳不截获拖放时，页面把 HTML5 拖放中的文件交给外壳，
 * 外壳送回的路径按页面给出的落点分发，其余落下取消默认处理。
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'

/** 外壳事件桥的桩：记录每个事件的回调，由测试手动触发。 */
const handlers = new Map<string, (raw: unknown) => void>()
const pixelRatioDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'devicePixelRatio')
const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

const setPixelRatio = (value: number) => {
  Object.defineProperty(globalThis, 'devicePixelRatio', { configurable: true, value })
}

/** WebView 的 `navigator.platform`：决定外壳落点的单位。 */
const setPlatform = (platform: string) => {
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform } })
}

beforeAll(() => {
  let next = 0
  const callbacks = new Map<number, (raw: unknown) => void>()
  ;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    transformCallback: (fn: (raw: unknown) => void) => {
      next += 1
      callbacks.set(next, fn)
      return next
    },
    invoke: async (cmd: string, args: { event: string; handler: number }) => {
      if (cmd === 'plugin:event|listen') handlers.set(args.event, callbacks.get(args.handler)!)
    },
  }
})

afterAll(() => {
  delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__
})

afterEach(() => {
  if (pixelRatioDescriptor) {
    Object.defineProperty(globalThis, 'devicePixelRatio', pixelRatioDescriptor)
  } else {
    Reflect.deleteProperty(globalThis, 'devicePixelRatio')
  }
  if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor)
})

const fire = (event: string, payload: unknown) => handlers.get(event)!({ payload })

/**
 * 原始失败形状：内置浏览器的子视图同样被注入 `__TAURI_INTERNALS__`，在其中打开的本界面按桌面端运行，
 * 注册拖放时发出三次 `plugin:event|listen`，均被权限检查拒绝，成为三个未处理的拒绝。
 */
describe('只有外壳界面窗口按桌面端运行', () => {
  test('内置浏览器子视图中不按桌面端运行：不调用任何命令，注册拖放不产生拒绝', async () => {
    const g = globalThis as Record<string, unknown>
    const shell = g.__TAURI_INTERNALS__
    const invoked: string[] = []
    g.__TAURI_INTERNALS__ = {
      metadata: { currentWebview: { label: 'bt_5' } },
      transformCallback: () => 1,
      invoke: async (cmd: string) => {
        invoked.push(cmd)
        throw new Error(`Command ${cmd} not allowed by ACL`)
      },
    }
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => rejections.push(reason)
    process.on('unhandledRejection', onRejection)
    try {
      const { installShellDrop, isDesktopShell, registerDropSink, tauriInvoke } = await import(
        './shell.ts'
      )
      expect(isDesktopShell()).toBe(false)
      await expect(tauriInvoke('remember_workspace')).rejects.toThrow('该功能仅在桌面端可用')
      installShellDrop(new EventTarget() as unknown as Window, () => 1)
      const dispose = registerDropSink({
        hit: () => false,
        over: () => {},
        paths: () => {},
        file: () => {},
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      dispose()
      expect(invoked).toEqual([])
      expect(rejections).toEqual([])

      g.__TAURI_INTERNALS__ = {
        ...(shell as object),
        metadata: { currentWebview: { label: 'pet' } },
      }
      expect(isDesktopShell()).toBe(true)
      g.__TAURI_INTERNALS__ = { ...(shell as object), metadata: undefined }
      expect(isDesktopShell()).toBe(false)
    } finally {
      process.off('unhandledRejection', onRejection)
      g.__TAURI_INTERNALS__ = shell
    }
  })
})

/** 页面窗口的桩：只承载事件监听。 */
const page = new EventTarget()
/** 界面缩放的比例，经 `installShellDrop` 的参数读取。 */
let pageZoom = 1

/**
 * HTML5 拖放事件。`types` 中含 `Files` 即拖动的内容含文件，与浏览器相同。`stopped` 记录是否停止了传播：
 * 派发结束后 DOM 清除停止传播的标记，`cancelBubble` 无法在派发之后读取。
 */
const dragEvent = (
  type: string,
  init: { types: string[]; files?: unknown[]; x?: number; y?: number; target?: object },
) => {
  const e = new Event(type, { cancelable: true })
  let stopped = false
  Object.defineProperties(e, {
    dataTransfer: { value: { types: init.types, files: init.files ?? [], dropEffect: 'none' } },
    clientX: { value: init.x ?? 0 },
    clientY: { value: init.y ?? 0 },
    stopPropagation: {
      value: () => {
        stopped = true
        Event.prototype.stopPropagation.call(e)
      },
    },
    stopped: { get: () => stopped },
    ...(init.target ? { target: { value: init.target } } : {}),
  })
  page.dispatchEvent(e)
  return e as DragEvent & { readonly stopped: boolean }
}

describe('外壳拖放分发', () => {
  beforeAll(async () => {
    const { installShellDrop } = await import('./shell.ts')
    installShellDrop(page as unknown as Window, () => pageZoom)
  })

  test('拖放交给落点所在区域的接收方；悬停状态广播给全部接收方；注销后不再接收', async () => {
    const { registerDropSink } = await import('./shell.ts')
    const got: string[] = []
    const over: string[] = []
    const left = registerDropSink({
      hit: (p) => p.x < 100,
      over: (on) => over.push(`left:${on}`),
      paths: (paths) => got.push(`left:${paths.join(',')}`),
      file: () => {},
    })
    const right = registerDropSink({
      hit: (p) => p.x >= 100,
      over: (on) => over.push(`right:${on}`),
      paths: (paths, pos) => got.push(`right:${paths.join(',')}@${pos.x}`),
      file: () => {},
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    fire('tauri://drag-over', { position: { x: 150, y: 10 } })
    expect(over).toEqual(['left:false', 'right:true'])
    fire('tauri://drag-drop', { paths: ['C:/a.png'], position: { x: 150, y: 10 } })
    expect(got).toEqual(['right:C:/a.png@150'])

    right()
    fire('tauri://drag-drop', { paths: ['C:/b.png'], position: { x: 150, y: 10 } })
    expect(got).toEqual(['right:C:/a.png@150'])
    fire('tauri://drag-drop', { paths: ['C:/c.png'], position: { x: 10, y: 10 } })
    expect(got).toEqual(['right:C:/a.png@150', 'left:C:/c.png'])
    left()
  })

  /**
   * 原始失败形状：外壳以管理员身份运行时从资源管理器拖入文件，输入区没有任何反应。此时外壳不截获拖放，
   * 文件经页面的 HTML5 事件到达，页面无法读取路径，须交给外壳换取。
   */
  test('外壳不截获时：拖动经过时标出接收方，落下的文件交给外壳；外壳送回的路径按页面给出的落点交给接收方', async () => {
    const { registerDropSink } = await import('./shell.ts')
    const g = globalThis as Record<string, unknown>
    const posted: { message: unknown; files: ArrayLike<unknown> }[] = []
    g.chrome = {
      webview: {
        postMessageWithAdditionalObjects: (message: string, files: ArrayLike<unknown>) =>
          posted.push({ message: JSON.parse(message), files }),
      },
    }
    // 送回的落点已是 CSS 像素：Windows 上不再按缩放比例换算。
    setPlatform('Win32')
    setPixelRatio(2)
    const got: string[] = []
    const over: string[] = []
    const composer = registerDropSink({
      hit: (p) => p.y >= 500,
      over: (on) => over.push(`composer:${on}`),
      paths: (paths, pos) => got.push(`composer:${paths.join(',')}@${pos.y}`),
      file: () => {},
    })
    const canvas = registerDropSink({
      hit: (p) => p.y < 100,
      over: () => {},
      paths: (paths) => got.push(`canvas:${paths.join(',')}`),
      file: () => {},
    })
    try {
      const file = { name: 'a.txt' }
      dragEvent('dragenter', { types: ['Files'] })
      const overEvent = dragEvent('dragover', { types: ['Files'], x: 10, y: 600 })
      expect(overEvent.defaultPrevented).toBe(true)
      expect(overEvent.dataTransfer?.dropEffect).toBe('copy')
      expect(over).toEqual(['composer:true'])
      const dropEvent = dragEvent('drop', { types: ['Files'], files: [file], x: 10, y: 600 })
      expect(dropEvent.defaultPrevented).toBe(true)
      // 停止传播：元素上为浏览器界面登记的 `drop`（把文件作为附件上传）不再处理同一次落下。
      expect(dropEvent.stopped).toBe(true)
      expect(over).toEqual(['composer:true', 'composer:false'])
      expect(posted).toEqual([
        { message: { type: 'qywork-file-drop', x: 10, y: 600 }, files: [file] },
      ])
      expect(got).toEqual([])

      fire('qywork://file-drop', { paths: ['C:/a.txt'], position: { x: 10, y: 600 } })
      fire('qywork://file-drop', { paths: ['C:/b.txt'], position: { x: 10, y: 50 } })
      // 落在两个接收方之外：不接收。
      fire('qywork://file-drop', { paths: ['C:/c.txt'], position: { x: 10, y: 300 } })
      expect(got).toEqual(['composer:C:/a.txt@600', 'canvas:C:/b.txt'])
    } finally {
      composer()
      canvas()
      delete g.chrome
    }
  })

  /** WebView2 对拖入的文件与链接的默认处理是在当前页打开它，主窗口的界面随之被替换。 */
  test('拖入的文字落在可编辑元素上交给浏览器处理；其余落下取消默认处理，不含文件时不交给外壳', async () => {
    const g = globalThis as Record<string, unknown>
    const posted: unknown[] = []
    g.chrome = { webview: { postMessageWithAdditionalObjects: (m: unknown) => posted.push(m) } }
    try {
      const link = { types: ['text/uri-list'], target: { tagName: 'DIV' } }
      const overLink = dragEvent('dragover', link)
      expect(overLink.defaultPrevented).toBe(true)
      expect(overLink.dataTransfer?.dropEffect).toBe('none')
      const dropLink = dragEvent('drop', link)
      expect(dropLink.defaultPrevented).toBe(true)
      expect(dropLink.stopped).toBe(false)

      for (const target of [
        { tagName: 'TEXTAREA' },
        { tagName: 'INPUT' },
        { isContentEditable: true },
      ]) {
        const text = { types: ['text/plain'], target }
        expect(dragEvent('dragover', text).defaultPrevented).toBe(false)
        expect(dragEvent('drop', text).defaultPrevented).toBe(false)
      }
      // 文件落在输入框上同样由页面处理，不由浏览器插入。
      const onTextarea = { types: ['Files'], files: [{}], target: { tagName: 'TEXTAREA' } }
      expect(dragEvent('drop', onTextarea).defaultPrevented).toBe(true)
      expect(posted).toHaveLength(1)
      // 内容含文件但列表为空（目录项无法读取等）：不交给外壳。
      expect(dragEvent('drop', { types: ['Files'] }).defaultPrevented).toBe(true)
      expect(posted).toHaveLength(1)
    } finally {
      delete g.chrome
    }
  })

  test('拖动经过子元素时保持悬停状态，离开页面时清除', async () => {
    const { registerDropSink } = await import('./shell.ts')
    let hovered = false
    const unregister = registerDropSink({
      hit: () => true,
      over: (on) => {
        hovered = on
      },
      paths: () => {},
      file: () => {},
    })
    try {
      dragEvent('dragenter', { types: ['Files'] })
      dragEvent('dragover', { types: ['Files'], x: 5, y: 5 })
      expect(hovered).toBe(true)
      // 进入子元素：先 `dragenter` 子元素，再 `dragleave` 父元素。
      dragEvent('dragenter', { types: ['Files'] })
      dragEvent('dragleave', { types: ['Files'] })
      expect(hovered).toBe(true)
      dragEvent('dragleave', { types: ['Files'] })
      expect(hovered).toBe(false)
    } finally {
      unregister()
    }
  })

  test('从文件树拖出的文件交给落点所在区域的接收方，悬停状态与外壳拖放相同；落点处没有接收方时返回 false', async () => {
    const { dropFile, hoverDropSinks, registerDropSink } = await import('./shell.ts')
    const got: string[] = []
    const over: string[] = []
    const left = registerDropSink({
      hit: (p) => p.x < 100,
      over: (on) => over.push(`left:${on}`),
      paths: () => {},
      file: (path) => got.push(`left:${path}`),
    })
    const right = registerDropSink({
      hit: (p) => p.x >= 100 && p.x < 200,
      over: (on) => over.push(`right:${on}`),
      paths: () => {},
      file: (path, pos) => got.push(`right:${path}@${pos.x}`),
    })
    hoverDropSinks({ x: 150, y: 10 })
    expect(over).toEqual(['left:false', 'right:true'])
    over.length = 0
    expect(dropFile('docs/a.md', { x: 150, y: 10 })).toBe(true)
    expect(got).toEqual(['right:docs/a.md@150'])
    expect(over).toEqual(['left:false', 'right:false'])
    expect(dropFile('docs/b.md', { x: 500, y: 10 })).toBe(false)
    expect(got).toEqual(['right:docs/a.md@150'])
    left()
    right()
  })

  test.each([1, 1.25, 1.5, 2])(
    'Windows 上缩放为 %s 时，输入框与画布按 CSS 坐标接收拖放',
    async (scale) => {
      const { registerDropSink } = await import('./shell.ts')
      setPlatform('Win32')
      setPixelRatio(scale)
      const received: { target: string; paths: string[]; pos: { x: number; y: number } }[] = []
      const hovered = new Set<string>()
      const regions = [
        { target: 'composer', left: 200, top: 600, right: 900, bottom: 750 },
        { target: 'canvas', left: 950, top: 100, right: 1250, bottom: 750 },
      ]
      const unregister = regions.map((r) =>
        registerDropSink({
          hit: (p) => p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom,
          over: (on) => {
            if (on) hovered.add(r.target)
            else hovered.delete(r.target)
          },
          paths: (paths, pos) => received.push({ target: r.target, paths, pos }),
          file: () => {},
        }),
      )
      try {
        for (const { target, x, y } of [
          { target: 'composer', x: 500, y: 675 },
          { target: 'canvas', x: 1100, y: 400 },
        ]) {
          const position = { x: x * scale, y: y * scale }
          const paths = [`C:/${target}.png`]
          fire('tauri://drag-over', { position })
          expect([...hovered]).toEqual([target])
          fire('tauri://drag-drop', { paths, position })
          expect(received.at(-1)).toEqual({ target, paths, pos: { x, y } })
          expect(hovered.size).toBe(0)
        }
        expect(received).toHaveLength(2)
        fire('tauri://drag-drop', {
          paths: ['C:/outside.png'],
          position: { x: 925 * scale, y: 675 * scale },
        })
        expect(received).toHaveLength(2)
      } finally {
        for (const dispose of unregister) dispose()
      }
    },
  )

  /** `devicePixelRatio` 已含界面缩放的比例，不再除以界面缩放的比例。 */
  test('Windows 上跨屏或页面缩放变化后，悬停与松开使用各自事件发生时的缩放比例', async () => {
    const { registerDropSink } = await import('./shell.ts')
    setPlatform('Win32')
    setPixelRatio(1)
    pageZoom = 2
    const received: { x: number; y: number }[] = []
    let hovered = false
    const unregister = registerDropSink({
      hit: (p) => p.x >= 200 && p.x <= 900 && p.y >= 600 && p.y <= 750,
      over: (on) => {
        hovered = on
      },
      paths: (_paths, pos) => received.push(pos),
      file: () => {},
    })
    try {
      setPixelRatio(1.25)
      fire('tauri://drag-over', { position: { x: 625, y: 843.75 } })
      expect(hovered).toBe(true)
      setPixelRatio(2)
      fire('tauri://drag-drop', { paths: ['C:/a.png'], position: { x: 1000, y: 1350 } })
      expect(received).toEqual([{ x: 500, y: 675 }])
      expect(hovered).toBe(false)
      setPixelRatio(1)
      fire('tauri://drag-over', { position: { x: 500, y: 675 } })
      expect(hovered).toBe(true)
      fire('tauri://drag-leave', {})
      expect(hovered).toBe(false)
      fire('tauri://drag-drop', { paths: ['C:/missing-position.png'] })
      expect(received).toHaveLength(1)
    } finally {
      pageZoom = 1
      unregister()
    }
  })

  /**
   * 原始失败形状：Retina 屏上落点按物理像素再除以 2，拖到输入框与画布上的文件全部落空。
   * 界面缩放后视图坐标是 CSS 像素乘以缩放比例：不换算时 150% 下拖到输入框的文件落到右下方的区域之外。
   */
  test.each([
    ['MacIntel', 1],
    ['Linux x86_64', 1],
    ['MacIntel', 1.5],
    ['Linux x86_64', 2],
  ])(
    '平台为 %s、界面缩放为 %p 时落点按缩放比例换算，屏幕缩放为 2 时输入框与画布接收拖放',
    async (platform, zoom) => {
      const { registerDropSink } = await import('./shell.ts')
      setPlatform(platform)
      setPixelRatio(2)
      pageZoom = zoom
      const received: { target: string; pos: { x: number; y: number } }[] = []
      const regions = [
        { target: 'composer', left: 200, top: 600, right: 900, bottom: 750 },
        { target: 'canvas', left: 950, top: 100, right: 1250, bottom: 750 },
      ]
      const unregister = regions.map((r) =>
        registerDropSink({
          hit: (p) => p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom,
          over: () => {},
          paths: (_paths, pos) => received.push({ target: r.target, pos }),
          file: () => {},
        }),
      )
      try {
        fire('tauri://drag-drop', {
          paths: ['/Users/a/a.png'],
          position: { x: 500 * zoom, y: 675 * zoom },
        })
        fire('tauri://drag-drop', {
          paths: ['/Users/a/b.png'],
          position: { x: 1100 * zoom, y: 400 * zoom },
        })
        expect(received).toEqual([
          { target: 'composer', pos: { x: 500, y: 675 } },
          { target: 'canvas', pos: { x: 1100, y: 400 } },
        ])
      } finally {
        pageZoom = 1
        for (const dispose of unregister) dispose()
      }
    },
  )
})
