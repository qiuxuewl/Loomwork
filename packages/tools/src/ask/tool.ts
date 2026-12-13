/**
 * 向用户提问：在一轮之中提出带选项的问题，本轮等待回答后继续。
 *
 * 与 `write_todos` 的受阻分工：受阻结束本轮，用于需要用户在对话之外完成的操作；本工具不结束本轮，用于需要用户作出的选择。
 * 问题与回答都写入本次调用的 step（参数与结果），历史中可回看。
 */

import type { ToolOutcome, ToolSpec } from '@qywork/agent'
import {
  ASK_USER_TOOL,
  OPTIONS_MAX,
  OPTIONS_MIN,
  parseQuestions,
  QUESTIONS_MAX,
  type QuestionReply,
  type QuestionResult,
  type UserQuestion,
} from '@qywork/core'
import { AskUserPort } from './port.ts'

export const askUserTool: ToolSpec = {
  name: ASK_USER_TOOL,
  description:
    `向用户提出 1–${QUESTIONS_MAX} 个问题，每个问题附 ${OPTIONS_MIN}–${OPTIONS_MAX} 个选项。调用后本轮暂停，用户作答后回答作为本次调用的结果返回，随后继续执行。` +
    '用户可以选择选项，也可以不选而输入文字；用户在输入框直接发送的消息同样作为回答，结果中写明。' +
    '用于需要用户在几种做法之间作出选择、且无法依据已有信息判断哪一种更接近用户意图的情形。选项写可直接执行的做法，description 写选择它的结果。' +
    '需要用户在对话之外完成的操作（登录、验证码、扫码、开关）不使用本工具，用 write_todos 标为 blocked。',
  parameters: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: 1,
        maxItems: QUESTIONS_MAX,
        description: `1–${QUESTIONS_MAX} 个问题，按提问顺序排列`,
        items: {
          type: 'object',
          properties: {
            question: { type: 'string', description: '问题本身，一句话' },
            options: {
              type: 'array',
              minItems: OPTIONS_MIN,
              maxItems: OPTIONS_MAX,
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string', description: '选项名称，简短，同一问题内不重复' },
                  description: { type: 'string', description: '选择该项的结果' },
                },
                required: ['label', 'description'],
                additionalProperties: false,
              },
            },
            multi_select: { type: 'boolean', description: '为 true 时可以选择多项' },
          },
          required: ['question', 'options', 'multi_select'],
          additionalProperties: false,
        },
      },
    },
    required: ['questions'],
    additionalProperties: false,
  },
  verb: '询问',
  object: (args) => {
    const parsed = parseQuestions(args)
    if (!parsed.ok) return null
    return parsed.questions.length === 1
      ? parsed.questions[0]!.question
      : `${parsed.questions.length} 个问题`
  },
  category: 'ask',
  facet: '提问',
  summary: '向用户提出带选项的问题',
  // 只把问题交给界面，没有外部副作用。
  permissionEffect: 'internal_control',
  parallelSafe: false,

  requires: [AskUserPort],
  async fn(args, ctx) {
    const port = ctx.port(AskUserPort)
    if (!port) {
      // 正常情况下不会执行到此处：没有该端口时本工具不注册。
      return { status: 'failure' as const, executed: false, message: '本次执行无法向用户提问' }
    }
    const parsed = parseQuestions(args)
    if (!parsed.ok) {
      return {
        status: 'failure' as const,
        executed: false,
        message: `问题未发出：${parsed.message}`,
        errorKind: 'invalid_tool_arguments',
      }
    }
    // 回答按 step 寻址；无法取得 step id 时界面无法关联卡片，如实报告而不是等待一个无法作答的问题。
    if (!ctx.stepId) {
      return {
        status: 'failure' as const,
        executed: false,
        message: '无法取得本次调用的 step id，问题未发出',
      }
    }
    const reply = await port.ask({ stepId: ctx.stepId, questions: parsed.questions }, ctx.signal)
    return replyOutcome(parsed.questions, reply)
  },
}

/** 回答的结果：`message` 是模型读取的回答原文，`data` 是界面回看所用的同一份回答。 */
function replyOutcome(questions: readonly UserQuestion[], reply: QuestionReply): ToolOutcome {
  if ('message' in reply) {
    const data: QuestionResult = { message: reply.message }
    return {
      status: 'success',
      message: `用户没有选择选项，在输入框中回复：\n${reply.message}`,
      data,
    }
  }
  const answers = questions.map((q, i) => {
    const a = reply.answers[i]!
    const text = a.text?.trim()
    return {
      question: q.question,
      selected: a.selected.map((n) => q.options[n]!.label),
      ...(text ? { text } : {}),
    }
  })
  const lines = answers.map((a, i) => {
    const parts = [
      ...(a.selected.length ? [`选择：${a.selected.join('、')}`] : []),
      ...(a.text ? [`用户输入：${a.text}`] : []),
    ]
    return `${i + 1}. ${a.question}\n${parts.map((p) => `   ${p}`).join('\n')}`
  })
  const data: QuestionResult = { answers }
  return { status: 'success', message: `用户的回答：\n${lines.join('\n')}`, data }
}
