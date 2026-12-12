/**
 * 一轮之外的单次模型请求：不带工具、输入文本、输出文本。压缩的摘要请求与目标评估请求共用本函数。
 *
 * 两类请求的发送规则必须相同：与主请求同一个在途名额（`sendLimiter`）、同一套暂时故障的重发规则、
 * 同一套逐请求记账。各自实现时，其中一处修改重发规则而另一处不改，不会产生任何报错。
 */

import {
  concurrencyRejected,
  type SendOutcome,
  type SummaryTrace,
  sendLane,
  sendLimiter,
  transientErrorCode,
} from '@qywork/agent'
import {
  type ChatRequest,
  failureDiagnostics,
  type LlmAdapter,
  ProviderError,
  type ProviderEvent,
  type ProviderUsage,
  providerContentKind,
} from '@qywork/ai'
import { log, RESEND_LIMIT, resendDelay, waitOrAbort } from '@qywork/core'

export type DoneEvent = Extract<ProviderEvent, { type: 'done' }>

export interface PlainRequestOptions {
  adapter: LlmAdapter
  req: ChatRequest
  trace: SummaryTrace
  /** 调用方的中断信号。未传入时只受流空闲判定约束。 */
  signal?: AbortSignal
  /** 重发前的等待。缺省为 `waitOrAbort`；测试注入以免按真实时间等待。 */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** 日志分类与准备计时的说明，例如 `compaction` 与「摘要请求准备计时」。 */
  log: { scope: string; preparation: string }
  /** 本次准备开始的时刻，计入第一次尝试的准备计时；重发时取重发前的时刻。 */
  preparationStartedAt: number
  /**
   * 正常接收完毕时写入请求行的正文估算 token。摘要请求按复原后的摘要正文估算，其余请求返回 null。
   * `done` 缺失表示流在取得终态之前结束。
   */
  textTokens?: (text: string, done: DoneEvent | undefined) => number | null
}

/**
 * 发送一次请求并读完响应，返回正文与终态事件。暂时故障（连接失败、空闲超时、上游暂时不可用、限流）
 * 按主请求的规则重发：同一失败码集合（`transientErrorCode`）、同一次数上限与退避（`RESEND_LIMIT`、
 * `resendDelay`）。不可重发或次数用尽时抛出最后一次的错误。
 *
 * 不设时限，与主请求相同：响应结束由传输层判定。不要另设总时长或静默上限：慢速或长时间思考的回复
 * 并非无响应，中止它等于作废一次已经计费的正常调用。
 */
export async function sendPlainRequest(
  opts: PlainRequestOptions,
): Promise<{ text: string; done: DoneEvent | undefined }> {
  const { adapter, req, trace } = opts
  let preparationStartedAt = opts.preparationStartedAt
  for (let resends = 0; ; resends++) {
    let text = ''
    let done: DoneEvent | undefined
    let usage: ProviderUsage | null = null
    const requestId = trace.open(req, adapter, resends)
    // 请求登记晚于提示词处理；按请求号补充准备起点，其余时刻取自逐请求账本。
    log.info(opts.log.scope, opts.log.preparation, { requestId, preparationStartedAt })
    let providerEvents = 0
    let lastEventAt = Date.now()
    // 在账本行写入之后、发出之前取得名额，排队时间不计入发出时刻。规则与主请求相同（`attempt.ts`）。
    let release: ((outcome: SendOutcome) => void) | null = null
    try {
      const granted = await sendLimiter.acquire(
        sendLane(adapter),
        opts.signal ?? new AbortController().signal,
      )
      release = granted
      for await (const ev of adapter.stream(req)) {
        // 适配器在请求体装配完成后、调用传输层前报告 request_prepared。
        if (ev.type === 'request_prepared') {
          trace.sent(requestId)
          continue
        }
        if (ev.type === 'response_started') {
          trace.headers(requestId, ev.headersAt, ev.cloudRequestId ?? null)
          continue
        }
        providerEvents++
        lastEventAt = Date.now()
        if (providerEvents === 1) trace.firstEvent(requestId)
        const kind = providerContentKind(ev)
        if (kind !== null && 'at' in ev) trace.content(requestId, ev.at, kind)
        if (ev.type === 'text_delta') text += ev.delta
        else if (ev.type === 'done') done = ev
        else if (ev.type === 'usage') {
          usage = ev.usage
        }
      }
      granted('completed')
    } catch (err) {
      release?.(concurrencyRejected(err) ? 'concurrency_rejected' : 'failed')
      const pe = err instanceof ProviderError ? err : null
      const aborted = opts.signal?.aborted === true
      // 非 2xx 响应的响应头不经过 `response_started`，其时刻只记录在传输读数中。规则与主请求相同。
      if (pe?.transport?.headersAt != null) {
        trace.headers(requestId, pe.transport.headersAt, pe.transport.cloudRequestId ?? null)
      }
      // 与主请求使用同一套终态：被拒绝为 rejected，其余情况（流被截断、中断、连接断开）均为 uncertain。
      trace.settle(
        requestId,
        pe?.rejected ? 'rejected' : 'uncertain',
        pe?.usage ?? usage,
        aborted ? null : (pe?.code ?? 'internal_error'),
        done?.rawStopReason,
        aborted ? null : err instanceof Error ? err.message : String(err),
      )
      const transient = !aborted && pe !== null && transientErrorCode(pe.code)
      const resend = transient && resends < RESEND_LIMIT
      const backoffMs = resend ? resendDelay(resends, pe.retryAfterMs) : null
      const at = resend ? Date.now() : null
      trace.diagnostic(requestId, {
        ...failureDiagnostics(err),
        providerEvents,
        silentMs: Math.max(0, Date.now() - lastEventAt),
        assistantChars: text.length,
        toolCallCount: 0,
        retry: {
          decision: aborted
            ? 'interrupted'
            : resend
              ? 'resend'
              : transient
                ? 'limit_exhausted'
                : 'not_retryable',
          attempt: resend ? resends + 1 : null,
          max: RESEND_LIMIT,
          backoffMs,
          at,
        },
      })
      if (!resend || backoffMs === null) throw err
      await (opts.sleep ?? waitOrAbort)(backoffMs, opts.signal ?? new AbortController().signal)
      if (opts.signal?.aborted) throw err
      preparationStartedAt = Date.now()
      continue
    }

    trace.settle(
      requestId,
      'received',
      usage,
      null,
      done?.rawStopReason,
      null,
      opts.textTokens?.(text, done) ?? null,
    )
    return { text, done }
  }
}
