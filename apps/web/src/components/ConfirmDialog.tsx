import { createEffect, onCleanup, Show } from 'solid-js'
import { closeOnBack } from '../lib/back-stack.ts'
import { holdOverlay } from '../lib/store/index.ts'

/**
 * 确认弹窗。
 *
 * **不采用就地展开。** 不要把确认句放进侧栏的行内：左栏只有 232px，一句带边界声明的文字需换行为三行，
 * 下方的项目随之下移；覆盖在列表上时又会被误认为列表显示异常。
 * 破坏性操作的确认属于中断操作，应使用获取焦点的弹窗。
 *
 * **开合状态不进入全局状态。** 确认框的开合只属于触发它的那一行。做成全局状态需要为每个调用点命名，
 * 还要把上下文写入全局 store。此处只受 `open` 一个 prop 控制。
 */
export function ConfirmDialog(props: {
  open: boolean
  title: string
  /** 仅补充标题未包含的必要信息。 */
  message?: string | undefined
  /** 确认按钮的文字。使用动词本身（「移除」「归档」），不写「确定」。 */
  confirmLabel: string
  /** 仅在操作不可逆时设为 true，按钮显示为危险色。 */
  danger?: boolean
  onConfirm: () => void
  /** 同一操作的另一种执行方式，排在确认按钮之后，样式相同。打开时即须确定：确认框绘制之后尺寸不得变化。 */
  alternate?: { label: string; onConfirm: () => void } | undefined
  onCancel: () => void
}) {
  // 内置浏览器页是原生子视图，渲染在所有 DOM 之上；浮层打开时需先将其移出可视区。
  holdOverlay(() => props.open)
  closeOnBack(
    () => props.open,
    () => props.onCancel(),
  )

  let dialog: HTMLDivElement | undefined
  let cancel: HTMLButtonElement | undefined
  /*
   * 打开期间接管键盘：焦点移到「取消」，Tab 只在对话框的按钮之间循环，关闭后焦点回到打开前的元素。
   * 在 document 的捕获阶段处理并停止传播：外层弹窗（设置、创作广场）在 window 上监听 Escape，
   * 不拦截时一次 Escape 连同外层弹窗一起关闭。
   */
  createEffect(() => {
    if (!props.open) return
    const previous = document.activeElement
    cancel?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        props.onCancel()
        return
      }
      if (e.key !== 'Tab' || !dialog) return
      e.preventDefault()
      const items = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
      const at = items.indexOf(document.activeElement as HTMLButtonElement)
      const step = e.shiftKey ? items.length - 1 : 1
      items[at < 0 ? 0 : (at + step) % items.length]?.focus()
    }
    document.addEventListener('keydown', onKey, true)
    onCleanup(() => {
      document.removeEventListener('keydown', onKey, true)
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    })
  })

  return (
    <Show when={props.open}>
      {/* 遮罩是对话框的兄弟节点而不是父节点：作为父节点是无效 HTML
          （button 内不能放交互内容），且需要 stopPropagation 才能避免误触发。 */}
      <button class="backdrop-close" type="button" aria-label="取消" onClick={props.onCancel} />
      <div class="sheet-backdrop pass-through">
        <div
          ref={dialog}
          class="confirm-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-label={props.title}
        >
          <h2 class="confirm-title">{props.title}</h2>
          <Show when={props.message}>
            <p class="confirm-message">{props.message}</p>
          </Show>
          <div class="confirm-actions">
            <button ref={cancel} class="btn-ghost" type="button" onClick={props.onCancel}>
              取消
            </button>
            <button
              class="btn-primary"
              classList={{ danger: props.danger }}
              type="button"
              onClick={props.onConfirm}
            >
              {props.confirmLabel}
            </button>
            <Show when={props.alternate}>
              {(alt) => (
                <button
                  class="btn-primary"
                  classList={{ danger: props.danger }}
                  type="button"
                  onClick={() => alt().onConfirm()}
                >
                  {alt().label}
                </button>
              )}
            </Show>
          </div>
        </div>
      </div>
    </Show>
  )
}
