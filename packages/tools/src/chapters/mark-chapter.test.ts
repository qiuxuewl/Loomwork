/** 覆盖 `chapters/mark-chapter.ts`：注册条件、标题校验、成功时的回执，以及 core 的 `chapterOf`。 */

import { describe, expect, test } from 'bun:test'
import { resolveAction, type ToolContext, ToolRegistry } from '@qywork/agent'
import { chapterOf } from '@qywork/core'
import { registerBuiltinTools } from '../index.ts'
import { markChapterTool } from './mark-chapter.ts'

const ctx = {} as ToolContext

describe('注册条件', () => {
  test('顶层会话注册章节工具，成员会话不注册', () => {
    const top = new ToolRegistry()
    registerBuiltinTools(top)
    expect(top.list().some((s) => s.name === 'mark_chapter')).toBe(true)

    const member = new ToolRegistry()
    registerBuiltinTools(member, undefined, { member: true })
    expect(member.list().some((s) => s.name === 'mark_chapter')).toBe(false)
  })
})

describe('标记章节', () => {
  test('标题与摘要去掉首尾空白；回执写明标题，并声明没有改变外部状态', async () => {
    const r = await markChapterTool.fn({ title: ' 代码调查 ', summary: ' 阅读入口与调用链 ' }, ctx)
    expect(r).toEqual({ status: 'success', message: '已标记章节「代码调查」', noEffect: true })
    expect(chapterOf({ title: ' 代码调查 ', summary: ' 阅读入口与调用链 ' })).toEqual({
      title: '代码调查',
      summary: '阅读入口与调用链',
    })
  })

  test('工具行的对象是章节标题', () => {
    const action = resolveAction(markChapterTool, { title: '测试验证' })
    expect(action).toMatchObject({ head: '章节管理', verb: '创建', object: '测试验证' })
  })

  test('标题为空时不构成章节，调用以未执行的失败结束', async () => {
    const r = await markChapterTool.fn({ title: '  ', summary: '摘要' }, ctx)
    expect(r).toMatchObject({ status: 'failure', executed: false })
    expect(chapterOf({ title: '  ' })).toBeNull()
    expect(chapterOf({ summary: '只有摘要' })).toBeNull()
    expect(chapterOf(undefined)).toBeNull()
  })

  test('没有摘要时摘要为空串', () => {
    expect(chapterOf({ title: '实现' })).toEqual({ title: '实现', summary: '' })
  })
})
