import type { ConversationBoardResponse } from '@qywork/core'
import { createMemo, For, type JSX, Show } from 'solid-js'
import { collapseWorkflowItems } from '../lib/render-items.ts'
import {
  canvasTitle,
  conversationBoard,
  ledgerRevision,
  openCliTab,
  openConversationTab,
  openFileInPanel,
  state,
  stopBackgroundCommand,
  stopSubagent,
  transcript,
  watchBoardDetail,
} from '../lib/store/index.ts'
import { IconCanvas, IconSpinner, IconUser } from './Icons.tsx'
import { TodoList } from './TodoList.tsx'

type Subagent = ConversationBoardResponse['subagents'][number]

/**
 * 右侧面板的概要页：当前会话的待办、画布、后台任务与子 agent，四组按此顺序纵向排列，空组不显示，全部为空时空白。
 *
 * 待办与后台任务读取实时快照（`state.todos`、`state.backgroundCommands`）；子 agent 与画布取自概要清单
 * （`store/board.ts`），与输入区上方的运行计数同一份。显示期间另在账本进度与本会话中已结束的工具调用数变化时
 * 重新读取：画布工具结束时已结束的调用数增加。
 *
 * 后台任务的清单只在此处显示，输入区上方只显示运行中的数量：同一信息只显示一处。
 */
export function OverviewPanel() {
  watchBoardDetail(() =>
    [
      ledgerRevision(),
      transcript().filter((i) => i.kind === 'tool' && i.status !== 'running').length,
    ].join('|'),
  )
  const subagents = () => conversationBoard()?.subagents ?? []
  const canvases = () => conversationBoard()?.canvases ?? []

  return (
    <div class="overview-panel">
      <Show when={state.todos.length > 0}>
        <Section title="待办">
          <TodoList todos={state.todos} />
        </Section>
      </Show>
      <Show when={canvases().length > 0}>
        <Section title="画布">
          <For each={canvases()}>
            {(path) => (
              <button
                class="overview-row"
                type="button"
                data-tip={path}
                onClick={() => openFileInPanel(path)}
              >
                <span class="overview-mark">
                  <IconCanvas size={12} />
                </span>
                <span class="overview-label truncate">{canvasTitle(path)}</span>
              </button>
            )}
          </For>
        </Section>
      </Show>
      <Show when={state.backgroundCommands.length > 0}>
        <Section title="后台任务">
          <For each={state.backgroundCommands}>
            {(c) => (
              <div class="overview-row running">
                <span class="overview-mark">
                  <IconSpinner size={12} />
                </span>
                <span class="overview-label truncate" data-tip={c.command}>
                  {c.command}
                </span>
                {/* 停止只结束这一项，行的去留以服务端快照为准。 */}
                <button
                  class="overview-act"
                  type="button"
                  onClick={() => stopBackgroundCommand(c.id)}
                >
                  停止
                </button>
              </div>
            )}
          </For>
        </Section>
      </Show>
      <Show when={subagents().length > 0}>
        <Section title="子 agent">
          <For each={subagents()}>{(a) => <SubagentRow agent={a} />}</For>
        </Section>
      </Show>
    </div>
  )
}

function Section(props: { title: string; children: JSX.Element }) {
  return (
    <section class="overview-section">
      <div class="overview-head">{props.title}</div>
      {props.children}
    </section>
  )
}

/**
 * 外部 CLI 子 agent 的输出页位置：会话流中最近一张派发它的卡片与节点。外部 CLI 的子会话没有正文，
 * 输出记录在派发卡上，因此与卡片上的节点打开同一页（`DelegateCard`）。卡片所在的轮次尚未加载时为 null。
 */
function cliNodeOf(id: string): { stepId: string; nodeId: string } | null {
  const items = collapseWorkflowItems(transcript())
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!
    const states = item.workflow ? item.workflow.states : (item.nodes ?? {})
    for (const [nodeId, s] of Object.entries(states)) {
      if (s.subagentId === id) return { stepId: item.id, nodeId }
    }
  }
  return null
}

/**
 * 一个子 agent。运行中取自忙态（派发方占用子会话时发布），与侧栏、宠物的运行状态同一来源。
 * 内置子 agent 打开子会话页；外部 CLI 打开其输出页，派发卡未加载时该行不可点击。
 * 运行中时行后有停止按钮，与后台任务相同；停止按钮放在行外：行本身可以是按钮，按钮不能嵌套。
 */
function SubagentRow(props: { agent: Subagent }) {
  const running = () => state.busyConversations.includes(props.agent.id)
  const open = createMemo((): (() => void) | null => {
    const { id, title, kind } = props.agent
    if (kind !== 'cli') return () => openConversationTab(id, title)
    const at = cliNodeOf(id)
    return at ? () => openCliTab(at.stepId, at.nodeId, title) : null
  })
  const body = () => (
    <>
      <span class="overview-mark">
        <Show when={running()} fallback={<IconUser size={12} />}>
          <IconSpinner size={12} />
        </Show>
      </span>
      <span class="overview-label truncate">{props.agent.title}</span>
    </>
  )
  return (
    <div class="overview-subagent">
      <Show
        when={open()}
        fallback={
          <div class="overview-row" classList={{ running: running() }}>
            {body()}
          </div>
        }
      >
        {(go) => (
          <button
            class="overview-row"
            classList={{ running: running() }}
            type="button"
            onClick={() => go()()}
          >
            {body()}
          </button>
        )}
      </Show>
      <Show when={running()}>
        {/* 停止只结束这一个子 agent，行的状态以服务端的忙态为准。 */}
        <button class="overview-act" type="button" onClick={() => stopSubagent(props.agent.id)}>
          停止
        </button>
      </Show>
    </div>
  )
}
