/**
 * 一次性配对码：同一时刻只有一个，生成新码即作废旧码。
 *
 * 不变量：
 * - 有效期 `PAIRING_CODE_TTL_MS`，兑换成功一次即作废：截图或旁观者看到的码只在这段时间内、只对第一台设备有效。
 * - 同一个码输错 `PAIRING_CODE_ATTEMPTS` 次即作废。6 位数字共 10^6 种，每个码至多被尝试该次数，
 *   试中的概率不随来源地址的数量增加；按地址的限速（`limiter.ts`）另外限制频率。
 * - 比较使用定长算法（`timingSafeEqual`），不按字符提前返回。
 */

import { timingSafeEqual } from '../pairing.ts'

export const PAIRING_CODE_TTL_MS = 5 * 60_000
export const PAIRING_CODE_ATTEMPTS = 5
const DIGITS = 6

export interface PairingCode {
  code: string
  expiresAt: number
}

/** 均匀分布的 6 位数字：丢弃落在 2^32 末尾不足一整轮的取值，取模不产生偏差。 */
function randomCode(): string {
  const range = 10 ** DIGITS
  const limit = Math.floor(2 ** 32 / range) * range
  const buf = new Uint32Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    const n = buf[0] as number
    if (n < limit) return String(n % range).padStart(DIGITS, '0')
  }
}

export class PairingCodes {
  private current: (PairingCode & { failures: number }) | null = null

  constructor(private readonly generate: () => string = randomCode) {}

  issue(now: number): PairingCode {
    const code = { code: this.generate(), expiresAt: now + PAIRING_CODE_TTL_MS }
    this.current = { ...code, failures: 0 }
    return code
  }

  /** 当前有效的码；已过期时作废并返回 null。 */
  active(now: number): PairingCode | null {
    if (this.current && now >= this.current.expiresAt) this.current = null
    return this.current && { code: this.current.code, expiresAt: this.current.expiresAt }
  }

  /** 兑换：码正确且有效时作废并返回 true；错误时计数，达到上限即作废。 */
  redeem(candidate: string, now: number): boolean {
    const current = this.active(now) && this.current
    if (!current) return false
    if (timingSafeEqual(candidate, current.code)) {
      this.current = null
      return true
    }
    current.failures++
    if (current.failures >= PAIRING_CODE_ATTEMPTS) this.current = null
    return false
  }

  clear(): void {
    this.current = null
  }
}
