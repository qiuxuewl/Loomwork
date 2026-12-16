/** 目标的状态卡片：不带参数的 `/goal` 与目标栏上的「目标」按钮展开。 */

import type { ConversationGoalResponse, Goal } from '@qywork/core'
import { createResource, createSignal, onCleanup, Show } from 'solid-js'
import { goalRunChecks } from '../lib/goal-view.ts'
import { loaded } from '../lib/resource.ts'
import { elapsedText } from '../lib/step-view.ts'
import { client, state, transcript } from '../lib/store/index.ts'
import { AnchoredMenu } from './AnchoredMenu.tsx'
import { NA, num } from './run/format.ts'

/**
 * 卡片列出五项读数：完成条件、已运行时长、评估次数、评估用量与最近一次评估的原因。
 *
 * 数据取自 `GET /api/conversations/:id/goal`，每次评估之后会话流增加一行，读取随之刷新。
 * 卡片尺寸固定（`.goal-status`，B9）：条件与原因长短不一，过长时在各自的区域内滚动。
 */
export function GoalStatusCard(props: { goal: Goal; anchor: HTMLElement; onClose: () => void }) {
  const [data] = createResource(
    () => `${state.activeConversation}:${props.goal.revision}:${transcript().length}`,
    () =>
      client.api<ConversationGoalResponse>(`/api/conversations/${state.activeConversation}/goal`),
  )
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(timer))

  let card: HTMLDivElement | undefined
  const onDown = (e: MouseEvent) => {
    const t = e.target as Node | null
    if (t && !card?.contains(t) && !props.anchor.contains(t)) props.onClose()
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') props.onClose()
  }
  document.addEventListener('mousedown', onDown, true)
  document.addEventListener('keydown', onKey)
  onCleanup(() => {
    document.removeEventListener('mousedown', onDown, true)
    document.removeEventListener('keydown', onKey)
  })

  const since = () => loaded(data)?.runningSince ?? null
  const checks = () => goalRunChecks(loaded(data)?.checks ?? [], since())
  const tokens = () => {
    const list = checks()
    return list.length
      ? `输入 ${num(list.reduce((n, c) => n + c.inputTokens, 0))} · 输出 ${num(
          list.reduce((n, c) => n + c.outputTokens, 0),
        )}`
      : NA
  }

  return (
    <AnchoredMenu class="goal-status" anchor={props.anchor} placement="above-start">
      <div ref={card} class="goal-status-body">
        <div class="goal-status-objective">{props.goal.objective}</div>
        <dl class="goal-status-rows">
          <dt>已运行</dt>
          {/* 开始时刻取服务端时钟，换算为本机时刻后才与本机时钟相减；筛选评估时比较的两个时刻都取服务端时钟，不换算。 */}
          <dd>
            {since() === null ? '未运行' : elapsedText((now() - client.localTime(since()!)) / 1000)}
          </dd>
          <dt>评估</dt>
          <dd>{loaded(data) ? `${checks().length} 次` : NA}</dd>
          <dt>评估用量</dt>
          <dd>{tokens()}</dd>
          <dt>最近原因</dt>
          <dd class="goal-status-reason">
            <Show when={loaded(data)?.checks.at(-1)} fallback={NA}>
              {(last) => last().reason}
            </Show>
          </dd>
        </dl>
      </div>
    </AnchoredMenu>
  )
}
