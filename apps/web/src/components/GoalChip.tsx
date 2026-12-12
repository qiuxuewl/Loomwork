/** 输入框顶部的当前目标栏：目标正文、运行状态与停止或继续按钮；「目标」按钮展开状态卡片。 */

import { goalEnded } from '@qywork/core'
import { Show } from 'solid-js'
import { goalActivity, goalNote } from '../lib/goal-view.ts'
import {
  goalStatusOpen,
  interrupt,
  isRunning,
  resumeGoal,
  setGoalStatusOpen,
  state,
} from '../lib/store/index.ts'
import { GoalStatusCard } from './GoalStatusCard.tsx'

/**
 * 当前目标：内容、是否在运行、能否停止。
 *
 * **自动循环必须可见**：它逐轮自动执行，而界面上只有正文在增长。
 * 因此它常驻在输入框顶部，与等待队列共用同一组状态栏：目标回答「多轮执行
 * 要达成什么」，待办回答「本轮进行到哪一步」，用户应能同时看到这两项。
 *
 * **两个按钮的执行路径**：
 * - **停止 = 中断本轮**（`interrupt`）。run 收尾时服务端把目标置回 `paused`
 *   并解除自动继续标记；目标在等待后台命令时同一指令直接暂停目标。**不另设「暂停目标」指令**：
 *   同一操作有第二个入口时，两条路径终将对「当前是否已停止」给出不同答案。
 * - **继续 = `goal.resume`**（`resumeGoal`）。它不只把状态改回 `active`，
 *   而是重新启用自动继续，并立即发起一轮。
 *
 * **已结束时不显示**（达成或清除）。二者是终态，没有任何出边：保留一个点击后必然被服务端拒绝的
 * 「继续」按钮，比不保留更差。达成的结论显示在会话流的评估行中。
 *
 * **单行，且窄于输入框。** 空间不足时先截断目标正文，再截断状态，两处都有悬停提示。高度固定（B9）：
 * 状态文字长短不一，若高度由内容决定，「停止」按钮的位置会移动。
 * 已运行时长、评估次数与用量在「目标」按钮展开的状态卡片中，不挤进这一行。
 */
export function GoalChip() {
  const live = () => {
    const g = state.goal
    return g && !goalEnded(g.status) ? g : null
  }
  const activity = () => goalActivity(isRunning(), state.backgroundCommands.length)
  let anchor!: HTMLButtonElement

  return (
    <Show when={live()}>
      {(g) => (
        <div class="goal-chip">
          <div class="goal-line">
            <button
              class="goal-label"
              type="button"
              ref={anchor}
              aria-expanded={goalStatusOpen()}
              onClick={() => setGoalStatusOpen(!goalStatusOpen())}
            >
              目标
            </button>
            {/* 正文过长时截断并提供悬停提示，不做悬停卡片：卡片承载的信息这一行
                已经显示，唯一的效果是鼠标经过时遮挡下一行。 */}
            <span class="goal-text truncate" data-tip={g().objective}>
              {g().objective}
            </span>
            {/* 状态紧邻「停止」：用户查看运行状态后，紧接着应看到停止按钮。 */}
            <span
              class="goal-note truncate"
              classList={{ blocked: g().status === 'blocked' }}
              data-tip={goalNote(g(), activity())}
            >
              {goalNote(g(), activity())}
            </span>
            <Show
              when={
                activity() === 'running' || (g().status === 'active' && activity() === 'waiting')
              }
              fallback={
                <button class="goal-act" type="button" onClick={resumeGoal}>
                  继续
                </button>
              }
            >
              <button class="goal-act" type="button" onClick={interrupt}>
                停止
              </button>
            </Show>
          </div>
          <Show when={goalStatusOpen()}>
            <GoalStatusCard goal={g()} anchor={anchor} onClose={() => setGoalStatusOpen(false)} />
          </Show>
        </div>
      )}
    </Show>
  )
}
