import { Show } from 'solid-js'

/**
 * 预览无法打开时的一句原因，可重试时附「重试」。读取只在打开或文件改写时发起，文件页的刷新不重新挂载预览
 * （`FileBrowser.tsx` 的 `HoldSwitch`），连接中断造成的失败没有重试时只能切换到其他文件再切回。
 * 文件本身的问题（已加密、已损坏）重新读取的结果相同，调用方不传 `onRetry`。
 */
export default function PreviewFailure(props: {
  message: string
  onRetry?: (() => void) | undefined
}) {
  return (
    <div class="preview-note">
      {props.message}
      <Show when={props.onRetry}>
        {(retry) => (
          <>
            {' '}
            <button class="btn-ghost sm" type="button" onClick={() => retry()()}>
              重试
            </button>
          </>
        )}
      </Show>
    </div>
  )
}
