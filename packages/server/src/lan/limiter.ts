/**
 * 按来源地址的失败限速：一个地址在 `FAILURE_WINDOW_MS` 内失败 `FAILURE_LIMIT` 次后，到窗口结束前该地址的鉴权与配对请求一律答复 429，
 * 不再校验令牌或配对码。
 *
 * 受限期间不校验是限速成立的前提：受限时仍校验并区分结果，对方照常逐个尝试，只是答复的状态码不同。
 * 代价是与对方共用出口地址的设备（同一反向代理之后的全部设备）在窗口结束前同样无法访问。
 */

export const FAILURE_LIMIT = 10
export const FAILURE_WINDOW_MS = 60_000

/** 记录的地址数超过该值时先清除窗口已结束的记录，使内存不随来源地址的数量增长。 */
const PRUNE_AT = 1024

export class FailureLimiter {
  private readonly entries = new Map<string, { count: number; since: number }>()

  limited(key: string, now: number): boolean {
    const e = this.entries.get(key)
    if (!e) return false
    if (now - e.since >= FAILURE_WINDOW_MS) {
      this.entries.delete(key)
      return false
    }
    return e.count >= FAILURE_LIMIT
  }

  fail(key: string, now: number): void {
    const e = this.entries.get(key)
    if (e && now - e.since < FAILURE_WINDOW_MS) {
      e.count++
      return
    }
    if (this.entries.size >= PRUNE_AT) {
      for (const [k, v] of this.entries)
        if (now - v.since >= FAILURE_WINDOW_MS) this.entries.delete(k)
    }
    this.entries.set(key, { count: 1, since: now })
  }
}
