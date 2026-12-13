import { Show } from 'solid-js'
import { pendingQuestion, questionAnchor, state } from '../lib/store/index.ts'

/**
 * 输入框顶部的待回答提示：当前会话中有模型提出、尚未回答的问题时显示，点击滚动到问题卡片。
 *
 * 问题卡片可能已滚出视口，而本轮在等待回答时界面上没有其他变化；此时输入框发送的消息即作为回答。
 */
export function QuestionChip() {
  return (
    <Show when={pendingQuestion(state.activeConversation)}>
      {(item) => (
        <div class="question-chip">
          <button
            type="button"
            class="question-jump"
            onClick={() =>
              document
                .getElementById(questionAnchor(item().id))
                ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
            }
          >
            待回答的问题
          </button>
        </div>
      )}
    </Show>
  )
}
