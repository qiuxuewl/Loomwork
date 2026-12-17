import { PERMISSION_QUESTION, type PermissionRequest } from '@qywork/core'
import { createSignal, For } from 'solid-js'
import { answerQuestion, questionAnchor } from '../../../lib/store/index.ts'

/**
 * 工具卡片下方的权限确认：被规则拒绝的命令、拒绝理由与「允许一次 / 拒绝」。按 `PERMISSION_QUESTION` 的序号作答。
 * 命令必须显示：启动 MCP 服务的工具的标题行是服务名，不含命令行。
 */
export function PermissionPrompt(props: { stepId: string; request: PermissionRequest }) {
  // 已发出回答：等待 `tool.permission` 撤下确认，期间不重复提交。
  const [sent, setSent] = createSignal(false)
  return (
    <div id={questionAnchor(props.stepId)} class="permission-prompt">
      <code class="permission-command">{props.request.command}</code>
      <div class="permission-reason">{props.request.reason}</div>
      <div class="permission-actions">
        <For each={PERMISSION_QUESTION.options}>
          {(option, i) => (
            <button
              type="button"
              class="permission-choice"
              classList={{ primary: i() === 0 }}
              disabled={sent()}
              onClick={() => {
                if (answerQuestion(props.stepId, [{ selected: [i()] }])) setSent(true)
              }}
            >
              {option.label}
            </button>
          )}
        </For>
      </div>
    </div>
  )
}
