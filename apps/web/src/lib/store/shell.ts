/**
 * 桌面外壳的调用桥：`__TAURI_INTERNALS__` 的唯一封装。
 *
 * 本模块不得 import 本包内的任何模块，必须是叶子模块：`ui.ts`、`settings.ts` 与 `actions.ts`
 * 都依赖它，它再依赖本包内的模块会形成引用环，环上的模块会取得尚未初始化的导出。
 */

/**
 * 仅桌面外壳具备的能力：系统目录选择器、窗口控制。
 *
 * 切换项目不在此列：服务端同时服务多个项目，切换项目只需更换 `?ws=`
 * 参数，浏览器与手机上同样可以切换。此处只有选择本机目录需要外壳：
 * 它是系统对话框，Web 端无法调用。
 *
 * 判据是当前 WebView 的标签属于外壳的界面窗口（`SHELL_WEBVIEWS`），不是 `__TAURI_INTERNALS__` 是否存在：
 * 外壳向它创建的每个 WebView 注入该对象，包括内置浏览器打开的外部网页；那些 WebView 没有任何命令权限，
 * 在其中打开的本界面（如远程访问的页面）按桌面端运行时，每次调用都被权限检查拒绝。
 */
export function isDesktopShell(): boolean {
  const label = internals()?.metadata?.currentWebview?.label
  return label !== undefined && SHELL_WEBVIEWS.has(label)
}

/**
 * 外壳界面窗口的 WebView 标签，与 `apps/desktop/src-tauri/capabilities/` 中授权的 `webviews` 一致：
 * 主窗口与桌面宠物的两个窗口。新增授权的界面窗口时两处一并修改。
 */
const SHELL_WEBVIEWS: ReadonlySet<string> = new Set(['main', 'pet', 'pet-box'])

interface TauriInternals {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>
  /** 将 JS 回调转换为 Rust 侧可以通过 emit 回调的数字句柄。 */
  transformCallback(cb: (payload: unknown) => void, once?: boolean): number
  /** 外壳在创建 WebView 时注入。 */
  metadata?: { currentWebview?: { label?: string } }
}

function internals(): TauriInternals | undefined {
  return (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ as TauriInternals | undefined
}

export function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const api = internals()
  if (!api || !isDesktopShell()) return Promise.reject(new Error('该功能仅在桌面端可用'))
  return api.invoke(cmd, args) as Promise<T>
}

/**
 * 在系统浏览器中打开 `pending` 给出的地址。桌面外壳经 `open_external` 交给系统的默认浏览器（只接受 http 与 https）。
 * 网页中在调用时同步打开一个空白页，取得地址后再导航：取得地址需要一次请求，此后再调用 `window.open` 时
 * 已超出点击的激活时限，浏览器拦截该弹出窗口。空白页的 `opener` 置空，授权页无法访问本页。
 */
export async function openInBrowser(pending: Promise<string>): Promise<void> {
  if (isDesktopShell()) {
    await tauriInvoke('open_external', { url: await pending })
    return
  }
  const page = window.open('', '_blank')
  if (!page) {
    await pending.catch(() => {})
    throw new Error('浏览器拦截了弹出窗口')
  }
  page.opener = null
  try {
    page.location.href = await pending
  } catch (error) {
    page.close()
    throw error
  }
}

/**
 * 订阅一个 Rust 侧 emit 的事件。
 *
 * 经由 `plugin:event|listen` 内部通道，而不是引入 `@tauri-apps/api`：
 * 前端代码由桌面与手机共用，引入只有桌面可用的包会使手机端的构建
 * 包含一段永不执行的代码（与 `lib.rs` 中窗口命令的理由相同）。
 *
 * 不提供退订：现有调用方都是订阅一次并持续到进程结束的常驻订阅，
 * 提供无人调用的退订接口等于声明它应配对使用。需要时再添加。
 */
export function tauriListen<T>(event: string, handler: (payload: T) => void): Promise<void> {
  const api = internals()
  if (!api || !isDesktopShell()) return Promise.reject(new Error('该功能仅在桌面端可用'))
  const id = api.transformCallback((raw) => handler((raw as { payload: T }).payload))
  return api.invoke('plugin:event|listen', {
    event,
    target: { kind: 'Any' },
    handler: id,
  }) as Promise<void>
}

/**
 * 向指定窗口发送一个事件。主窗口向桌面宠物窗口推送状态、宠物窗口回传操作都经由此处。
 * 理由同 `tauriListen`：经内部通道，不引入 `@tauri-apps/api`。
 */
export function tauriEmitTo(label: string, event: string, payload: unknown): Promise<void> {
  const api = internals()
  if (!api || !isDesktopShell()) return Promise.reject(new Error('该功能仅在桌面端可用'))
  return api.invoke('plugin:event|emit_to', {
    target: { kind: 'WebviewWindow', label },
    event,
    payload,
  }) as Promise<void>
}

/**
 * 拖放的接收方（输入区、画布区）：按落点交给命中测试为真的接收方。三个来源：
 *
 * - 系统拖入的文件，由外壳截获：Tauri 的 `drag_drop_handler_enabled` 默认为真，外壳 emit 的载荷中是绝对路径。
 *   截获时页面的 HTML5 拖放事件不触发，页面内部的 HTML5 拖放同样不触发 `drop`。
 * - 系统拖入的文件，由 WebView2 交给页面：Windows 上外壳以管理员身份运行时关闭截获
 *   （`apps/desktop/src-tauri/src/file_drop.rs`），拖放经页面的 HTML5 事件到达。页面无法读取文件的绝对路径，
 *   落下时把文件交给外壳，外壳以 `FILE_DROP_EVENT` 送回路径。
 * - 从文件树拖出的工作区文件：由文件树以指针事件实现（`side-panel/tree-drag.ts`），经 `hoverDropSinks` 与 `dropFile` 投递。
 *   不要改用 HTML5 拖放：外壳截获拖放时它不触发 `drop`。
 *
 * 监听由 `installShellDrop` 在启动时注册一次：`tauriListen` 不提供退订。接收方挂载时登记、卸载时注销；
 * 监听持续接收事件，没有接收方时丢弃。
 */
export interface DropSink {
  /** 坐标统一为 CSS 像素，与 `getBoundingClientRect()`、画布定位使用同一坐标系。 */
  hit(pos: { x: number; y: number }): boolean
  over(on: boolean): void
  /** 系统拖入的文件，绝对路径。 */
  paths(paths: string[], pos: { x: number; y: number }): void
  /** 从文件树拖入的文件，工作区相对路径。 */
  file(path: string, pos: { x: number; y: number }): void
}

const dropSinks = new Set<DropSink>()
let dropWired = false

/** 拖动经过 `pos` 时各接收方的悬停状态；`null` 表示拖动结束或离开窗口。 */
export function hoverDropSinks(pos: { x: number; y: number } | null): void {
  for (const sink of dropSinks) sink.over(!!pos && sink.hit(pos))
}

/** 把从文件树拖出的文件交给落点处的接收方；落点处没有接收方时返回 false。 */
export function dropFile(path: string, pos: { x: number; y: number }): boolean {
  hoverDropSinks(null)
  const target = [...dropSinks].find((sink) => sink.hit(pos))
  target?.file(path, pos)
  return !!target
}

export function registerDropSink(sink: DropSink): () => void {
  dropSinks.add(sink)
  return () => {
    dropSinks.delete(sink)
  }
}

/** 把系统拖入的文件交给落点（CSS 像素）处的接收方；落点处没有接收方时不接收。 */
function dropPaths(paths: string[] | undefined, pos: { x: number; y: number } | undefined): void {
  hoverDropSinks(null)
  if (!pos) return
  const target = [...dropSinks].find((sink) => sink.hit(pos))
  target?.paths(paths ?? [], pos)
}

/**
 * 外壳给出的落点单位随平台不同，事件类型虽标注为物理像素：Windows 上是客户区的物理像素，
 * macOS 与 Linux 上是视图坐标，即 CSS 像素乘以界面缩放的比例（`zoom`，见 `appearance/zoom.ts`）。
 * 不要在后两者上除以 `devicePixelRatio`：Retina 屏上比例为 2，落点坐标减半，落到输入区与画布之外。
 * Windows 上每次事件读取当前的 `devicePixelRatio`，它含显示缩放与界面缩放，适配跨屏移动与缩放变化。
 */
function dropClientPosition(position: { x: number; y: number } | undefined, zoom: number) {
  if (!position) return
  const physical = /^Win/.test(globalThis.navigator?.platform ?? '')
  const scale = physical ? (globalThis.devicePixelRatio ?? 1) : zoom
  return { x: position.x / scale, y: position.y / scale }
}

/**
 * 外壳送回页面所交文件的路径时发出的事件，名称与外壳 `file_drop.rs` 的 `DROP_EVENT` 一致。
 * 落点是页面传入文件时给出的 CSS 像素，原样送回。
 */
const FILE_DROP_EVENT = 'qywork://file-drop'
/** 页面向外壳传入拖入的文件时消息的 `type`，与外壳 `file_drop.rs` 的 `DROP_MESSAGE` 一致。 */
const FILE_DROP_MESSAGE = 'qywork-file-drop'

/** WebView2 向页面提供的宿主通道；其他内核中不存在。 */
interface WebViewHost {
  /**
   * `message` 必须是字符串：外壳中先登记的 Tauri 处理遇到非字符串消息时返回错误，其后登记的拖放处理不再被调用。
   * 字符串消息同时被 Tauri 按命令调用解析，解析失败时页面控制台记录一条错误。
   */
  postMessageWithAdditionalObjects(message: string, objects: ArrayLike<File>): void
}

function webViewHost(): WebViewHost | undefined {
  return (globalThis as { chrome?: { webview?: WebViewHost } }).chrome?.webview
}

function carriesFiles(e: DragEvent): boolean {
  return !!e.dataTransfer?.types.includes('Files')
}

/** 按属性判断，不使用 `instanceof HTMLElement`：外壳之外的运行环境（测试）中没有这组全局构造函数。 */
function editable(target: EventTarget | null): boolean {
  const el = target as Partial<HTMLElement> | null
  return (
    !!el && (el.isContentEditable === true || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')
  )
}

/**
 * 注册系统拖放的监听，启动时调用一次。`zoom` 返回当前界面缩放的比例，用于换算落点；本模块是叶子模块，不导入它。
 * 只在桌面外壳中注册：系统拖放只经外壳到达；手机与浏览器中的界面在此处
 * 监听外壳事件会得到三个无人处理的拒绝。
 *
 * HTML5 事件只在外壳不截获拖放时到达（见 `DropSink`），在窗口的捕获阶段处理：
 * - 含文件的拖动由本处处理并停止传播。输入区、画布与反馈对话框为浏览器中的界面登记了 HTML5 的 `drop`，
 *   把文件作为附件上传；桌面外壳中系统拖入的文件一律经接收方按路径处理，传播下去即同一次落下被处理两次。
 * - 拖入的文字落在可编辑元素上时交给元素与浏览器的默认处理；其余落下取消默认处理：WebView2 对拖入的文件与链接的
 *   默认处理是在当前页打开它，主窗口的界面随之被替换。因此必须在启动时注册，不要推迟到接收方登记时。
 */
export function installShellDrop(win: Window, zoom: () => number): void {
  if (dropWired || !isDesktopShell()) return
  dropWired = true
  type DropPayload = { paths?: string[]; position?: { x: number; y: number } }
  void tauriListen<DropPayload>('tauri://drag-over', (pl) => {
    hoverDropSinks(dropClientPosition(pl.position, zoom()) ?? null)
  })
  void tauriListen<DropPayload>('tauri://drag-leave', () => {
    hoverDropSinks(null)
  })
  void tauriListen<DropPayload>('tauri://drag-drop', (pl) =>
    dropPaths(pl.paths, dropClientPosition(pl.position, zoom())),
  )
  void tauriListen<DropPayload>(FILE_DROP_EVENT, (pl) => dropPaths(pl.paths, pl.position))

  // 经过子元素时 `dragleave` 与 `dragenter` 成对出现，计数归零即拖动离开了页面。
  let entered = 0
  win.addEventListener(
    'dragenter',
    () => {
      entered += 1
    },
    true,
  )
  win.addEventListener(
    'dragleave',
    () => {
      entered = Math.max(0, entered - 1)
      if (entered === 0) hoverDropSinks(null)
    },
    true,
  )
  win.addEventListener(
    'dragover',
    (e) => {
      const files = carriesFiles(e)
      if (!files && editable(e.target)) return
      e.preventDefault()
      if (files) e.stopPropagation()
      if (e.dataTransfer) e.dataTransfer.dropEffect = files ? 'copy' : 'none'
      hoverDropSinks(files ? { x: e.clientX, y: e.clientY } : null)
    },
    true,
  )
  win.addEventListener(
    'drop',
    (e) => {
      entered = 0
      const files = carriesFiles(e)
      if (!files && editable(e.target)) return
      e.preventDefault()
      hoverDropSinks(null)
      if (!files) return
      e.stopPropagation()
      const dropped = e.dataTransfer?.files
      const host = webViewHost()
      if (!dropped?.length || !host) return
      host.postMessageWithAdditionalObjects(
        JSON.stringify({ type: FILE_DROP_MESSAGE, x: e.clientX, y: e.clientY }),
        dropped,
      )
    },
    true,
  )
}
