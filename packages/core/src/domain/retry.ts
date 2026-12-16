/**
 * 自动重试的间隔与等待，共两套：
 * - 暂时故障的间隔表（`TRANSIENT_RETRY_DELAYS_MS`）：系统提示写给模型的重试间隔取自 `retryScheduleText`，
 *   模型据此重新运行回执报告暂时故障的工具调用。
 * - 重发的退避（`RESEND_LIMIT`、`resendDelay`）：对话请求（顶层会话与子 agent）一轮之内的重发，以及生成的提交与
 *   素材上传被限流、连接失败或上传得到暂时不可用答复后的重试。对话请求遇到暂时故障时按同一退避持续重发，
 *   不设次数上限（`agent/loop/attempt.ts`）；其余调用方以 `RESEND_LIMIT` 为次数上限。
 *
 * 暂时故障指请求得到了表示暂时无法处理的应答（429 限流、5xx），或连接在请求发出之前失败。
 * 请求发出之后没有任何应答时远端可能已经受理并计费，不属于暂时故障，不得按本间隔重新提交。
 */

/** 模型自行重试暂时故障的工具调用之前的等待：30 秒、2 分钟、5 分钟。只用于提示词（`retryScheduleText`）。 */
export const TRANSIENT_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 300_000]

/**
 * 抖动比例，只向后延。不要去除：同一批同时被拒的请求按相同间隔等待，会在同一时刻再次超出限额。
 */
const JITTER = 0.1

/** 间隔表前 `count` 项的中文写法（全部为「30 秒、2 分钟、5 分钟」），用于提示词。 */
export function retryScheduleText(count = TRANSIENT_RETRY_DELAYS_MS.length): string {
  return TRANSIENT_RETRY_DELAYS_MS.slice(0, count)
    .map((ms) => (ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${ms / 1000} 秒`))
    .join('、')
}

/** 请求被拒绝后的一次自动重试等待：第几次、上限与上次失败的原因。等待期间远端没有受理请求。 */
export interface RetryWait {
  attempt: number
  max: number
  reason: string
}

/**
 * 重试的显示文字，对话请求的重试提示、画布卡片的状态标签与悬停提示、生成工具的进度共用：
 * `retryAttemptText` 有上限时为「第 N/M 次重试」，没有上限（对话请求）时为「第 N 次重试」；
 * `retryCauseText` 为「上次失败：原因」。
 */
export function retryAttemptText(retry: { attempt: number; max?: number }): string {
  return retry.max === undefined
    ? `第 ${retry.attempt} 次重试`
    : `第 ${retry.attempt}/${retry.max} 次重试`
}

export function retryCauseText(reason: string): string {
  return `上次失败：${reason}`
}

/**
 * 被限流或连接中断后按退避原样重发的次数上限。生成的提交与素材上传的重试（`ai/media/http.ts`）、以对话接口生成的请求
 * （`runtime/chat-generate/run.ts`）与摘要等独立请求（`runtime/plain-request.ts`）以它为上限，生成一侧按失败的类别各自计数。
 * 对话请求（`agent/loop/attempt.ts`）遇到暂时故障时不受该上限约束，持续重发直到成功或用户停止；
 * 模型拒绝在重发达到该次数后结束本轮。几处共用该值与 `resendDelay`。
 *
 * 取 5 的依据是 2026-08-22 的一次实测：长思考请求 11/11 在 `reasoning_content`
 * 输出中途以 EOF 结束（无 `finish_reason`、无 `[DONE]`、无网络错误），短请求正常结束。
 * 中断的是上游的某条线路而不是整条链路，重发一次不足以恢复。
 */
export const RESEND_LIMIT = 5

/** 重发退避的首个间隔。对端故障的恢复为秒级，更短的首个间隔等于不退避地反复请求对端。 */
const RESEND_BACKOFF_BASE_MS = 4_000

/**
 * 单次退避上限。重发前依次等待约 4、8、16、30 秒，之后每次 30 秒。
 *
 * 不要调高：对话请求在对端恢复之前持续重发，单次等待越长，对端恢复与本轮重新发出请求之间的间隔越长。
 * 被拒的请求没有受理，30 秒一次不构成密集请求；同时等待的多轮由 `agent/send-limit.ts` 在对端恢复后逐个放行。
 */
const RESEND_BACKOFF_MAX_MS = 30_000

/** 按上游给出的 Retry-After 等待的上限。超过时等待该上限后重发，避免一次请求长时间处于等待状态。 */
const RETRY_AFTER_MAX_MS = 60_000

/**
 * 第 `resends` 次重发（从 0 起）之前的等待毫秒数。对话请求的重发与生成的重试只经本函数计算等待，两处不另行处理 Retry-After。
 * - 退避间隔：4 秒起每次加倍，不超过 30 秒，另加至多十分之一的随机延后，使同时被拒的多个请求错开重发时刻。
 * - 上游给出等待时间（`retryAfterMs`）时按其等待，不短于退避间隔，不超过 60 秒。给出 0 时按退避间隔：
 *   立即重发会在数毫秒内用尽次数。
 */
export function resendDelay(resends: number, retryAfterMs: number | null): number {
  const step = Math.min(RESEND_BACKOFF_BASE_MS * 2 ** resends, RESEND_BACKOFF_MAX_MS)
  const backoff = Math.round(step * (1 + Math.random() * JITTER))
  return Math.max(backoff, Math.min(retryAfterMs ?? 0, RETRY_AFTER_MAX_MS))
}

/**
 * 等待 `ms` 毫秒。`signal` 中止时立即以中止原因拒绝并清除计时器：用户停止时重试随之取消，
 * 不在停止之后再发出请求。
 */
export function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}
