import type { ConversationSummary } from '@qywork/core'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'
import { closeOnBack } from '../lib/back-stack.ts'
import {
  explainApiError,
  holdOverlay,
  loadArchivedConversations,
  unarchiveConversation,
} from '../lib/store/index.ts'
import { fmtWhen } from '../lib/when.ts'
import { IconX } from './Icons.tsx'

/**
 * 项目中已归档的会话，每条可「恢复」。从项目行的 `⋯` 菜单打开（`ProjectRow`）。
 *
 * 尺寸固定（B9）：高度不随条数与读取状态变化，条目多时在列表内滚动；恢复一条后它从列表中移除，弹窗尺寸不变。
 * 报错行常驻且高度固定，理由同新建工作区的弹窗。空列表不写引导文字（B7）。
 */
export function ArchivedDialog(props: {
  open: boolean
  workspaceId: string
  /** 恢复成功之后调用：所属项目的会话列表须重新读取。 */
  onRestored: () => void
  onClose: () => void
}) {
  /** 已归档的会话；null 表示读取中或读取失败。 */
  const [rows, setRows] = createSignal<ConversationSummary[] | null>(null)
  const [error, setError] = createSignal<string | null>(null)

  // 内置浏览器页是原生子视图，渲染在所有 DOM 之上；浮层打开时需先将其移出可视区。
  holdOverlay(() => props.open)
  closeOnBack(
    () => props.open,
    () => props.onClose(),
  )

  /** 打开次数。读取返回时已关闭或重新打开过，结果属于上一次，不写入。 */
  let opened = 0
  // 每次打开都重新读取：关闭期间本端或其他端可能又归档了会话。
  createEffect(() => {
    if (!props.open) return
    const current = ++opened
    setRows(null)
    setError(null)
    loadArchivedConversations(props.workspaceId).then(
      (list) => {
        if (current === opened && props.open) setRows(list)
      },
      (e: unknown) => {
        if (current === opened && props.open) setError(explainApiError(e, '请求失败'))
      },
    )
  })

  createEffect(() => {
    if (!props.open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        props.onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    onCleanup(() => window.removeEventListener('keydown', onKey))
  })

  const restore = async (id: string) => {
    setError(null)
    try {
      await unarchiveConversation(id)
      setRows((list) => list?.filter((c) => c.id !== id) ?? null)
      props.onRestored()
    } catch (e) {
      setError(explainApiError(e, '请求失败'))
    }
  }

  return (
    <Show when={props.open}>
      <button class="backdrop-close" type="button" aria-label="关闭" onClick={props.onClose} />
      <div class="sheet-backdrop pass-through">
        <div class="archived-dialog" role="dialog" aria-modal="true" aria-label="已归档">
          <div class="archived-head">
            <h2 class="confirm-title">已归档</h2>
            <button class="icon-btn" type="button" aria-label="关闭" onClick={props.onClose}>
              <IconX size={14} />
            </button>
          </div>
          <ul class="archived-list">
            <For each={rows() ?? []}>
              {(c) => (
                <li class="archived-row">
                  <span class="truncate">{c.title || '新对话'}</span>
                  <span class="conv-time">{fmtWhen(c.updatedAt)}</span>
                  <button class="btn-ghost sm" type="button" onClick={() => void restore(c.id)}>
                    恢复
                  </button>
                </li>
              )}
            </For>
          </ul>
          <p class="np-error" role="alert">
            {error() ?? ''}
          </p>
        </div>
      </div>
    </Show>
  )
}
