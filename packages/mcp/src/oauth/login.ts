/**
 * HTTP 类 MCP 服务的 OAuth 登录：授权码 + PKCE（S256），回调由本机服务的回环地址接收。
 *
 * `beginMcpLogin` 完成发现与客户端注册，返回授权地址；用户在浏览器中授权后，授权服务把浏览器重定向到回调地址，
 * `completeMcpLogin` 按 `state` 取回本次登录的参数，换取令牌并写入 `mcp-oauth.json`。
 *
 * 进行中的登录只保存在本进程的内存中，每个 `state` 只能使用一次，`PENDING_TTL_MS` 后失效：回调地址可由本机的
 * 任何网页访问，不匹配的 `state` 一律拒绝。
 */

import { createHash, randomBytes } from 'node:crypto'
import type { HttpServerSpec } from '@qywork/core'
import { type AuthorizationServer, discover, isSecureUrl } from './discovery.ts'
import { forgetLogin, type OAuthClient, writeEntry } from './store.ts'
import { hasAuthorizationHeader, requestTokens } from './token.ts'

/** 授权页上停留的时限。超过后回调以「已过期」拒绝。 */
const PENDING_TTL_MS = 10 * 60_000

/** 动态注册时登记的客户端名称，授权服务在授权页上显示它。 */
const CLIENT_NAME = 'Loomwork'

interface PendingLogin {
  name: string
  url: string
  verifier: string
  redirectUri: string
  resource: string
  issuer: string
  tokenEndpoint: string
  client: OAuthClient
  expires: number
}

const pending = new Map<string, PendingLogin>()

/** 32 字节随机数的 base64url：PKCE 的 code_verifier 与 `state`。 */
function randomToken(): string {
  return randomBytes(32).toString('base64url')
}

/**
 * 动态客户端注册（RFC 7591）：公共客户端，只登记本次的回调地址。每次登录重新注册：本机服务的端口每次启动可能不同，
 * 授权服务按注册时登记的地址精确比对回调地址。
 */
async function register(server: AuthorizationServer, redirectUri: string): Promise<OAuthClient> {
  if (!server.registrationEndpoint) {
    throw new Error('授权服务不支持动态客户端注册，无法登录')
  }
  let res: Response
  try {
    res = await fetch(server.registrationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new Error(`客户端注册失败：${err instanceof Error ? err.message : String(err)}`)
  }
  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null
  if (!res.ok || typeof json?.client_id !== 'string' || !json.client_id) {
    const error = typeof json?.error === 'string' ? json.error : `HTTP ${res.status}`
    throw new Error(`客户端注册失败（${error}）`)
  }
  return {
    id: json.client_id,
    ...(typeof json.client_secret === 'string' ? { secret: json.client_secret } : {}),
    ...(typeof json.token_endpoint_auth_method === 'string'
      ? { authMethod: json.token_endpoint_auth_method }
      : {}),
  }
}

/**
 * 开始登录 `name`（配置中的服务名，只用于提示），返回在浏览器中打开的授权地址。`redirectUri` 是本机服务的回调地址。
 */
export async function beginMcpLogin(
  name: string,
  spec: HttpServerSpec,
  redirectUri: string,
): Promise<string> {
  if (hasAuthorizationHeader(spec)) {
    throw new Error('配置中已填写 Authorization 请求头，该服务不使用 OAuth 登录')
  }
  if (!isSecureUrl(spec.url)) {
    throw new Error('服务地址不是 https，令牌会以明文传输，不能经 OAuth 登录')
  }
  const found = await discover(spec.url, spec.headers ?? {})
  const client = await register(found.server, redirectUri)

  const now = Date.now()
  for (const [state, login] of pending) if (login.expires <= now) pending.delete(state)
  const verifier = randomToken()
  const state = randomToken()
  pending.set(state, {
    name,
    url: spec.url,
    verifier,
    redirectUri,
    resource: found.resource,
    issuer: found.server.issuer,
    tokenEndpoint: found.server.tokenEndpoint,
    client,
    expires: now + PENDING_TTL_MS,
  })

  const authorize = new URL(found.server.authorizationEndpoint)
  const params = authorize.searchParams
  params.set('response_type', 'code')
  params.set('client_id', client.id)
  params.set('redirect_uri', redirectUri)
  params.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
  params.set('code_challenge_method', 'S256')
  params.set('state', state)
  params.set('resource', found.resource)
  if (found.scope) params.set('scope', found.scope)
  return authorize.href
}

/**
 * 处理回调的查询参数：按 `state` 取回本次登录，换取令牌并保存。返回服务名。
 * `state` 不匹配、已使用或已过期，授权服务返回错误，或换取令牌失败时抛出可读的原因。
 */
export async function completeMcpLogin(query: URLSearchParams): Promise<string> {
  const state = query.get('state') ?? ''
  const login = pending.get(state)
  pending.delete(state)
  if (!login || login.expires <= Date.now()) throw new Error('登录请求无效或已过期')
  const error = query.get('error')
  if (error) {
    throw new Error(`授权服务拒绝了登录：${query.get('error_description') ?? error}`)
  }
  const code = query.get('code')
  if (!code) throw new Error('回调中没有授权码')
  const tokens = await requestTokens(login, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: login.redirectUri,
    code_verifier: login.verifier,
  })
  writeEntry(login.url, {
    issuer: login.issuer,
    tokenEndpoint: login.tokenEndpoint,
    resource: login.resource,
    client: login.client,
    tokens,
  })
  return login.name
}

/** 退出登录：删除该服务的令牌与注册得到的客户端。 */
export function logoutMcp(spec: HttpServerSpec): void {
  forgetLogin(spec.url)
}
