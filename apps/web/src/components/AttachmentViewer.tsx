import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import { attachmentBlobUrl, holdOverlay } from '../lib/store/index.ts'

/**
 * 查看已发送消息中的图片附件。尺寸固定（CLAUDE.md B9），图片按窗口大小等比缩放。
 *
 * 不要改为在右侧面板的文件页中打开：附件位于数据目录（`~/.qywork/attachments`），文件页只读取工作区内的文件。
 * blob URL 由本组件创建，关闭时撤销。
 */
export default function AttachmentViewer(props: {
  path: string
  name: string
  onClose: () => void
}) {
  holdOverlay(() => true)
  let dialog!: HTMLDialogElement
  const [url, setUrl] = createSignal<string | null>(null)
  const [failed, setFailed] = createSignal(false)
  let own: string | null = null
  let closed = false

  onMount(() => {
    dialog.showModal()
    dialog.focus()
    void attachmentBlobUrl(props.path, true).then((u) => {
      if (closed) {
        if (u) URL.revokeObjectURL(u)
        return
      }
      if (!u) {
        setFailed(true)
        return
      }
      own = u
      setUrl(u)
    })
  })
  onCleanup(() => {
    closed = true
    if (own) URL.revokeObjectURL(own)
    dialog.close()
  })

  return (
    <dialog
      ref={dialog}
      tabIndex={-1}
      class="attachment-viewer"
      aria-label={props.name}
      onCancel={(e) => {
        e.preventDefault()
        props.onClose()
      }}
      onKeyDown={(e) => {
        // Escape 只关闭本窗口，不关闭下层的窗口。
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <div class="attachment-viewer-head">
        <span class="truncate">{props.name}</span>
        <button class="btn-ghost" type="button" onClick={() => props.onClose()}>
          关闭
        </button>
      </div>
      <div class="attachment-viewer-body">
        <Show when={url()} fallback={<Show when={failed()}>无法读取图片</Show>}>
          {(u) => <img src={u()} alt={props.name} />}
        </Show>
      </div>
    </dialog>
  )
}
