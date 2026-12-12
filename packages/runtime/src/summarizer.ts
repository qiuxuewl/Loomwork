/**
 * 摘要生成器：使用会话当前的 provider 档案，独立于主循环发送一次请求。
 *
 * 自动触发与手动 `/compact` 共用此实现。两份装配会逐渐偏离，且偏离难以
 * 发现：两条路径都能产出摘要，无法判断口径已经不同。
 */

import type { Summarizer } from '@qywork/agent'
import { buildAdapter, type ChatRequest, estimateText, type ProviderProfile } from '@qywork/ai'
import type { EffortLevel } from '@qywork/core'
import { sendPlainRequest } from './plain-request.ts'
import { summaryReferences } from './summary-references.ts'

export interface SummarizerOptions {
  /** 每次发起摘要时调用。轮次内的自动压缩返回本轮开始时的规格；手动压缩在发起时解析。 */
  profile: () => ProviderProfile
  /** 用户为当前「接口 × 模型」选择的思考档位；undefined 表示省略该字段，沿用模型默认值。 */
  effort?: () => EffortLevel | undefined
  /** 调用方的中断信号。未传入时只受流空闲判定约束。 */
  signal?: AbortSignal
  /** 重发前的等待。缺省为 `waitOrAbort`；测试注入以免按真实时间等待，与主循环的 `sleep` 相同。 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * 有意不带工具与冻结前缀：摘要任务只需输入文本、输出文本，附带工具 schema
 * 会使本次调用同样逼近容量上限，而该调用正是在容量已超出时发出的。
 *
 * 思考档位遵循用户选择：用户已选择时原样继承，未选择时省略该字段、沿用模型默认值。
 * 摘要任务不得为提速而在后台降低用户选择的档位，也不得发送关闭思考的参数。
 *
 * 发送、重发与记账规则与目标评估相同，见 `plain-request.ts`。
 *
 * 预算单位是 token，直接作为 `max_tokens` 申报。以 `max_tokens` 结束的调用返回
 * null：不完整的摘要比没有摘要更有害，因为它在形式上是完整的。
 */
export function makeSummarizer(opts: SummarizerOptions): Summarizer {
  return async (prompt, budgetTokens, trace) => {
    const preparationStartedAt = Date.now()
    const profile = opts.profile()
    const adapter = buildAdapter(profile)
    const selectedEffort = opts.effort?.()
    const effort =
      selectedEffort && adapter.spec.effortLevels.includes(selectedEffort)
        ? selectedEffort
        : undefined
    const willThink = effort !== undefined || adapter.spec.thinksByDefault

    const references = summaryReferences(prompt)
    const req: ChatRequest = {
      model: adapter.spec.id,
      system: [{ text: '你是会话摘要器。只输出摘要正文。' }],
      messages: [{ role: 'user', content: references.prompt }],
      tools: [],
      /*
       * 会思考的模型不能以正文预算作为 `max_tokens`。
       *
       * 思考与正文共用同一上限，而思考不进入投影；限制为正文预算时，
       * 模型在思考阶段即耗尽额度，正文未写完即被截断，整份作废
       * （实测 deepseek-v4-flash：一句话摘要消耗 259 个思考 token，
       * 正文只有 10 个字）。结果是摘要段始终失败，压缩退化为只有收纳段。
       *
       * 正文长度由提示词中的字数要求约束，此处只保证模型有足够的输出空间。
       * 不思考的模型的正文即全部输出，直接申报预算即可。
       */
      maxOutputTokens: willThink
        ? adapter.spec.maxOutputTokens
        : Math.min(adapter.spec.maxOutputTokens ?? budgetTokens, budgetTokens),
      ...(effort ? { effort } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }
    if (!trace) throw new Error('摘要请求缺少会话记账上下文')
    // 复原与估算只取正常结束的摘要：被截断或中途失败的正文不写入摘要长度统计。
    const restoredOf = (text: string, done: { stopReason: string } | undefined) =>
      done && (done.stopReason === 'end_turn' || done.stopReason === 'stop_sequence')
        ? references.restore(text.trim())
        : ''
    const { text, done } = await sendPlainRequest({
      adapter,
      req,
      trace,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      log: { scope: 'compaction', preparation: '摘要请求准备计时' },
      preparationStartedAt,
      textTokens: (body, end) => {
        const restored = restoredOf(body, end)
        return restored ? estimateText(restored, adapter.spec.density) : null
      },
    })
    if (!done || done.stopReason === 'max_tokens') return null
    if (done.stopReason !== 'end_turn' && done.stopReason !== 'stop_sequence') {
      throw new Error(
        done.refusal?.explanation || `摘要未完成：${done.rawStopReason || done.stopReason}`,
      )
    }
    return restoredOf(text, done) || null
  }
}
