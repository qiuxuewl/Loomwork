import { PLAN_CHOICES, type PlanDecision } from '@qywork/core'
import { createSignal, For, Show } from 'solid-js'
import { renderMarkdown } from '../../../lib/markdown.ts'
import { statusWord } from '../../../lib/step-view.ts'
import { answerQuestion, questionAnchor, type TranscriptItem } from '../../../lib/store/index.ts'
import { GenericToolCard } from './GenericToolCard.tsx'

/**
 * `submit_plan`：模型提交的计划。执行中显示三个选项（`PLAN_CHOICES`），结束后只读，标出用户的决定。
 *
 * 计划取自调用参数，决定取自结果的 `data`（`PlanDecision`），刷新后由历史页的同一条 step 重建。
 * 参数中没有计划时工具不提交，使用通用卡片显示失败原因。
 */
export function PlanCard(props: { item: TranscriptItem }) {
  const plan = () => {
    const raw = props.item.args?.plan
    return typeof raw === 'string' && raw.trim() ? raw : null
  }
  return (
    <Show when={plan()} fallback={<GenericToolCard item={props.item} />}>
      {(text) => (
        <div
          id={questionAnchor(props.item.id)}
          class="plan-card"
          classList={{ pending: props.item.status === 'running' }}
        >
          <div class="markdown" innerHTML={renderMarkdown(text())} />
          <Show when={props.item.status === 'running'} fallback={<PlanRecord item={props.item} />}>
            <PlanChoices stepId={props.item.id} />
          </Show>
        </div>
      )}
    </Show>
  )
}

/** 三个选项，点击即作答；已发出后等待 `tool.finished` 把卡片转为只读，期间不重复提交。 */
function PlanChoices(props: { stepId: string }) {
  const [sent, setSent] = createSignal(false)
  return (
    <div class="plan-actions">
      <For each={PLAN_CHOICES}>
        {(choice, i) => (
          <button
            type="button"
            class="plan-choice"
            classList={{ primary: i() === 0 }}
            disabled={sent()}
            onClick={() => {
              if (answerQuestion(props.stepId, [{ selected: [i()] }])) setSent(true)
            }}
          >
            {choice.label}
          </button>
        )}
      </For>
    </div>
  )
}

/** 已结束的计划：批准时标出所选的选项，要求修改时显示用户的意见；未作答而结束的显示状态。 */
function PlanRecord(props: { item: TranscriptItem }) {
  const decision = () =>
    props.item.status === 'success'
      ? (props.item.outcome?.data as PlanDecision | undefined)
      : undefined
  const chosen = () => {
    const d = decision()
    if (!d) return null
    return PLAN_CHOICES.find((c) => (d.kind === 'approved' ? c.mode === d.mode : c.mode === null))
      ?.label
  }
  const feedback = () => {
    const d = decision()
    return d?.kind === 'revise' ? d.feedback : null
  }
  return (
    <>
      <Show when={chosen()}>{(label) => <div class="plan-decision">{label()}</div>}</Show>
      <Show when={feedback()}>{(text) => <div class="plan-feedback">{text()}</div>}</Show>
      <Show when={props.item.status === 'failure'}>
        <div class="plan-state">
          {statusWord('failure', { errorKind: props.item.outcome?.errorKind ?? '' })}
        </div>
      </Show>
    </>
  )
}
