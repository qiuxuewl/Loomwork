/**
 * 覆盖 `ask/tool.ts` 与 `core/protocol/questions.ts`：注册条件（端口、成员会话）、问题形状的校验、
 * 卡片作答与输入框作答两种回答写入结果的方式，以及回答的校验。
 */

import { describe, expect, test } from 'bun:test'
import { Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { answerProblem, parseQuestions, type QuestionReply } from '@qywork/core'
import { registerBuiltinTools } from '../index.ts'
import { AskUserPort } from './port.ts'
import { askUserTool } from './tool.ts'

function ctx(port: AskUserPort, stepId: string | null = 'st_ask'): ToolContext {
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv_1',
    runId: 'rn',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    state: new Map(),
    sink: null,
    port: new Ports([provide(AskUserPort, port)]).get,
    signal: new AbortController().signal,
    emit: () => {},
    ...(stepId ? { stepId } : {}),
    requestPermission: async () => ({ allowed: true }),
  } as unknown as ToolContext
}

/** 记录收到的问题，并以给定的回答作答。 */
function answering(reply: QuestionReply) {
  const asked: { stepId: string; questions: unknown }[] = []
  const port: AskUserPort = {
    ask: async (input) => {
      asked.push(input)
      return reply
    },
  }
  return { asked, port }
}

const DB = {
  question: '用哪种数据库？',
  options: [
    { label: 'SQLite', description: '单文件，无需服务' },
    { label: 'PostgreSQL', description: '需要单独部署' },
  ],
  multi_select: false,
}
const FEATURES = {
  question: '首版包含哪些功能？',
  options: [
    { label: '登录', description: '' },
    { label: '导出', description: '' },
    { label: '统计', description: '' },
  ],
  multi_select: true,
}

describe('注册条件', () => {
  test('提供提问端口的顶层会话注册 ask_user；没有端口或是成员会话时不注册', () => {
    const port: AskUserPort = { ask: async () => ({ message: '' }) }
    const has = (ports: Ports, member?: boolean) => {
      const registry = new ToolRegistry()
      registerBuiltinTools(registry, ports, member ? { member } : {})
      return registry.has('ask_user')
    }
    expect(has(new Ports([provide(AskUserPort, port)]))).toBe(true)
    expect(has(new Ports())).toBe(false)
    expect(has(new Ports([provide(AskUserPort, port)]), true)).toBe(false)
  })
})

describe('提问与回答', () => {
  test('卡片作答：结果按问题列出所选选项的标签与用户输入的文字，data 写同一份回答', async () => {
    const { asked, port } = answering({
      answers: [{ selected: [1] }, { selected: [0, 2], text: '  另加暗色主题 ' }],
    })
    const r = await askUserTool.fn({ questions: [DB, FEATURES] }, ctx(port))
    expect(asked).toHaveLength(1)
    expect(asked[0]!.stepId).toBe('st_ask')
    expect(asked[0]!.questions).toEqual([
      {
        question: '用哪种数据库？',
        options: [
          { label: 'SQLite', description: '单文件，无需服务' },
          { label: 'PostgreSQL', description: '需要单独部署' },
        ],
        multiSelect: false,
      },
      {
        question: '首版包含哪些功能？',
        options: [
          { label: '登录', description: '' },
          { label: '导出', description: '' },
          { label: '统计', description: '' },
        ],
        multiSelect: true,
      },
    ])
    expect(r.status).toBe('success')
    expect(r.data).toEqual({
      answers: [
        { question: '用哪种数据库？', selected: ['PostgreSQL'] },
        { question: '首版包含哪些功能？', selected: ['登录', '统计'], text: '另加暗色主题' },
      ],
    })
    expect(r.message).toBe(
      '用户的回答：\n1. 用哪种数据库？\n   选择：PostgreSQL\n2. 首版包含哪些功能？\n   选择：登录、统计\n   用户输入：另加暗色主题',
    )
  })

  test('只输入文字不选选项时，结果只有用户输入的文字', async () => {
    const { port } = answering({ answers: [{ selected: [], text: 'MySQL' }] })
    const r = await askUserTool.fn({ questions: [DB] }, ctx(port))
    expect(r.data).toEqual({
      answers: [{ question: '用哪种数据库？', selected: [], text: 'MySQL' }],
    })
    expect(r.message).toBe('用户的回答：\n1. 用哪种数据库？\n   用户输入：MySQL')
  })

  test('输入框作答：结果写明用户没有选择选项，附消息正文', async () => {
    const { port } = answering({ message: '先不用数据库，存 JSON 文件' })
    const r = await askUserTool.fn({ questions: [DB] }, ctx(port))
    expect(r.status).toBe('success')
    expect(r.data).toEqual({ message: '先不用数据库，存 JSON 文件' })
    expect(r.message).toBe('用户没有选择选项，在输入框中回复：\n先不用数据库，存 JSON 文件')
  })

  test('问题形状不合法时不提问，返回原因', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ questions: [] }, 'questions 须为 1–4 个问题'],
      [{ questions: [DB, DB, DB, DB, DB] }, 'questions 须为 1–4 个问题'],
      [{ questions: [{ ...DB, options: [DB.options[0]] }] }, '第 1 个问题的选项须为 2–4 个'],
      [
        { questions: [{ ...DB, options: [...FEATURES.options, ...DB.options] }] },
        '第 1 个问题的选项须为 2–4 个',
      ],
      [{ questions: [DB, { ...DB, question: ' ' }] }, '第 2 个问题缺少 question'],
      [
        { questions: [{ ...DB, options: [DB.options[0], DB.options[0]] }] },
        '第 1 个问题的选项标签重复：SQLite',
      ],
    ]
    for (const [args, reason] of cases) {
      const { asked, port } = answering({ message: '' })
      const r = await askUserTool.fn(args, ctx(port))
      expect(r.status).toBe('failure')
      expect(r.executed).toBe(false)
      expect(r.message).toBe(`问题未发出：${reason}`)
      expect(asked).toHaveLength(0)
    }
  })

  test('没有 step id 时不提问：回答按 step 寻址，界面无法关联卡片', async () => {
    const { asked, port } = answering({ message: '' })
    const r = await askUserTool.fn({ questions: [DB] }, ctx(port, null))
    expect(r.status).toBe('failure')
    expect(asked).toHaveLength(0)
  })
})

describe('回答的校验', () => {
  const parsed = parseQuestions({ questions: [DB, FEATURES] })
  if (!parsed.ok) throw new Error(parsed.message)
  const qs = parsed.questions

  test('每题有选项或文字、单选最多一项、序号在范围内时合法', () => {
    expect(answerProblem(qs, [{ selected: [0] }, { selected: [], text: '都要' }])).toBeNull()
    expect(answerProblem(qs, [{ selected: [], text: 'x' }, { selected: [0, 1, 2] }])).toBeNull()
  })

  test('不合法的回答给出原因', () => {
    expect(answerProblem(qs, [{ selected: [0] }])).toBe('回答数与问题数不一致')
    expect(answerProblem(qs, 'x')).toBe('回答数与问题数不一致')
    expect(answerProblem(qs, [{ selected: [0, 1] }, { selected: [0] }])).toBe(
      '第 1 个问题只能选择一项',
    )
    expect(answerProblem(qs, [{ selected: [0] }, { selected: [], text: '  ' }])).toBe(
      '第 2 个问题未作答',
    )
    expect(answerProblem(qs, [{ selected: [2] }, { selected: [0] }])).toBe(
      '第 1 个问题的选项序号无效',
    )
    expect(answerProblem(qs, [{ selected: [0] }, { selected: [1, 1] }])).toBe(
      '第 2 个问题的选项序号无效',
    )
    expect(answerProblem(qs, [{ selected: [0] }, { selected: [0], text: 3 }])).toBe(
      '第 2 个问题的文字无效',
    )
  })
})
