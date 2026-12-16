/**
 * 章节标记：工作转入明显不同的阶段时，模型标记一个新章节。
 *
 * 执行只校验标题，不写入其他存储：章节就是本次调用的 step，会话流的分隔线与会话索引的条目都由它投影。
 */

import type { ToolSpec } from '@qywork/agent'
import { chapterOf, MARK_CHAPTER_TOOL } from '@qywork/core'

export const markChapterTool: ToolSpec = {
  name: MARK_CHAPTER_TOOL,
  description:
    '标记会话的一个新章节：会话中在此处显示一条带标题的分隔线，会话索引列出该章节，用户点击即可跳转到此处。' +
    '工作转入明显不同的阶段时调用，例如调查结束转入实现、修复完成转入验证、用户转向与之前无关的新请求。' +
    '回复会话的第一条消息时不标记。一条会话通常有 3 至 8 个章节；不为单个步骤或每次工具调用标记。',
  parameters: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: '章节标题：简短的名词短语，例如「代码调查」「登录缺陷修复」「测试验证」',
      },
      summary: { type: 'string', description: '一句话概括本章节的工作；可省略' },
    },
    required: ['title'],
    additionalProperties: false,
  },
  verb: '创建',
  object: (a) => chapterOf(a)?.title ?? null,
  category: 'chapter',
  facet: '章节',
  summary: '在会话中标记一个新章节',
  targetExtractor: () => null,
  // 只记录一个分界，不访问工作区也不访问网络，不应弹出权限请求。
  permissionEffect: 'internal_control',
  parallelSafe: true,

  async fn(args) {
    const chapter = chapterOf(args)
    if (!chapter) return { status: 'failure', executed: false, message: '章节标题不能为空' }
    // 不改变任何外部状态：连续重复标记同一章节由连续无进展判定计数（`provablyNoEffect`）。
    return { status: 'success', message: `已标记章节「${chapter.title}」`, noEffect: true }
  },
}
