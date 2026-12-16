/**
 * 章节：模型在工作转入不同阶段时调用 `mark_chapter` 标记的分界。
 *
 * 章节没有独立的存储，就是该次工具调用的 step：会话流把它显示为分隔线，会话索引把它列为条目，
 * 早于已加载内容的章节由服务端从同一账本投影（历史页的 `earlierTurns`）。
 */

/** 章节工具的注册名。工具、会话流的卡片表、会话索引与服务端的索引投影都取这一个值。 */
export const MARK_CHAPTER_TOOL = 'mark_chapter'

export interface Chapter {
  title: string
  /** 没有摘要时为空串。 */
  summary: string
}

/**
 * 由章节工具的调用参数得出章节；标题为空时为 null。
 * 工具、界面与服务端的索引投影都调用本函数：各写一份时，界面可能显示一个工具已拒绝的章节。
 */
export function chapterOf(args: Record<string, unknown> | null | undefined): Chapter | null {
  const title = typeof args?.title === 'string' ? args.title.trim() : ''
  if (!title) return null
  const summary = typeof args?.summary === 'string' ? args.summary.trim() : ''
  return { title, summary }
}
