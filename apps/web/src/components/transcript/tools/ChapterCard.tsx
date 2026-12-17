import { Show } from 'solid-js'
import type { TranscriptItem } from '../../../lib/store/index.ts'
import { chapterItem } from '../../../lib/turn-index.ts'
import { GenericToolCard } from './GenericToolCard.tsx'

/**
 * `mark_chapter`：章节分隔线，显示章节标题，摘要在悬停提示（`data-tip`）中。
 * `data-turn` 供会话索引按 id 找到该行并定位。不构成章节的调用（失败、标题为空）按通用卡片显示，失败原因在卡片中可见。
 */
export function ChapterCard(props: { item: TranscriptItem }) {
  return (
    <Show when={chapterItem(props.item)} fallback={<GenericToolCard item={props.item} />}>
      {(chapter) => (
        <div
          class="row chapter"
          data-turn={props.item.id}
          data-tip={chapter().summary || undefined}
        >
          <span class="chapter-title">{chapter().title}</span>
        </div>
      )}
    </Show>
  )
}
