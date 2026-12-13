/**
 * 模型在一轮之中向用户提出的带选项问题（`ask_user` 工具）与用户的回答。
 *
 * 不设「问题出现」事件：问题随 `tool.started` 的 `args` 送达界面，回答随 `tool.finished` 的 `outcome.data` 返回，
 * 刷新后由历史页的同一条 step 重建。另发一条事件即在两处表达同一事实。
 * 回答只有一条指令（`question.answer`）；输入框发送的消息在服务端交给同一张等待表（`server/src/questions/table.ts`）。
 *
 * 问题的形状由 `parseQuestions` 一处判定，工具与界面都调用它：两处各写一份时，界面可能显示一张工具随即拒绝的卡片。
 */

import type { ConversationId } from '../domain/ids.ts'

/** 提问工具的注册名。工具、界面的卡片表与待回答判定都取这一个值。 */
export const ASK_USER_TOOL = 'ask_user'

/** 一次调用的问题数上限。 */
export const QUESTIONS_MAX = 4
/** 每个问题的选项数下限与上限。 */
export const OPTIONS_MIN = 2
export const OPTIONS_MAX = 4

export interface QuestionOption {
  label: string
  /** 选择该项的结果。可以为空串。 */
  description: string
}

export interface UserQuestion {
  /** 问题本身，界面显示为该问题的标题。 */
  question: string
  options: QuestionOption[]
  multiSelect: boolean
}

/**
 * 对一个问题的回答：所选选项的序号（从 0 起）与用户输入的文字，两者至少有一项。
 * 单选的问题最多选一项。
 */
export interface QuestionAnswer {
  selected: number[]
  text?: string
}

/** 一次提问得到的回答：在卡片上逐题作答，或在输入框中直接发送一条消息。 */
export type QuestionReply = { answers: QuestionAnswer[] } | { message: string }

/**
 * `ask_user` 成功结果的 `data`。选项写标签而不写序号：模型与历史回看都直接读取它，不需要再对照参数。
 */
export type QuestionResult =
  | { answers: { question: string; selected: string[]; text?: string }[] }
  | { message: string }

/** 用户在问题卡片上提交回答。按 step 寻址：问题已结束（已回答、已停止）时服务端以 `conflict` 拒绝。 */
export interface QuestionAnswerCommand {
  type: 'question.answer'
  conversationId: ConversationId
  /** 提问的 step id，即 `ask_user` 的 `tool.started.stepId`。 */
  stepId: string
  answers: QuestionAnswer[]
}

/** 按工具参数解析问题。参数不合法时返回原因，原因原样交给模型改正。 */
export function parseQuestions(
  args: Record<string, unknown>,
): { ok: true; questions: UserQuestion[] } | { ok: false; message: string } {
  const raw = args.questions
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > QUESTIONS_MAX) {
    return { ok: false, message: `questions 须为 1–${QUESTIONS_MAX} 个问题` }
  }
  const questions: UserQuestion[] = []
  for (const [i, item] of raw.entries()) {
    const at = `第 ${i + 1} 个问题`
    const q = item && typeof item === 'object' ? (item as Record<string, unknown>) : {}
    const question = typeof q.question === 'string' ? q.question.trim() : ''
    if (!question) return { ok: false, message: `${at}缺少 question` }
    const options = Array.isArray(q.options) ? q.options : []
    if (options.length < OPTIONS_MIN || options.length > OPTIONS_MAX) {
      return { ok: false, message: `${at}的选项须为 ${OPTIONS_MIN}–${OPTIONS_MAX} 个` }
    }
    const parsed: QuestionOption[] = []
    for (const option of options) {
      const o = option && typeof option === 'object' ? (option as Record<string, unknown>) : {}
      const label = typeof o.label === 'string' ? o.label.trim() : ''
      if (!label) return { ok: false, message: `${at}有选项缺少 label` }
      if (parsed.some((p) => p.label === label)) {
        return { ok: false, message: `${at}的选项标签重复：${label}` }
      }
      parsed.push({
        label,
        description: typeof o.description === 'string' ? o.description.trim() : '',
      })
    }
    questions.push({ question, options: parsed, multiSelect: q.multi_select === true })
  }
  return { ok: true, questions }
}

/**
 * 回答不合法时返回原因，合法时返回 null。`answers` 来自网络，按未知值检查。
 * 服务端据此拒绝指令，界面据此决定「提交」是否可用，两处使用同一判定。
 */
export function answerProblem(questions: readonly UserQuestion[], answers: unknown): string | null {
  if (!Array.isArray(answers) || answers.length !== questions.length) return '回答数与问题数不一致'
  for (const [i, q] of questions.entries()) {
    const at = `第 ${i + 1} 个问题`
    const a = answers[i] as { selected?: unknown; text?: unknown } | null
    const selected = a?.selected
    if (
      !Array.isArray(selected) ||
      selected.some((n) => !Number.isInteger(n) || n < 0 || n >= q.options.length) ||
      new Set(selected).size !== selected.length
    ) {
      return `${at}的选项序号无效`
    }
    if (a?.text !== undefined && typeof a.text !== 'string') return `${at}的文字无效`
    if (!q.multiSelect && selected.length > 1) return `${at}只能选择一项`
    if (!selected.length && !(a?.text ?? '').trim()) return `${at}未作答`
  }
  return null
}
