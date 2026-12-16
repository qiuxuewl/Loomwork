/** 覆盖 `turn-index.ts`：索引项（用户输入与章节）的取法、摘要、章节的判定与当前项的判定。 */
import { expect, test } from 'bun:test'
import type { ConversationTurnRef } from '@qywork/core'
import type { TranscriptItem } from './store/index.ts'
import { activeTurn, chapterItem, turnIds, turnPreview } from './turn-index.ts'

const item = (id: string, kind: TranscriptItem['kind'], text = ''): TranscriptItem =>
  ({ id, kind, text }) as TranscriptItem

const chapter = (
  id: string,
  args: Record<string, unknown>,
  status: TranscriptItem['status'] = 'success',
): TranscriptItem => ({ id, kind: 'tool', text: '', toolName: 'mark_chapter', args, status })

const items: TranscriptItem[] = [
  item('u1', 'user', '第一个\n问题'),
  item('k1', 'thinking', '思考内容'),
  chapter('c1', { title: '代码调查', summary: '阅读入口' }),
  item('t1', 'text', '## 标题\n**加粗**的 `回复`'),
  item('r1', 'receipt', '子任务回执'),
  item('u2', 'user', '第二个问题'),
  chapter('c2', { title: '已中断' }, 'failure'),
  chapter('c3', { title: ' ' }),
  { ...item('u3', 'user'), attachments: [{ path: 'C:/a.png', name: 'a.png' }] } as TranscriptItem,
  chapter('c4', { title: '验证' }, 'running'),
  item('t3', 'text', '第三段回复'),
]

const earlier: ConversationTurnRef[] = [
  { kind: 'user', id: 'e1', text: '更早的  第一问', reply: '**更早**的回复' },
  { kind: 'chapter', id: 'ec', title: '更早的章节', summary: '更早的摘要' },
  { kind: 'user', id: 'e2', text: '更早的第二问', reply: '' },
]

test('索引项为未加载的条目加已加载的用户消息与章节，回执、失败的调用与标题为空的调用不计入', () => {
  expect(turnIds(earlier, items)).toEqual(['e1', 'ec', 'e2', 'u1', 'c1', 'u2', 'u3', 'c4'])
})

test('摘要取用户消息开头与其后第一段回复，回复去掉 Markdown 标记；其间的章节不截断', () => {
  expect(turnPreview(earlier, items, 'u1')).toEqual({
    title: '第一个 问题',
    reply: '标题 加粗的 回复',
    chapter: false,
  })
})

test('下一条用户消息之前没有回复时，回复为空串', () => {
  expect(turnPreview(earlier, items, 'u2')).toEqual({
    title: '第二个问题',
    reply: '',
    chapter: false,
  })
})

test('只有附件的消息以附件名为标题', () => {
  expect(turnPreview(earlier, items, 'u3')).toEqual({
    title: 'a.png',
    reply: '第三段回复',
    chapter: false,
  })
})

test('章节的摘要为标题与章节摘要；运行中的章节同样是索引项', () => {
  expect(turnPreview(earlier, items, 'c1')).toEqual({
    title: '代码调查',
    reply: '阅读入口',
    chapter: true,
  })
  expect(turnPreview(earlier, items, 'c4')).toEqual({ title: '验证', reply: '', chapter: true })
})

test('未加载的条目取历史页带来的标题与回复，章节取标题与摘要', () => {
  expect(turnPreview(earlier, items, 'e1')).toEqual({
    title: '更早的 第一问',
    reply: '更早的回复',
    chapter: false,
  })
  expect(turnPreview(earlier, items, 'ec')).toEqual({
    title: '更早的章节',
    reply: '更早的摘要',
    chapter: true,
  })
})

test('id 不是用户消息或章节时没有摘要', () => {
  expect(turnPreview(earlier, items, 't1')).toBeNull()
  expect(turnPreview(earlier, items, 'c2')).toBeNull()
})

test('章节的判定：只认未失败的章节工具调用，标题为空或其他工具不是章节', () => {
  expect(chapterItem(chapter('x', { title: ' 实现 ' }))).toEqual({ title: '实现', summary: '' })
  expect(chapterItem(chapter('x', { title: '实现' }, 'failure'))).toBeNull()
  expect(chapterItem(chapter('x', {}))).toBeNull()
  expect(chapterItem({ ...chapter('x', { title: '实现' }), toolName: 'read_file' })).toBeNull()
})

test('当前项是顶边不低于判定线的最后一项', () => {
  expect(activeTurn([10, 300, 900], 400)).toBe(1)
  expect(activeTurn([10, 300, 900], 900)).toBe(2)
  expect(activeTurn([500, 800], 400)).toBe(0)
  expect(activeTurn([], 400)).toBe(-1)
})
