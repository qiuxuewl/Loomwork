/**
 * 已配对设备的清单，落盘于全局数据目录的 `lan-devices.json`。
 *
 * 不变量：
 * - 只保存令牌的 SHA-256，明文只在配对时交给设备一次。令牌是 32 字节随机数，按哈希查找不泄露可利用的信息。
 * - 内存中的清单是本进程的唯一状态，每次增删整份写入文件（先写临时文件再重命名）。
 * - 最近访问时刻每次鉴权都更新内存，距上次写入满 `SEEN_PERSIST_MS` 才写入文件：
 *   每个请求都写文件时，页面加载数十个资源即写数十次。进程退出前由 `flush` 写入。
 * - 文件无法解析或版本不符时按空清单处理并记录日志：已配对的设备需要重新配对，服务照常启动。
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { log } from '@qywork/core'
import { generateToken } from '../pairing.ts'

export const LAN_DEVICES_SCHEMA_VERSION = 1
const SEEN_PERSIST_MS = 60_000

export interface LanDevice {
  id: string
  name: string
  pairedAt: number
  /** 最近一次鉴权通过的时刻；配对后尚未访问过时为 null。 */
  lastSeenAt: number | null
}

interface StoredDevice extends LanDevice {
  tokenHash: string
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function isStoredDevice(v: unknown): v is StoredDevice {
  const d = v as Partial<StoredDevice> | null
  return (
    typeof d === 'object' &&
    d !== null &&
    typeof d.id === 'string' &&
    typeof d.name === 'string' &&
    typeof d.tokenHash === 'string' &&
    typeof d.pairedAt === 'number' &&
    (d.lastSeenAt === null || typeof d.lastSeenAt === 'number')
  )
}

function load(path: string): StoredDevice[] {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    log.error('lan', `设备清单无法读取，按空清单处理：${String(err)}`)
    return []
  }
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; devices?: unknown }
    if (
      parsed.version === LAN_DEVICES_SCHEMA_VERSION &&
      Array.isArray(parsed.devices) &&
      parsed.devices.every(isStoredDevice)
    ) {
      return parsed.devices
    }
  } catch {}
  log.error('lan', '设备清单的格式不符，按空清单处理，已配对的设备需要重新配对', { path })
  return []
}

export class DeviceRegistry {
  private devices: StoredDevice[]
  private persistedAt = 0
  private dirty = false

  constructor(private readonly path: string) {
    this.devices = load(path)
  }

  list(): LanDevice[] {
    return this.devices.map(({ tokenHash: _hash, ...d }) => d)
  }

  /** 登记一台设备并返回它的令牌明文；之后只能校验，无法再取得明文。 */
  add(name: string, now: number): { device: LanDevice; token: string } {
    const token = generateToken()
    const device: LanDevice = { id: crypto.randomUUID(), name, pairedAt: now, lastSeenAt: null }
    this.devices = [...this.devices, { ...device, tokenHash: hashToken(token) }]
    this.save(now)
    return { device, token }
  }

  remove(id: string, now: number): boolean {
    const next = this.devices.filter((d) => d.id !== id)
    if (next.length === this.devices.length) return false
    this.devices = next
    this.save(now)
    return true
  }

  /** 令牌对应的设备 id，并记录最近访问时刻；没有对应设备时为 null。 */
  verify(token: string, now: number): string | null {
    const hash = hashToken(token)
    const device = this.devices.find((d) => d.tokenHash === hash)
    if (!device) return null
    device.lastSeenAt = now
    this.dirty = true
    if (now - this.persistedAt >= SEEN_PERSIST_MS) this.persistSeen(now)
    return device.id
  }

  /** 写入尚未落盘的最近访问时刻。 */
  flush(now: number): void {
    if (this.dirty) this.persistSeen(now)
  }

  private persistSeen(now: number): void {
    try {
      this.save(now)
    } catch (err) {
      log.error('lan', `设备清单写入失败：${String(err)}`)
    }
  }

  private save(now: number): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.${crypto.randomUUID()}.tmp`
    try {
      const body = { version: LAN_DEVICES_SCHEMA_VERSION, devices: this.devices }
      writeFileSync(temporary, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
      renameSync(temporary, this.path)
    } finally {
      rmSync(temporary, { force: true })
    }
    this.persistedAt = now
    this.dirty = false
  }
}

/** 按 User-Agent 生成设备名（系统 · 浏览器），供设备清单区分各台设备。无法识别时为「未知设备」。 */
export function deviceLabel(ua: string): string {
  const system = [
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/HarmonyOS/, 'HarmonyOS'],
    [/Android/, 'Android'],
    [/Windows/, 'Windows'],
    [/Macintosh|Mac OS X/, 'Mac'],
    [/Linux/, 'Linux'],
  ] as const
  const browser = [
    [/MicroMessenger/, '微信'],
    [/EdgA?\/|EdgiOS/, 'Edge'],
    [/Firefox|FxiOS/, 'Firefox'],
    [/CriOS|Chrome\//, 'Chrome'],
    [/Safari\//, 'Safari'],
  ] as const
  const parts = [system, browser]
    .map((table) => table.find(([re]) => re.test(ua))?.[1])
    .filter((p): p is NonNullable<typeof p> => p !== undefined)
  return parts.length ? parts.join(' · ') : '未知设备'
}
