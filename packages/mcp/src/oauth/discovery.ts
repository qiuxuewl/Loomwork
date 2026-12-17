/**
 * MCP 授权的发现：未带令牌的请求得到 401 → 受保护资源元数据（RFC 9728）→ 授权服务器元数据（RFC 8414，
 * 另按 OpenID Connect Discovery 的地址查找）。
 *
 * 授权服务器的端点必须是 https（回环地址上的 http 除外）：授权码、令牌与客户端密钥都经由这些端点传送。
 */

import pkg from '../../package.json' with { type: 'json' }
import { CLIENT_PROTOCOL_VERSION } from '../client.ts'
import { type BearerChallenge, bearerChallenge } from './challenge.ts'

/** 单次元数据请求的超时。 */
const DISCOVERY_TIMEOUT_MS = 15_000

export interface AuthorizationServer {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  /** 动态客户端注册（RFC 7591）的端点。授权服务不支持动态注册时没有。 */
  registrationEndpoint?: string
}

export interface Discovery {
  /** 授权请求与令牌请求的 `resource`（RFC 8707）。 */
  resource: string
  /** 授权请求的 scope：取 401 质询中的 scope，没有时取资源元数据的 `scopes_supported`，都没有时不发送。 */
  scope?: string
  server: AuthorizationServer
}

/** 回环地址：本机的模拟服务与开发环境。 */
function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
}

/** https 地址，或回环地址上的 http 地址：令牌只经这类地址发送，其余 http 地址以明文传输。 */
export function isSecureUrl(value: unknown): boolean {
  const parsed = typeof value === 'string' ? URL.parse(value) : null
  return (
    parsed !== null &&
    (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback(parsed.hostname)))
  )
}

/** 授权服务器的地址与端点：https，或回环地址上的 http。`label` 是报错中对该值的称呼。 */
function secureEndpoint(value: unknown, label: string): string {
  if (!isSecureUrl(value)) throw new Error(`${label}不是 https 地址：${String(value)}`)
  return new URL(value as string).href
}

/**
 * 服务地址的规范形式（RFC 8707 第 2 节）：scheme 与主机小写，没有片段，路径只有 `/` 时去掉末尾的斜杠。
 */
export function canonicalResource(url: string): string {
  const parsed = new URL(url)
  parsed.hash = ''
  const href = parsed.href
  return parsed.pathname === '/' && !parsed.search ? href.slice(0, -1) : href
}

/** 发送一个元数据请求。404 等非成功状态与非 JSON 内容返回 null，由调用方尝试下一个地址；网络错误抛出。 */
async function fetchJson(url: string): Promise<Record<string, unknown> | null> {
  let res: Response
  try {
    res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    })
  } catch (err) {
    throw new Error(`无法读取 ${url}：${err instanceof Error ? err.message : String(err)}`)
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    return null
  }
  const body = await res.json().catch(() => null)
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null
}

/**
 * 不带令牌发送 `initialize`，取得 401 与其中的 Bearer 质询。服务不返回 401 时它不要求登录，抛出。
 * 配置中的其余请求头照常发送：部分服务按它们区分租户。
 */
async function probe(url: string, headers: Record<string, string>): Promise<BearerChallenge> {
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: {
          protocolVersion: CLIENT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'qywork', version: pkg.version },
        },
      }),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    })
  } catch (err) {
    throw new Error(`无法连接 MCP 服务：${err instanceof Error ? err.message : String(err)}`)
  }
  await res.body?.cancel().catch(() => {})
  if (res.status !== 401) throw new Error(`该 MCP 服务未要求登录（HTTP ${res.status}）`)
  return bearerChallenge(res.headers.get('www-authenticate')) ?? {}
}

/**
 * 受保护资源元数据的地址：质询中给出时只用它；没有时依次为服务路径上的 well-known 地址与根上的 well-known 地址
 * （服务位于根路径时只有后者）。
 */
function resourceMetadataUrls(url: string, challenge: BearerChallenge): string[] {
  if (challenge.resourceMetadata) return [new URL(challenge.resourceMetadata, url).href]
  const parsed = new URL(url)
  const path = parsed.pathname.replace(/\/+$/, '')
  const root = `${parsed.origin}/.well-known/oauth-protected-resource`
  return path ? [`${root}${path}`, root] : [root]
}

/**
 * 资源元数据声明的 `resource` 必须与服务地址同源，且是服务地址本身或其路径上级；否则该元数据不属于这个服务，
 * 按它取得的令牌会发给另一个资源。没有声明时取服务地址的规范形式。
 */
function resourceOf(url: string, declared: unknown): string {
  if (typeof declared !== 'string' || !declared) return canonicalResource(url)
  const want = new URL(url)
  const got = URL.parse(declared)
  const prefix = got?.pathname.replace(/\/+$/, '') ?? ''
  if (
    !got ||
    got.origin !== want.origin ||
    !(want.pathname === prefix || want.pathname.startsWith(`${prefix}/`) || prefix === '')
  ) {
    throw new Error(`受保护资源元数据中的 resource 与服务地址不一致：${declared}`)
  }
  return canonicalResource(declared)
}

/**
 * 授权服务器元数据的地址，按规定的顺序：issuer 带路径时依次为 OAuth 元数据的路径插入、OpenID 配置的路径插入、
 * OpenID 配置的路径追加；不带路径时依次为 OAuth 元数据与 OpenID 配置。
 */
export function authorizationMetadataUrls(issuer: string): string[] {
  const parsed = new URL(issuer)
  const path = parsed.pathname.replace(/\/+$/, '')
  const at = (suffix: string) => `${parsed.origin}${suffix}`
  return path
    ? [
        at(`/.well-known/oauth-authorization-server${path}`),
        at(`/.well-known/openid-configuration${path}`),
        at(`${path}/.well-known/openid-configuration`),
      ]
    : [at('/.well-known/oauth-authorization-server'), at('/.well-known/openid-configuration')]
}

const sameIssuer = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

/**
 * 读取授权服务器元数据并校验：`issuer` 与查找所用的 issuer 一致（RFC 8414 第 3.3 节）；声明支持授权码；
 * `code_challenge_methods_supported` 含 `S256`。未声明 PKCE 时授权服务不保证校验 code_verifier，
 * 截获的授权码即可换取令牌，因此停止登录。
 */
async function authorizationServer(issuer: string): Promise<AuthorizationServer> {
  let meta: Record<string, unknown> | null = null
  for (const url of authorizationMetadataUrls(issuer)) {
    meta = await fetchJson(url)
    if (meta) break
  }
  if (!meta) throw new Error(`未找到授权服务器元数据：${issuer}`)
  if (typeof meta.issuer === 'string' && !sameIssuer(meta.issuer, issuer)) {
    throw new Error(`授权服务器元数据中的 issuer 与查找地址不一致：${meta.issuer}`)
  }
  const types = meta.response_types_supported
  if (Array.isArray(types) && !types.includes('code')) {
    throw new Error('授权服务不支持授权码方式')
  }
  const methods = meta.code_challenge_methods_supported
  if (!Array.isArray(methods) || !methods.includes('S256')) {
    throw new Error('授权服务未声明支持 PKCE（S256），已停止登录')
  }
  return {
    issuer: typeof meta.issuer === 'string' ? meta.issuer : issuer,
    authorizationEndpoint: secureEndpoint(meta.authorization_endpoint, '授权端点'),
    tokenEndpoint: secureEndpoint(meta.token_endpoint, '令牌端点'),
    ...(meta.registration_endpoint !== undefined
      ? { registrationEndpoint: secureEndpoint(meta.registration_endpoint, '注册端点') }
      : {}),
  }
}

/** 从 MCP 服务地址开始的完整发现。任一步失败时抛出可读的原因。 */
export async function discover(url: string, headers: Record<string, string>): Promise<Discovery> {
  const challenge = await probe(url, headers)
  let metadata: Record<string, unknown> | null = null
  for (const candidate of resourceMetadataUrls(url, challenge)) {
    metadata = await fetchJson(candidate)
    if (metadata) break
  }
  if (!metadata) throw new Error('该 MCP 服务没有提供受保护资源元数据')
  const servers = metadata.authorization_servers
  const issuer = Array.isArray(servers) ? servers.find((s) => typeof s === 'string') : undefined
  if (typeof issuer !== 'string') throw new Error('受保护资源元数据中没有授权服务器')
  secureEndpoint(issuer, '授权服务器地址')
  const supported = metadata.scopes_supported
  const scope =
    challenge.scope ??
    (Array.isArray(supported) && supported.length > 0
      ? supported.filter((s) => typeof s === 'string').join(' ')
      : undefined)
  return {
    resource: resourceOf(url, metadata.resource),
    ...(scope ? { scope } : {}),
    server: await authorizationServer(issuer),
  }
}
