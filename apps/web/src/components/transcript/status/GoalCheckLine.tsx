import type { GoalVerdict } from '@qywork/core'
import { Show } from 'solid-js'
import type { TranscriptItem } from '../../../lib/store/index.ts'

/** 评估结论的名称。四种都必须有：缺少时界面显示内部取值。 */
const VERDICT_LABEL: Record<GoalVerdict, string> = {
  not_met: '目标未达成',
  met: '目标已达成',
  impossible: '目标无法达成',
  failed: '目标评估失败',
}

/**
 * 一轮之后的目标评估：结论与原因，排在该轮的收尾读数之后。
 *
 * 原因完整显示，不截断：原因是用户判断评估是否合理的唯一依据，评估模型按一句话输出，长度有限。
 * 结束目标的结论（无法达成、评估失败）以红色显示，与目标栏的受阻状态一致。
 */
export function GoalCheckLine(props: { item: TranscriptItem }) {
  return (
    <Show when={props.item.goalCheck}>
      {(check) => (
        <div
          class="goal-check"
          classList={{
            met: check().verdict === 'met',
            stopped: check().verdict === 'impossible' || check().verdict === 'failed',
          }}
        >
          <span class="goal-check-verdict">{VERDICT_LABEL[check().verdict]}</span>
          <span class="goal-check-reason">{check().reason}</span>
        </div>
      )}
    </Show>
  )
}
