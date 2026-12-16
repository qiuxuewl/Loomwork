import { createSignal, Show } from 'solid-js'
import { openConversation, type TranscriptItem } from '../../../lib/store/index.ts'
import { GenericToolCard } from './GenericToolCard.tsx'

/**
 * `new_conversation`：通用卡片，标题行显示新会话的标题（`outcome.subject`）；成功后行末有「打开」按钮，
 * 切换到新会话。新会话已删除时按钮之后显示失败原因，当前会话不变（`openConversation`）。
 */
export function NewConversationCard(props: { item: TranscriptItem }) {
  const target = () => {
    const id = props.item.outcome?.data?.conversationId
    return props.item.status === 'success' && typeof id === 'string' ? id : null
  }
  const [error, setError] = createSignal('')
  const open = (id: string) => {
    setError('')
    openConversation(id).catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }
  return (
    <GenericToolCard
      item={props.item}
      trailing={
        <Show when={target()}>
          {(id) => (
            <>
              <button type="button" class="btn-ghost sm" onClick={() => open(id())}>
                打开
              </button>
              <Show when={error()}>
                <span class="fold-open-error">{error()}</span>
              </Show>
            </>
          )}
        </Show>
      }
    />
  )
}
