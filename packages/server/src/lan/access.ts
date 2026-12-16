/**
 * 远程访问（局域网直连）：按配置启停局域网监听器，管理配对码、设备清单、限速与已配对设备的连接。
 * 不经云端；外部地址由用户自建的反向代理或隧道提供，本模块只把它写入二维码。
 *
 * 不变量：
 * - 设置只保存在配置的 `lanAccess` 中（经 `writeConfig` 写入）；监听器的启停只由 `sync` 按配置决定。
 *   配置每次落盘后都调用 `sync`（`server.ts` 的 `watchConfig`），经 `/api/config` 保存时同样生效。
 * - 关闭时停止监听器并断开全部连接，作废当前配对码。
 * - 吊销设备时关闭该设备的全部 WebSocket；之后的 HTTP 请求由 `Pairing.verify` 拒绝。
 * - 监听失败（端口被占用、无权限）时记录原因并由快照报告，开关保持开启；下一次 `sync`（如修改端口）重试。
 */

import { networkInterfaces } from 'node:os'
import { BROWSER_VIEW_PATH, log } from '@qywork/core'
import type { LanAccessConfig, QyConfig } from '@qywork/runtime'
import { writeConfig } from '../api/config.ts'
import { json } from '../api/types.ts'
import { withCors } from '../http-util.ts'
import { type LanAddress, lanAddresses, pickAddress } from './addresses.ts'
import { type PairingCode, PairingCodes } from './codes.ts'
import { type DeviceRegistry, deviceLabel, type LanDevice } from './devices.ts'
import { FailureLimiter } from './limiter.ts'

/** 未设置端口时局域网监听器的端口：主监听器缺省为 7717，相邻一个。 */
export const LAN_DEFAULT_PORT = 7718

/** 配对接口：只在局域网监听器上存在，免令牌（`server.ts` 在鉴权之前交给 `LanAccess.handle`）。 */
export const LAN_PAIR_PATH = '/api/pair'

/**
 * 配对请求体的字节上限。正文只有 6 位配对码；不要改为读取整个请求体：监听器的上限按附件上传设定（4 GiB），
 * 该接口免令牌，按监听器的上限读入内存时，未配对的设备以一个请求即可使进程内存增长数 GiB。
 */
const PAIR_BODY_LIMIT = 1024

/** 按上限读取请求体：声明的长度或实际读取的字节超过 `limit` 时停止读取并返回 null。 */
async function readLimited(req: Request, limit: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > limit) return null
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export interface LanListener {
  stop(): void
}

/** 已配对设备的连接：吊销时按 `data.device` 关闭。 */
export interface DeviceSocket {
  data: { device: string | null }
  close(code?: number, reason?: string): void
}

export interface LanAccessDeps {
  config: QyConfig
  devices: DeviceRegistry
  /** 本机的名称，配对页显示。 */
  hostName: string
  /**
   * 在 `port` 上启动局域网监听器，失败时抛出。为 null 时不监听，设置照常读写：
   * 只有 `qy serve` 提供远程访问，理由见 `ServeOptions.lanHost`。
   */
  listen: ((port: number) => LanListener) | null
}

export interface LanSnapshot {
  enabled: boolean
  port: number
  /** 监听器正在运行。开启而未运行时 `error` 是原因。 */
  listening: boolean
  error: string | null
  addresses: LanAddress[]
  address: string | null
  externalUrl: string | null
  /** 访问地址：填写了外部地址时为它，否则为本机地址加端口；没有可用地址时为 null。 */
  url: string | null
  /** 当前的配对码；`url` 是二维码的内容（访问地址加配对码），没有访问地址时为 null。 */
  code: (PairingCode & { url: string | null }) | null
  devices: LanDevice[]
}

function listenError(err: unknown, port: number): string {
  const code = (err as NodeJS.ErrnoException).code
  if (code === 'EADDRINUSE') return `端口 ${port} 已被占用`
  if (code === 'EACCES') return `无权监听端口 ${port}`
  return `无法监听端口 ${port}：${err instanceof Error ? err.message : String(err)}`
}

/** 设置页提交的修改：`null` 或空串表示清除该项。 */
function applyPatch(current: LanAccessConfig, patch: unknown): LanAccessConfig | string {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) return '缺少设置内容'
  const next: Record<string, unknown> = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (key !== 'enabled' && key !== 'port' && key !== 'address' && key !== 'externalUrl') {
      return `未知的设置项：${key}`
    }
    if (key === 'enabled') {
      if (value === true) next.enabled = true
      else delete next.enabled
    } else if (value === null || value === '') delete next[key]
    else if (key === 'externalUrl' && typeof value === 'string') {
      next[key] = value.trim().replace(/\/+$/, '')
    } else next[key] = typeof value === 'string' ? value.trim() : value
  }
  return next as LanAccessConfig
}

export class LanAccess {
  private running: { port: number; listener: LanListener } | null = null
  private error: string | null = null
  private readonly sockets = new Set<DeviceSocket>()
  private readonly codes = new PairingCodes()
  private readonly limiter = new FailureLimiter()

  constructor(private readonly deps: LanAccessDeps) {}

  sync(): void {
    const cfg = this.deps.config.lanAccess
    const listen = cfg?.enabled === true ? this.deps.listen : null
    const port = cfg?.port ?? LAN_DEFAULT_PORT
    if (listen && this.running?.port === port) return
    this.halt()
    if (!listen) {
      this.codes.clear()
      return
    }
    try {
      this.running = { port, listener: listen(port) }
      log.info('lan', '远程访问已开启', { port })
    } catch (err) {
      this.error = listenError(err, port)
      log.warn('lan', `远程访问无法开启：${this.error}`)
    }
  }

  snapshot(): LanSnapshot {
    const cfg = this.deps.config.lanAccess ?? {}
    const port = cfg.port ?? LAN_DEFAULT_PORT
    const addresses = lanAddresses(networkInterfaces())
    const address = pickAddress(addresses, cfg.address)
    const url = cfg.externalUrl ?? (address ? `http://${address}:${port}` : null)
    const code = this.codes.active(Date.now())
    return {
      enabled: cfg.enabled === true,
      port,
      listening: this.running !== null,
      error: this.error,
      addresses,
      address,
      externalUrl: cfg.externalUrl ?? null,
      url,
      code: code && { ...code, url: url && `${url}/#p=${code.code}` },
      devices: this.deps.devices.list(),
    }
  }

  /**
   * 写入设置。启停由配置落盘后的 `sync` 完成（`watchConfig`），此处不再调用：调用两次时，监听失败的同一端口被尝试两次。
   * 内容不合法时返回问题列表，不写入、不改变运行状态。
   */
  async update(patch: unknown): Promise<string[] | null> {
    let invalid: string | null = null
    const result = await writeConfig(this.deps.config, (current) => {
      const next = applyPatch(current.lanAccess ?? {}, patch)
      if (typeof next === 'string') {
        invalid = next
        return current
      }
      const { lanAccess: _lanAccess, ...rest } = current
      return Object.keys(next).length ? { ...rest, lanAccess: next } : rest
    })
    if (invalid) return [invalid]
    if (result instanceof Response) return [`配置写入失败（${result.status}）`]
    if ('problems' in result) return result.problems
    return null
  }

  /** 生成新的配对码，旧码作废。监听器未运行时返回 null：没有设备能使用这个码。 */
  issueCode(): LanSnapshot | null {
    if (!this.running) return null
    this.codes.issue(Date.now())
    return this.snapshot()
  }

  /** 吊销一台设备并断开它的全部连接。设备不存在时返回 false。 */
  revoke(id: string): boolean {
    if (!this.deps.devices.remove(id, Date.now())) return false
    for (const ws of this.sockets) if (ws.data.device === id) ws.close(1008, 'revoked')
    log.info('lan', '设备已吊销', { device: id })
    return true
  }

  /** 局域网监听器上的连接：打开时登记，关闭时移除。 */
  attach(ws: DeviceSocket): void {
    this.sockets.add(ws)
  }

  detach(ws: DeviceSocket): void {
    this.sockets.delete(ws)
  }

  /** 来源地址是否处于限速中。处于限速中时不校验令牌，见 `limiter.ts`。 */
  limited(from: string): boolean {
    return this.limiter.limited(from, Date.now())
  }

  /** 记录一次鉴权失败。 */
  failed(from: string): void {
    this.limiter.fail(from, Date.now())
  }

  /**
   * 局域网监听器的请求入口，位于远程监听器共同的 404 边界之后：配对接口免令牌；需要令牌的路径先查限速，
   * 答复 401 的请求计入限速。`/stream` 的令牌在 hello 帧中校验，失败由 `server.ts` 调用 `failed` 计入。
   */
  async handle(
    req: Request,
    from: string,
    next: () => Promise<Response | undefined>,
  ): Promise<Response | undefined> {
    const { pathname } = new URL(req.url)
    if (pathname === LAN_PAIR_PATH) return withCors(await this.pair(req, from))
    const guarded =
      pathname === '/stream' ||
      pathname === BROWSER_VIEW_PATH ||
      (pathname.startsWith('/api/') && pathname !== '/api/health')
    if (guarded && this.limited(from)) {
      return withCors(json({ error: 'rate_limited', message: '尝试次数过多，请稍后再试' }, 429))
    }
    const res = await next()
    if (res?.status === 401) this.failed(from)
    return res
  }

  /**
   * 配对接口。GET 返回本机名称（配对页据此判定本页可以配对）；POST 以配对码换取设备令牌。
   * 码错误、过期或已使用都答复 401，不区分原因：区分时对方可以得知当前是否有有效的码。
   */
  async pair(req: Request, from: string): Promise<Response> {
    if (req.method === 'GET') return json({ name: this.deps.hostName })
    if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405)
    if (this.limited(from)) {
      return json({ error: 'rate_limited', message: '尝试次数过多，请稍后再试' }, 429)
    }
    const text = await readLimited(req, PAIR_BODY_LIMIT)
    if (text === null) {
      this.failed(from)
      return json({ error: 'payload_too_large', message: '请求体过大' }, 413)
    }
    let body: { code?: unknown } | null = null
    try {
      body = JSON.parse(text) as { code?: unknown } | null
    } catch {}
    const code = typeof body?.code === 'string' ? body.code.trim() : ''
    const now = Date.now()
    if (!this.codes.redeem(code, now)) {
      this.failed(from)
      return json({ error: 'invalid_code', message: '配对码无效或已过期' }, 401)
    }
    const { device, token } = this.deps.devices.add(
      deviceLabel(req.headers.get('user-agent') ?? ''),
      now,
    )
    log.info('lan', '设备已配对', { device: device.id, name: device.name })
    return json({ token, device })
  }

  stop(): void {
    this.halt()
    this.codes.clear()
    this.deps.devices.flush(Date.now())
  }

  private halt(): void {
    this.running?.listener.stop()
    this.running = null
    this.error = null
    this.sockets.clear()
  }
}
