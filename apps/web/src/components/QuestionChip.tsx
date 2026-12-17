import { ASK_USER_TOOL, SUBMIT_PLAN_TOOL } from '@qywork/core'
import { Show } from 'solid-js'
import { pendingQuestion, questionAnchor, state } from '../lib/store/index.ts'

/**
 * 提示的文字按等待的种类区分；不在表中的工具即在等待权限确认。用 `Map`：工具名来自插件与 MCP，
 * 对象字面量按名取值会取到 `Object.prototype` 上的同名成员。
 */
const LABELS: ReadonlyMap<string, string> = new Map([
  [ASK_USER_TOOL, '待回答的问题'],
  [SUBMIT_PLAN_TOOL, '待批准的计划'],
])

/**
 * 输入框顶部的待回答提示：当前会话中有等待回答的问题、计划或权限确认时显示，点击滚动到对应卡片。
 *
 * 卡片可能已滚出视口，而本轮在等待回答时界面上没有其他变化；此时输入框发送的消息即作为回答。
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
            {LABELS.get(item().toolName ?? '') ?? '待确认的操作'}
          </button>
        </div>
      )}
    </Show>
  )
}
