/**
 * 令牌端点与传输层的令牌来源。
 *
 * 授权码换取令牌与续期经同一个 `requestTokens`。续期只在两种时机发生：访问令牌将在 `EXPIRY_MARGIN_MS` 内过期，
 * 或服务以 401 拒绝了当前令牌；每次最多续期一次，失败时删除该服务的登录信息，该服务显示为需要登录，不重复尝试。
 */

import type { HttpServerSpec } from '@qywork/core'
import type { McpBearer } from '../transport.ts'
import { isSecureUrl } from './discovery.ts'
import {
  forgetLogin,
  type OAuthClient,
  type OAuthEntry,
  type OAuthTokens,
  readEntry,
  serverKey,
  writeEntry,
} from './store.ts'

/** 提前续期的余量：请求发出到服务校验之间令牌不应过期。 */
const EXPIRY_MARGIN_MS = 60_000

const TOKEN_TIMEOUT_MS = 30_000

/** 授权服务以错误响应拒绝了令牌请求（授权码无效、刷新令牌失效等）。网络错误不属于此类。 */
export class TokenRequestRejected extends Error {}

/** 配置中已填写 `Authorization` 请求头：用户的显式配置优先，该服务不使用 OAuth。 */
export function hasAuthorizationHeader(spec: HttpServerSpec): boolean {
  return Object.keys(spec.headers ?? {}).some((name) => name.toLowerCase() === 'authorization')
}

/**
 * 向令牌端点发送一次请求。客户端认证按注册结果：有密钥时按 `client_secret_basic`（RFC 7591 的默认值）或
 * `client_secret_post`，没有密钥时只发送 `client_id`。`previous` 是续期前的令牌：响应中没有新的刷新令牌时沿用它的。
 */
export async function requestTokens(
  target: { tokenEndpoint: string; resource: string; client: OAuthClient },
  grant: Record<string, string>,
  previous?: OAuthTokens,
): Promise<OAuthTokens> {
  const { client } = target
  const body = new URLSearchParams({ ...grant, resource: target.resource })
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  }
  const basic = client.secret !== undefined && client.authMethod !== 'client_secret_post'
  if (basic) {
    const pair = `${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret ?? '')}`
    headers.authorization = `Basic ${Buffer.from(pair).toString('base64')}`
  } else {
    body.set('client_id', client.id)
    if (client.secret !== undefined) body.set('client_secret', client.secret)
  }
  const res = await fetch(target.tokenEndpoint, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  })
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok) {
    const error = typeof json?.error === 'string' ? json.error : `HTTP ${res.status}`
    const detail = typeof json?.error_description === 'string' ? `：${json.error_description}` : ''
    // 只有 400 与 401 是授权服务对该请求的裁决（RFC 6749 第 5.2 节）。5xx、429 等是暂时故障：
    // 按拒绝处理时续期一次失败即删除登录信息，用户须重新登录。
    if (res.status === 400 || res.status === 401) {
      throw new TokenRequestRejected(`授权服务拒绝了令牌请求（${error}）${detail}`)
    }
    throw new Error(`授权服务暂时无法处理令牌请求（HTTP ${res.status}）${detail}`)
  }
  const access = json?.access_token
  if (typeof access !== 'string' || !access) {
    throw new TokenRequestRejected('授权服务的响应中没有访问令牌')
  }
  const type = json?.token_type
  if (typeof type === 'string' && type.toLowerCase() !== 'bearer') {
    throw new TokenRequestRejected(`授权服务返回的令牌类型不是 Bearer：${type}`)
  }
  const refresh = typeof json?.refresh_token === 'string' ? json.refresh_token : previous?.refresh
  const lifetime = Number(json?.expires_in)
  return {
    access,
    ...(refresh ? { refresh } : {}),
    ...(Number.isFinite(lifetime) && lifetime > 0
      ? { expiresAt: Date.now() + lifetime * 1000 }
      : {}),
    signedInAt: previous?.signedInAt ?? Date.now(),
  }
}

/** 进行中的续期，按服务地址：同一服务的并发请求共用一次续期，不各自消耗刷新令牌。 */
const renewing = new Map<string, Promise<string | null>>()

/**
 * 服务拒绝了 `rejected`，或它即将过期：用刷新令牌续期一次。保存的令牌已不是 `rejected` 时（另一个请求或进程已续期）
 * 直接返回保存的令牌。没有刷新令牌或授权服务拒绝续期时删除登录信息并返回 null；网络错误抛出，登录信息保留。
 */
function renew(url: string, rejected: string): Promise<string | null> {
  const key = serverKey(url)
  const running = renewing.get(key)
  if (running) return running
  const task = (async () => {
    const entry: OAuthEntry | undefined = readEntry(url)
    if (!entry) return null
    const { tokens } = entry
    if (tokens.access !== rejected) return tokens.access
    if (!tokens.refresh) {
      forgetLogin(url)
      return null
    }
    try {
      const next = await requestTokens(
        entry,
        { grant_type: 'refresh_token', refresh_token: tokens.refresh },
        tokens,
      )
      // 续期期间退出登录或重新登录时不写入：按续期之前读取的登录信息写入会恢复已删除的登录。
      const current = readEntry(url)
      if (current?.tokens.access !== rejected) return current?.tokens.access ?? null
      writeEntry(url, { ...entry, tokens: next })
      return next.access
    } catch (err) {
      if (!(err instanceof TokenRequestRejected)) throw err
      forgetLogin(url)
      return null
    }
  })().finally(() => renewing.delete(key))
  renewing.set(key, task)
  return task
}

/** HTTP 传输的令牌来源。配置中已填写 `Authorization` 请求头的服务返回 null。 */
export function bearerFor(spec: HttpServerSpec): McpBearer | null {
  // 非回环的 http 地址不携带令牌：令牌以明文传输。登录在同一条件下拒绝（`beginMcpLogin`）。
  if (hasAuthorizationHeader(spec) || !isSecureUrl(spec.url)) return null
  return {
    async token() {
      const tokens = readEntry(spec.url)?.tokens
      if (!tokens) return null
      if (tokens.expiresAt === undefined || tokens.expiresAt - Date.now() > EXPIRY_MARGIN_MS) {
        return tokens.access
      }
      return renew(spec.url, tokens.access)
    },
    renew: (rejected) => renew(spec.url, rejected),
    forget: () => forgetLogin(spec.url),
  }
}

/** 该服务当前是否持有令牌。已填写 `Authorization` 请求头的服务恒为 false。 */
export function isMcpSignedIn(spec: HttpServerSpec): boolean {
  return !hasAuthorizationHeader(spec) && readEntry(spec.url) !== undefined
}

/**
 * 登录状态的标记：完成登录的时刻，未登录时为 null。扩展缓存把它计入连接的指纹，登录、退出登录与续期失败之后
 * 该服务重新连接；续期成功不改变它，连接保持。
 */
export function mcpLoginStamp(spec: HttpServerSpec): number | null {
  if (hasAuthorizationHeader(spec)) return null
  return readEntry(spec.url)?.tokens.signedInAt ?? null
}
