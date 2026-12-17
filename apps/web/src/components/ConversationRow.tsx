import type { ConversationSummary } from '@qywork/core'
import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import { composing } from '../lib/input/composing.ts'
import {
  archiveConversation,
  completeConversation,
  deleteConversation,
  markConversationUnread,
  pinConversation,
  renameConversation,
} from '../lib/store/index.ts'
import { fmtWhen } from '../lib/when.ts'
import { AnchoredMenu } from './AnchoredMenu.tsx'
import { ConfirmDialog } from './ConfirmDialog.tsx'
import { IconArchive, IconCheck, IconMore, IconPencil, IconPin, IconTrash } from './Icons.tsx'

/**
 * 一行会话：标题 + 标记（置顶的图钉、已完成的对勾、未读的圆点）+ 最近修改时间 + 行内的归档与删除 + `⋯` 菜单
 * （重命名 / 置顶 / 标记为已完成 / 标记为未读 / 归档 / 删除）。在行上按右键打开同一个菜单。
 *
 * 归档与删除在行内各有一个按钮：指针悬停或键盘焦点进入本行时显示，占用最近修改时间的位置。
 * 两者仍经确认弹窗执行，弹窗标题带会话标题。不支持悬停的设备上不显示行内按钮，操作经 `⋯` 菜单进行：
 * 三个按钮常驻时标题只剩几个字的宽度。
 *
 * 整行是 button，`⋯` 也是 button，**两个 button 不能嵌套**（浏览器会把内层移出，
 * 点击区域随之错位），因此外层只能是 div。
 *
 * 菜单与 `ProjectRow` 的菜单分别实现：菜单项完全不同，抽取通用组件需要先出现第三个调用点（B2）。
 * 卡片使用 `AnchoredMenu` 的标准样式 `anchored-menu`，`conv-menu` 只设置宽度。
 */
export function ConversationRow(props: {
  conversation: ConversationSummary
  active: boolean
  /** 该会话正在运行。列表中每一条都能判定，判据是 `state.busyConversations`。 */
  running: boolean
  onOpen: () => void
  /** 改名、归档或删除成功之后调用。列表不取自 `state.conversations` 的调用方（左栏中的非当前项目）据此重新读取。 */
  onChanged?: () => void
  /** 操作失败时给出原因；每次操作开始时以 null 调用，清除上一次操作的失败提示。 */
  onError?: (message: string | null) => void
}) {
  const [menuOpen, setMenuOpen] = createSignal(false)
  const [renaming, setRenaming] = createSignal(false)
  /** 等待确认的操作。null 表示没有。同一时刻最多一个。 */
  const [armed, setArmed] = createSignal<'archive' | 'delete' | null>(null)

  const close = () => {
    setMenuOpen(false)
    setArmed(null)
  }

  /** 菜单卡片固定在本行的 `⋯` 按钮上，收起判断也以本行的容器为准。 */
  let wrapEl: HTMLDivElement | undefined
  let moreEl!: HTMLButtonElement

  /*
   * 点击本行之外时收起菜单。在捕获阶段监听，否则会被内部的 stopPropagation 拦截。
   *
   * **按本行的容器判定，不使用类选择器**：`closest('.conv-menu-wrap')` 对其他会话行
   * 同样成立，点击另一行的 `⋯` 时本行的菜单不会关闭，两张卡片重叠。
   *
   * **确认弹窗打开时一律不处理**：弹窗渲染在 `.conv-menu-wrap` 之外，确认按钮的
   * mousedown 会先命中此处并清除 `armed`，弹窗随之卸载，click 不再触发。
   */
  const onDocDown = (e: MouseEvent) => {
    if (armed() !== null) return
    const t = e.target as Node | null
    if (!t || !wrapEl?.contains(t)) setMenuOpen(false)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') close()
  }
  /*
   * 卡片使用 fixed 定位，坐标只在展开时计算一次：列表滚动或窗口尺寸改变后它会停留在
   * 原位置，与对应行错位，因此收起菜单，由用户重新打开。确认弹窗显示时不收起：此时菜单在
   * 弹窗后方，收起会连同弹窗的来源一并移除。
   * scroll 不冒泡，容器内的滚动只能在捕获阶段接收。只处理包含本行的容器的滚动：会话流在回复生成期间持续滚动到底部，
   * 按任意滚动收起时菜单在回复生成期间打开即被收起。
   */
  const onReflow = (e: Event) => {
    const t = e.target
    if (t instanceof Element && !t.contains(moreEl)) return
    if (armed() === null) setMenuOpen(false)
  }
  document.addEventListener('mousedown', onDocDown, true)
  document.addEventListener('keydown', onKey)
  document.addEventListener('scroll', onReflow, true)
  window.addEventListener('resize', onReflow)
  onCleanup(() => {
    document.removeEventListener('mousedown', onDocDown, true)
    document.removeEventListener('keydown', onKey)
    document.removeEventListener('scroll', onReflow, true)
    window.removeEventListener('resize', onReflow)
  })

  /**
   * 所有操作都经由此处：统一收起菜单与确认框、统一显示失败，不静默丢弃。
   * 收起在操作开始时进行：删除运行中的会话要先等待停止，确认框保持打开时可被再次确认。
   */
  const run = async (fn: () => Promise<unknown>) => {
    // 失败提示描述的是上一次操作：不清除时，该操作之后成功完成（例如停止后再删除）提示仍然留在侧栏。
    props.onError?.(null)
    close()
    try {
      await fn()
      props.onChanged?.()
    } catch (e) {
      props.onError?.(e instanceof Error ? e.message : String(e))
    }
  }

  /** 空标题与会话列表的写法一致。 */
  const title = () => props.conversation.title || '新对话'
  const pinned = () => props.conversation.pinnedAt !== null
  const completed = () => props.conversation.completedAt !== null

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 右键是指针设备上的第二个入口，键盘经可聚焦的 `⋯` 按钮打开同一菜单
    <div
      class="conv-row"
      classList={{ active: props.active }}
      // 右键打开与 `⋯` 相同的菜单，卡片仍固定在 `⋯` 按钮上。重命名期间不处理：输入框需要系统菜单中的粘贴。
      onContextMenu={(e) => {
        if (renaming()) return
        e.preventDefault()
        setArmed(null)
        setMenuOpen(true)
      }}
    >
      <Show
        when={renaming()}
        fallback={
          <>
            <button class="conv-open" type="button" onClick={() => props.onOpen()}>
              <span class="truncate">{title()}</span>
              <Show when={pinned()}>
                <IconPin size={12} class="conv-mark pinned-mark" />
              </Show>
              <Show when={completed()}>
                <IconCheck size={12} class="conv-mark" />
              </Show>
              <Show when={props.conversation.unread}>
                <span class="conv-unread" />
              </Show>
              {/* `aria-hidden`：它与会话流中的读数条重复，屏幕阅读器已播报过该信息。 */}
              <Show when={props.running}>
                <span class="conv-run" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                  <span />
                  <span />
                </span>
              </Show>
            </button>

            <span class="conv-time">{fmtWhen(props.conversation.updatedAt)}</span>

            <div class="conv-actions">
              <button
                class="icon-btn conv-act"
                type="button"
                aria-label={`归档 ${title()}`}
                data-tip="归档"
                onClick={() => {
                  setMenuOpen(false)
                  setArmed('archive')
                }}
              >
                <IconArchive size={14} />
              </button>
              <button
                class="icon-btn conv-act danger"
                type="button"
                aria-label={`删除 ${title()}`}
                data-tip="删除"
                onClick={() => {
                  setMenuOpen(false)
                  setArmed('delete')
                }}
              >
                <IconTrash size={14} />
              </button>
            </div>

            <div
              class="conv-menu-wrap"
              ref={(el) => {
                wrapEl = el
              }}
            >
              <button
                class="icon-btn conv-more"
                ref={moreEl}
                type="button"
                aria-label={`${title()} 的更多操作`}
                aria-expanded={menuOpen()}
                onClick={() => {
                  setMenuOpen(!menuOpen())
                  setArmed(null)
                }}
              >
                <IconMore size={14} />
              </button>

              <Show when={menuOpen()}>
                <AnchoredMenu class="anchored-menu conv-menu" anchor={moreEl}>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false)
                      setRenaming(true)
                    }}
                  >
                    <IconPencil size={14} />
                    重命名
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      void run(() => pinConversation(props.conversation.id, !pinned()))
                    }
                  >
                    <IconPin size={14} />
                    {pinned() ? '取消置顶' : '置顶'}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      void run(() => completeConversation(props.conversation.id, !completed()))
                    }
                  >
                    <IconCheck size={14} />
                    {completed() ? '取消已完成' : '标记为已完成'}
                  </button>
                  {/* 已是未读时同样显示：轮次在菜单打开期间结束时该行变为未读，按状态隐藏会使菜单在绘制之后变短（B9）。 */}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void run(() => markConversationUnread(props.conversation.id))}
                  >
                    <span class="conv-unread menu-icon" />
                    标记为未读
                  </button>
                  <button type="button" role="menuitem" onClick={() => setArmed('archive')}>
                    <IconArchive size={14} />
                    归档
                  </button>
                  <button
                    class="danger"
                    type="button"
                    role="menuitem"
                    onClick={() => setArmed('delete')}
                  >
                    <IconTrash size={14} />
                    删除
                  </button>
                </AnchoredMenu>
              </Show>
            </div>
          </>
        }
      >
        <RenameInput
          class="conv-rename"
          value={props.conversation.title}
          onCancel={() => setRenaming(false)}
          onSubmit={(title) => {
            setRenaming(false)
            void run(() => renameConversation(props.conversation.id, title))
          }}
        />
      </Show>

      {/* 确认使用弹窗，不在行内就地展开：232px 宽的侧栏无法容纳。 */}
      <ConfirmDialog
        open={armed() !== null}
        title={`${armed() === 'delete' ? '删除' : '归档'}会话「${title()}」？`}
        confirmLabel={armed() === 'delete' ? '删除' : '归档'}
        danger={armed() === 'delete'}
        onConfirm={() => {
          // 在 `run` 收起确认框之前取得要执行的操作。
          const action = armed()
          void run(async () => {
            if (action !== 'delete') return archiveConversation(props.conversation.id)
            // 会话已删除但空间未回收：经由 onError 显示，与删除失败显示在同一处。
            const reclaimError = await deleteConversation(props.conversation.id)
            if (reclaimError) props.onError?.(reclaimError)
          })
        }}
        onCancel={() => setArmed(null)}
      />
    </div>
  )
}

/**
 * 行内重命名，会话行与项目行共用；`class` 由调用方给出，两处的缩进不同。
 *
 * **自行获取焦点，不使用 `autofocus`**：该属性只在文档解析时生效，而该输入框是动态插入的。
 * 随之失效的还有失焦即取消（从未获得焦点就不会失焦），输入框将无法退出。
 */
export function RenameInput(props: {
  class: string
  value: string
  onSubmit: (title: string) => void
  onCancel: () => void
}) {
  const [name, setName] = createSignal(props.value)
  /** 回车或 Esc 已处理本次输入。 */
  let settled = false
  let input!: HTMLInputElement
  onMount(() => {
    input.focus()
    input.select()
  })

  const submit = () => {
    const title = name().trim()
    // 清空后按回车不是「改为空名称」，按取消处理，不发送必然返回 422 的请求。
    if (title) props.onSubmit(title)
    else props.onCancel()
  }

  return (
    <input
      class={props.class}
      ref={input}
      value={name()}
      onInput={(e) => setName(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !composing(e)) {
          settled = true
          submit()
        }
        if (e.key === 'Escape' && !composing(e)) {
          settled = true
          props.onCancel()
        }
      }}
      // 失焦即提交：手机键盘的「完成」只使输入框失焦，失焦即取消时输入的名称被丢弃。
      // 回车或 Esc 已处理时不再处理：输入框随之移除时同样会失焦。
      onBlur={() => {
        if (!settled) submit()
      }}
    />
  )
}
