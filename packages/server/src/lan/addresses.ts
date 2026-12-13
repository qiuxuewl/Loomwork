/**
 * 访问地址的候选：本机网卡上可供局域网设备连入的 IPv4 地址。
 *
 * 只排序、不替用户排除：装有 VPN 或虚拟网卡的机器上，按网卡名排除时虚拟网卡与真实网卡可能同分，
 * 按默认路由选择时选中的是代理网卡（ARCHITECTURE.md 第 9 节）。排序只决定缺省项，候选全部列出，由用户选择。
 */

import type { NetworkInterfaceInfo } from 'node:os'

export interface LanAddress {
  /** 网卡名，供用户区分同网段的真实网卡与虚拟网卡。 */
  name: string
  address: string
}

/** 私有网段在前（192.168/16、10/8、172.16/12），其余在后；同一档内保持网卡的枚举顺序。 */
function rank(address: string): number {
  const [a, b] = address.split('.').map(Number) as [number, number]
  if (a === 192 && b === 168) return 0
  if (a === 10) return 1
  if (a === 172 && b >= 16 && b <= 31) return 2
  return 3
}

/** 排除回环、IPv6 与链路本地地址（169.254/16：未取得 DHCP 地址时由系统自行分配，其他设备无法经它连入）。 */
export function lanAddresses(
  interfaces: Readonly<Record<string, readonly NetworkInterfaceInfo[] | undefined>>,
): LanAddress[] {
  const found: LanAddress[] = []
  for (const [name, infos] of Object.entries(interfaces)) {
    for (const info of infos ?? []) {
      if (info.family !== 'IPv4' || info.internal || info.address.startsWith('169.254.')) continue
      found.push({ name, address: info.address })
    }
  }
  return found
    .map((a, i) => ({ a, i }))
    .sort((x, y) => rank(x.a.address) - rank(y.a.address) || x.i - y.i)
    .map(({ a }) => a)
}

/** 用户选定的地址仍在本机时使用它，否则取排序第一的候选；没有候选时为 null。 */
export function pickAddress(candidates: readonly LanAddress[], preferred?: string): string | null {
  return candidates.find((c) => c.address === preferred)?.address ?? candidates[0]?.address ?? null
}
