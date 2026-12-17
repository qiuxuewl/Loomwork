import { ASK_USER_TOOL, MARK_CHAPTER_TOOL, SUBMIT_PLAN_TOOL } from '@qywork/core'
import { type Component, Show } from 'solid-js'
import { permissionPrompt, type TranscriptItem } from '../../../lib/store/index.ts'
import { ChapterCard } from './ChapterCard.tsx'
import { DelegateCard } from './DelegateCard.tsx'
import { GenericToolCard } from './GenericToolCard.tsx'
import { NewConversationCard } from './NewConversationCard.tsx'
import { OpenInPanelCard } from './OpenInPanelCard.tsx'
import { PermissionPrompt } from './PermissionPrompt.tsx'
import { PlanCard } from './PlanCard.tsx'
import { QuestionCard } from './QuestionCard.tsx'

/**
 * 有专用卡片的工具，按工具名查表；表中没有的工具使用 `GenericToolCard`。
 *
 * 派发任务的两个工具渲染为图，不使用折叠条目：它们各自是一条子会话的入口，
 * 产出的正文已在该子会话（或该 CLI 进程的输出流）中。`open_in_panel` 使用通用卡片，双击标题行打开或收起面板。
 * `ask_user` 渲染为问题卡片、`submit_plan` 渲染为计划卡片：执行中可作答，结束后只读。
 * `new_conversation` 使用通用卡片，成功后标题行末尾有打开新会话的按钮。`mark_chapter` 渲染为章节分隔线。
 * 任何卡片在等待权限确认时，下方显示确认（`PermissionPrompt`）。
 *
 * 本表只决定卡片的种类。是否独立成行、不并入工具组由 `lib/render-items.ts` 的 `STANDALONE` 决定：
 * 工具组的成员同样经本组件渲染，新增专用卡片不要求该工具独立成行。
 *
 * 用 `Map` 而不是对象字面量：工具名来自插件与 MCP，对象字面量按名取值会取到
 * `Object.prototype` 上的同名成员（如 `constructor`）。
 */
const TOOL_CARDS: ReadonlyMap<string, Component<{ item: TranscriptItem }>> = new Map([
  ['workflow', DelegateCard],
  ['subagent', DelegateCard],
  ['open_in_panel', OpenInPanelCard],
  ['new_conversation', NewConversationCard],
  [ASK_USER_TOOL, QuestionCard],
  [SUBMIT_PLAN_TOOL, PlanCard],
  [MARK_CHAPTER_TOOL, ChapterCard],
])

export function ToolCard(props: { item: TranscriptItem }) {
  const Card = TOOL_CARDS.get(props.item.toolName ?? '') ?? GenericToolCard
  return (
    <>
      <Card item={props.item} />
      <Show when={permissionPrompt(props.item)}>
        {(request) => <PermissionPrompt stepId={props.item.id} request={request()} />}
      </Show>
    </>
  )
}
