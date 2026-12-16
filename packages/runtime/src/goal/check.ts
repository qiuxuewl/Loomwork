/**
 * 目标评估：一轮结束之后，由独立的模型依据对话记录判定完成条件是否满足。
 *
 * 评估请求不带工具，只读取对话中已经展示的内容（模型正文、工具调用与结果的摘录）。不要给评估模型工具：
 * 它能自行读取文件时，判定依据就不再是执行者展示出的证据，执行者无需展示结果也能被判为完成。
 *
 * 结论只有三种（未满足 / 已满足 / 不可能满足），由调用方据此改变目标状态（`server/run-control.ts`、
 * `qy exec`）；本模块不写目标，只发送请求并记录评估、逐请求账与花费。
 */

import { createSummaryTrace } from '@qywork/agent'
import {
  buildAdapter,
  type ChatRequest,
  estimateText,
  type TokenDensity,
  type WireMessage,
} from '@qywork/ai'
import type {
  ConversationId,
  Currency,
  Goal,
  GoalCheck,
  GoalVerdict,
  Message,
  RunId,
  RunUsage,
} from '@qywork/core'
import {
  getConversation,
  listMessages,
  listRuns,
  listSteps,
  nextRequestTurnIndex,
  recordGoalCheck,
  recordUsage,
  type Store,
} from '@qywork/store'
import { redactSecrets } from '@qywork/tools'
import { collectSecrets, type ModelRef, profileOf, type QyConfig } from '../config.ts'
import { type DoneEvent, sendPlainRequest } from '../plain-request.ts'
import { requestPersistence } from '../request-persistence.ts'
import { stepsToWireMessages } from '../transcript.ts'

/**
 * 评估输入中对话记录的上限（token）。取评估模型窗口的一半与该值中的较小者：评估每轮发送一次，
 * 按窗口取满时一次评估的花费与一轮执行相当。超出时从最早的内容开始省略。
 */
export const GOAL_CHECK_INPUT_TOKENS = 64_000

/** 单条工具结果与工具参数的摘录长度（字符）。超出部分保留首尾，中间省略。 */
const RESULT_CHARS = 2_000
const ARGUMENT_CHARS = 600
const TEXT_CHARS = 4_000

const SYSTEM = [
  '你是目标评估器。根据对话记录判断给定的完成条件是否已经满足。',
  '只依据对话记录中已经展示的内容判断：工具的执行结果、命令输出、文件内容与助手的陈述。助手声称已经完成而对话中没有展示相应结果时，判为未满足。',
  '条件在任何后续工作下都无法满足时判为不可能满足，例如条件自相矛盾、依赖的资源不存在且无法创建、条件中写明的上限已经用尽。',
  '只输出一行 JSON，不输出其他内容：{"verdict":"not_met|met|impossible","reason":"一句话说明依据"}',
].join('\n')

/** 评估所用的「接口 × 模型」：设置中选择的评估模型，未选择时为会话当前的接口与模型。 */
export function goalEvaluatorRef(config: QyConfig, store: Store, conversationId: ConversationId) {
  if (config.goalEvaluator) return config.goalEvaluator
  const conversation = getConversation(store, conversationId)
  if (!conversation?.provider) return null
  return { provider: conversation.provider, model: conversation.model } satisfies ModelRef
}

export interface GoalCheckInput {
  store: Store
  config: QyConfig
  goal: Goal
  /** 被评估的一轮：评估请求的逐请求记录挂在该轮之下，编号排在该轮已有的请求之后。 */
  runId: RunId
  workspaceId: string
  signal: AbortSignal
  /** 重发前的等待。测试注入以免按真实时间等待。 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * 发送一次评估，记录评估（`goal_checks`）与评估的花费（账本 `kind='goal_check'`），返回该条评估。
 *
 * 没有得到结论时记为 `failed`，原因为失败说明，不抛出：请求失败（含配置错误）、评估模型拒绝作答、输出达到上限、
 * 输出无法解析。不要把没有结论记为未满足：执行的一轮调用过工具时连续无工具调用的计数每轮归零（`goal/rules.ts`），
 * 评估模型持续拒绝或截断时目标没有终态。被中止时不记录评估、返回 null，已产生的花费照常记账：中止不撤销已经计费的请求。
 */
export async function evaluateGoal(input: GoalCheckInput): Promise<GoalCheck | null> {
  const { store, goal } = input
  const preparationStartedAt = Date.now()
  const ref = goalEvaluatorRef(input.config, store, goal.conversationId)
  const usage = emptyUsage('USD')
  let providerKind: string | null = null
  let verdict: GoalVerdict
  let reason: string
  try {
    if (!ref) throw new Error('该会话未记录所属接口，无法评估目标')
    const adapter = buildAdapter(profileOf(input.config, ref))
    providerKind = adapter.kind
    const spec = adapter.spec
    usage.currency = spec.pricing.currency ?? 'USD'
    const budget = Math.min(GOAL_CHECK_INPUT_TOKENS, Math.floor(spec.contextWindow / 2))
    const transcript = goalTranscript(store, goal.conversationId, budget, spec.density)
    const req: ChatRequest = {
      model: spec.id,
      system: [{ text: SYSTEM }],
      messages: [
        {
          role: 'user',
          content: `完成条件：\n${goal.objective}\n\n对话记录（最近部分）：\n${transcript}`,
        },
      ],
      tools: [],
      // 会思考的模型的思考与正文共用同一上限，按正文长度申报时正文在思考阶段即被截断。
      maxOutputTokens: spec.thinksByDefault
        ? spec.maxOutputTokens
        : Math.min(spec.maxOutputTokens ?? 1024, 1024),
      signal: input.signal,
    }
    const trace = createSummaryTrace(
      requestPersistence(store, input.config),
      input.runId,
      nextRequestTurnIndex(store, input.runId),
      adapter,
      usage,
      ref.provider,
      'goal_check',
    )
    const { text, done } = await sendPlainRequest({
      adapter,
      req,
      trace,
      signal: input.signal,
      ...(input.sleep ? { sleep: input.sleep } : {}),
      log: { scope: 'goal', preparation: '目标评估请求准备计时' },
      preparationStartedAt,
    })
    const unfinished = unfinishedReason(done)
    if (unfinished) throw new Error(unfinished)
    const parsed = parseGoalVerdict(text)
    if (!parsed) throw new Error(`评估结果无法解析：${excerpt(text.trim(), 200) || '（空）'}`)
    verdict = parsed.verdict
    reason = parsed.reason
  } catch (err) {
    verdict = 'failed'
    reason = redactSecrets(
      err instanceof Error ? err.message : String(err),
      collectSecrets(input.config),
    )
  }
  if (providerKind && usage.turns.length > 0) {
    recordUsage(store, {
      kind: 'goal_check',
      conversationId: goal.conversationId,
      workspaceId: input.workspaceId,
      model: ref!.model,
      provider: providerKind,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedTokens: usage.cachedTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningTokens: usage.reasoningTokens,
      cost: usage.cost,
      currency: usage.currency,
    })
  }
  if (input.signal.aborted) return null
  return recordGoalCheck(store, {
    goalId: goal.id,
    conversationId: goal.conversationId,
    runId: input.runId,
    verdict,
    reason,
    provider: ref?.provider ?? '',
    model: ref?.model ?? '',
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedTokens: usage.cachedTokens,
    cost: usage.cost,
    currency: usage.currency,
  })
}

/** 评估的响应没有正常结束时的说明；正常结束时为 null。 */
function unfinishedReason(done: DoneEvent | undefined): string | null {
  if (!done) return '评估的响应在给出终态之前结束'
  if (done.stopReason === 'end_turn' || done.stopReason === 'stop_sequence') return null
  if (done.stopReason === 'refusal') {
    const explanation = done.refusal?.explanation
    return explanation ? `评估模型拒绝作答：${explanation}` : '评估模型拒绝作答'
  }
  if (done.stopReason === 'max_tokens') return '评估输出达到上限，没有给出结论'
  return `评估未正常结束：${done.rawStopReason || done.stopReason}`
}

/**
 * 解析评估模型的输出：取第一个 `{` 到最后一个 `}` 之间的 JSON。结论不是三种之一、或原因为空时返回 null，
 * 由调用方记为评估失败并记录原文摘录。
 */
export function parseGoalVerdict(
  text: string,
): { verdict: Exclude<GoalVerdict, 'failed'>; reason: string } | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let value: unknown
  try {
    value = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const { verdict, reason } = value as { verdict?: unknown; reason?: unknown }
  if (verdict !== 'not_met' && verdict !== 'met' && verdict !== 'impossible') return null
  if (typeof reason !== 'string' || !reason.trim()) return null
  return { verdict, reason: excerpt(reason.trim(), 500) }
}

/**
 * 评估输入中的对话记录：从最近的内容向前取，直到估算 token 达到 `budget`。
 *
 * 逐轮读取 steps，从最后一轮向前，取满即停止：长会话的全部 steps 不必读入内存。
 * 每条用户消息、助手正文、工具调用与结果各为一段，工具结果与参数只保留摘录。
 */
export function goalTranscript(
  store: Store,
  conversationId: ConversationId,
  budget: number,
  density: TokenDensity,
): string {
  const messages = listMessages(store, conversationId)
  const byMessage = new Map<string, RunId[]>()
  for (const run of listRuns(store, conversationId)) {
    if (!run.userMessageId) continue
    const list = byMessage.get(run.userMessageId) ?? []
    list.push(run.id)
    byMessage.set(run.userMessageId, list)
  }
  const blocks: string[] = []
  let used = 0
  const take = (block: string): boolean => {
    const cost = estimateText(block, density)
    if (used + cost > budget && blocks.length > 0) return false
    blocks.push(block)
    used += cost
    return true
  }
  for (const message of messages.toReversed()) {
    for (const runId of (byMessage.get(message.id) ?? []).toReversed()) {
      for (const block of stepsToWireMessages(listSteps(store, runId)).flatMap(render).toReversed())
        if (!take(block)) return finish(blocks, true)
    }
    if (!take(messageBlock(message))) return finish(blocks, true)
  }
  return finish(blocks, false)
}

function finish(blocks: string[], truncated: boolean): string {
  const body = blocks.toReversed().join('\n\n')
  return truncated ? `（更早的内容已省略）\n\n${body}` : body
}

const ORIGIN_LABEL: Record<NonNullable<Message['origin']>, string> = {
  goal: '【系统】自动继续目标',
  subagent: '【子 agent 回执】',
  workflow: '【workflow 回执】',
  command: '【后台命令回执】',
}

function messageBlock(message: Message): string {
  // 目标轮次的消息是服务端生成的提示，条件原文已在评估输入的开头，不重复。
  if (message.origin === 'goal') return ORIGIN_LABEL.goal
  const head = message.origin ? ORIGIN_LABEL[message.origin] : '【用户】'
  return `${head}\n${excerpt(message.content, TEXT_CHARS)}`
}

function render(message: WireMessage): string[] {
  const text = plainText(message.content)
  if (message.role === 'context') return []
  if (message.role === 'user') return [`【用户】\n${excerpt(text, TEXT_CHARS)}`]
  if (message.role === 'tool') return [`【工具结果】\n${excerpt(text, RESULT_CHARS)}`]
  return [
    ...(text.trim() ? [`【助手】\n${excerpt(text, TEXT_CHARS)}`] : []),
    ...(message.toolCalls ?? []).map(
      (call) =>
        `【调用 ${call.name}】${excerpt(call.argumentsError ?? JSON.stringify(call.arguments), ARGUMENT_CHARS)}`,
    ),
  ]
}

function plainText(content: WireMessage['content']): string {
  if (typeof content === 'string') return content
  return content
    .map((block) =>
      block.type === 'text' ? block.text : block.type === 'image' ? '[图片]' : '[视频]',
    )
    .join('\n')
}

/** 超过 `max` 字符时保留开头与结尾，中间注明省略的字符数。 */
function excerpt(text: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return text
  const head = Math.floor(max * 0.6)
  const tail = max - head
  return `${chars.slice(0, head).join('')}\n…（省略 ${chars.length - max} 字符）…\n${chars.slice(-tail).join('')}`
}

function emptyUsage(currency: Currency): RunUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: 0,
    cost: 0,
    currency,
    turns: [],
  }
}
