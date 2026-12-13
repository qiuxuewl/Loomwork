/**
 * 覆盖范围：`addresses.ts`（访问地址的候选与选择）、`codes.ts`（一次性配对码）、`limiter.ts`（按来源地址的失败限速）。
 * 经 `serve()` 装配的行为见 `access.test.ts`。
 */

import { describe, expect, test } from 'bun:test'
import type { NetworkInterfaceInfo } from 'node:os'
import { lanAddresses, pickAddress } from './addresses.ts'
import { PAIRING_CODE_ATTEMPTS, PAIRING_CODE_TTL_MS, PairingCodes } from './codes.ts'
import { FAILURE_LIMIT, FAILURE_WINDOW_MS, FailureLimiter } from './limiter.ts'

function v4(address: string, internal = false): NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  }
}

function v6(address: string): NetworkInterfaceInfo {
  return {
    address,
    netmask: 'ffff:ffff:ffff:ffff::',
    family: 'IPv6',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: `${address}/64`,
    scopeid: 0,
  }
}

describe('访问地址', () => {
  test('排除回环、IPv6 与链路本地地址；私有网段在前，同一档内保持网卡顺序', () => {
    const found = lanAddresses({
      'Loopback Pseudo-Interface 1': [v4('127.0.0.1', true)],
      singbox_tun: [v4('172.19.0.1')],
      'vEthernet (WSL)': [v4('172.28.64.1')],
      以太网: [v4('169.254.10.2')],
      tailscale0: [v4('100.101.102.103'), v6('fd7a:115c::1')],
      WLAN: [v4('192.168.1.23'), v6('fe80::1')],
      'VMware Network Adapter VMnet8': [v4('192.168.137.1')],
      corp: [v4('10.8.0.6')],
    })
    expect(found.map((a) => a.address)).toEqual([
      '192.168.1.23',
      '192.168.137.1',
      '10.8.0.6',
      '172.19.0.1',
      '172.28.64.1',
      '100.101.102.103',
    ])
    expect(found[0]).toEqual({ name: 'WLAN', address: '192.168.1.23' })
  })

  test('用户选定的地址仍在本机时使用它，不在时取排序第一的候选；没有候选时为 null', () => {
    const found = lanAddresses({ WLAN: [v4('192.168.1.23')], vmnet: [v4('192.168.137.1')] })
    expect(pickAddress(found, '192.168.137.1')).toBe('192.168.137.1')
    expect(pickAddress(found, '192.168.9.9')).toBe('192.168.1.23')
    expect(pickAddress(found)).toBe('192.168.1.23')
    expect(pickAddress(lanAddresses({ lo: [v4('127.0.0.1', true)] }))).toBeNull()
  })
})

describe('配对码', () => {
  test('6 位数字，一次使用；生成新码即作废旧码', () => {
    expect(new PairingCodes().issue(0).code).toMatch(/^\d{6}$/)
    const sequence = ['111111', '222222']
    const codes = new PairingCodes(() => sequence.shift() ?? '')
    expect(codes.issue(0)).toEqual({ code: '111111', expiresAt: PAIRING_CODE_TTL_MS })
    codes.issue(10)
    expect(codes.redeem('111111', 20)).toBe(false)
    expect(codes.redeem('222222', 20)).toBe(true)
    expect(codes.redeem('222222', 30)).toBe(false)
    expect(codes.active(30)).toBeNull()
  })

  test('过期后无效', () => {
    const codes = new PairingCodes(() => '123456')
    codes.issue(1000)
    expect(codes.active(1000 + PAIRING_CODE_TTL_MS - 1)?.code).toBe('123456')
    expect(codes.redeem('123456', 1000 + PAIRING_CODE_TTL_MS)).toBe(false)
    expect(codes.active(1000)).toBeNull()
  })

  test(`同一个码输错 ${PAIRING_CODE_ATTEMPTS} 次即作废，之后正确的码同样无效`, () => {
    const codes = new PairingCodes(() => '123456')
    codes.issue(0)
    for (let i = 0; i < PAIRING_CODE_ATTEMPTS - 1; i++)
      expect(codes.redeem('000000', 1)).toBe(false)
    expect(codes.active(1)?.code).toBe('123456')
    expect(codes.redeem('000000', 1)).toBe(false)
    expect(codes.active(1)).toBeNull()
    expect(codes.redeem('123456', 2)).toBe(false)
  })
})

describe('失败限速', () => {
  test(`同一地址在窗口内失败 ${FAILURE_LIMIT} 次后受限，窗口结束后恢复；其他地址不受影响`, () => {
    const limiter = new FailureLimiter()
    for (let i = 0; i < FAILURE_LIMIT - 1; i++) limiter.fail('10.0.0.2', i)
    expect(limiter.limited('10.0.0.2', 100)).toBe(false)
    limiter.fail('10.0.0.2', 100)
    expect(limiter.limited('10.0.0.2', 100)).toBe(true)
    expect(limiter.limited('10.0.0.3', 100)).toBe(false)
    expect(limiter.limited('10.0.0.2', FAILURE_WINDOW_MS)).toBe(false)
    limiter.fail('10.0.0.2', FAILURE_WINDOW_MS)
    expect(limiter.limited('10.0.0.2', FAILURE_WINDOW_MS)).toBe(false)
  })
})
