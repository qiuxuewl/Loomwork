import { Show } from 'solid-js'
import { openPanel, runningBackground } from '../lib/store/index.ts'
import { IconSpinner } from './Icons.tsx'

/** 运行计数的文字：子 agent 与后台任务分开计数，为零的一项不写。两者都为零时为 null。 */
export function runningCountText(n: { subagents: number; commands: number }): string | null {
  const parts = [
    n.subagents > 0 ? `${n.subagents} 个子 agent` : null,
    n.commands > 0 ? `${n.commands} 个后台任务` : null,
  ].filter((p) => p !== null)
  if (!parts.length) return null
  // 拉丁字母与汉字之间留一个空格，与「子 agent」的写法一致。
  const text = parts.join('、')
  return /[A-Za-z]$/.test(text) ? `${text} 运行中` : `${text}运行中`
}

/**
 * 当前会话运行中的子 agent 与后台任务的数量，常驻在输入区上方：本轮结束之后它们仍在运行，回执会开始下一轮。
 * 点击打开概要页，清单只在概要页列出。数量取自概要页的同一来源（`runningBackground`）。
 *
 * 与本轮的状态条（`RunStatus`）分为两个 chip：本轮结束时状态条隐藏，计数仍须显示。
 */
export function RunningCount() {
  const text = () => runningCountText(runningBackground())
  return (
    <Show when={text()}>
      {(t) => (
        <div class="changes-chip">
          <IconSpinner size={12} />
          <button
            class="run-jump"
            type="button"
            data-tip="查看概要"
            onClick={() => openPanel('todos')}
          >
            {t()}
          </button>
        </div>
      )}
    </Show>
  )
}
