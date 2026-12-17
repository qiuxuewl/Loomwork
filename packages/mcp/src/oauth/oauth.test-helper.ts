/**
 * OAuth 登录测试的本机夹具：一个要求 Bearer 令牌的 MCP 服务（资源服务）与一个授权服务，各自以 `Bun.serve` 监听
 * 127.0.0.1 的随机端口，不访问任何外部服务。
 *
 * 授权服务按规范校验：回调地址须是注册时登记的地址；授权码只能使用一次；`code_verifier` 的 SHA-256 须等于授权请求中的
 * `code_challenge`（S256）；令牌请求的 `resource` 须与授权请求一致。资源服务只接受为它签发（`resource` 为其地址）且未吊销的
 * 访问令牌，否则答复 401 与 Bearer 质询。
 *
 * 授权服务的 issuer 带路径（`/tenant`），OAuth 元数据的路径插入地址答复 404：发现流程须按规定的顺序改用 OpenID 配置。
 */

import { createHash } from 'node:crypto'

export interface OAuthFixtureOptions {
  /** 授权服务的元数据是否声明 S256。默认为 true。 */
  pkce?: boolean
  /** 401 质询中是否给出 `resource_metadata`。默认为 true；为 false 时客户端须按 well-known 地址查找。 */
  challengeMetadata?: boolean
}

export interface OAuthFixtureState {
  /** 按顺序收到的元数据请求路径。 */
  metadataPaths: string[]
  registrations: Record<string, unknown>[]
  /** 收到的授权请求的查询参数，按顺序。 */
  authorizeRequests: URLSearchParams[]
  /** 收到的令牌请求，按顺序。 */
  tokenRequests: URLSearchParams[]
  /** 签发的访问令牌的有效期（秒），对此后签发的令牌生效。 */
  expiresIn: number
  /** 拒绝刷新令牌的续期。 */
  rejectRefresh: boolean
  /** 令牌端点对续期请求返回 503（暂时故障）。 */
  unavailableRefresh: boolean
  /** MCP 服务收到的 `Authorization` 头，按请求顺序。 */
  seenAuthorization: (string | null)[]
}

export interface OAuthFixture {
  /** MCP 服务的地址。 */
  mcpUrl: string
  issuer: string
  state: OAuthFixtureState
  /** 模拟浏览器打开授权地址并同意授权：返回授权服务重定向到的回调地址。 */
  authorize(url: string): Promise<URL>
  /** 吊销全部访问令牌：资源服务随后以 401 拒绝它们，刷新令牌仍有效。 */
  revokeAccess(): void
  stop(): Promise<void>
}

const TOOLS = [{ name: 'whoami', description: '返回调用方', inputSchema: { type: 'object' } }]

export function startOAuthFixture(options: OAuthFixtureOptions = {}): OAuthFixture {
  const state: OAuthFixtureState = {
    metadataPaths: [],
    registrations: [],
    authorizeRequests: [],
    tokenRequests: [],
    expiresIn: 3600,
    rejectRefresh: false,
    unavailableRefresh: false,
    seenAuthorization: [],
  }
  /** client_id → 注册时登记的回调地址。 */
  const clients = new Map<string, string[]>()
  const codes = new Map<
    string,
    { client: string; redirect: string; challenge: string; resource: string }
  >()
  /** 访问令牌 → 签发时的 resource。 */
  const access = new Map<string, string>()
  const refresh = new Map<string, { client: string; resource: string }>()
  let serial = 0

  const issue = (client: string, resource: string) => {
    serial++
    const tokens = { access_token: `at-${serial}`, refresh_token: `rt-${serial}` }
    access.set(tokens.access_token, resource)
    refresh.set(tokens.refresh_token, { client, resource })
    return Response.json({
      ...tokens,
      token_type: 'Bearer',
      expires_in: state.expiresIn,
    })
  }
  const deny = (error: string) => Response.json({ error }, { status: 400 })

  const auth = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const issuer = `${url.origin}/tenant`
      if (url.pathname.startsWith('/.well-known/')) state.metadataPaths.push(url.pathname)
      if (url.pathname === '/.well-known/openid-configuration/tenant') {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ['code'],
          ...(options.pkce === false ? {} : { code_challenge_methods_supported: ['S256'] }),
        })
      }
      if (url.pathname === '/tenant/register' && req.method === 'POST') {
        const body = (await req.json()) as { redirect_uris?: string[] }
        state.registrations.push(body as Record<string, unknown>)
        const id = `client-${state.registrations.length}`
        clients.set(id, body.redirect_uris ?? [])
        return Response.json(
          { client_id: id, redirect_uris: body.redirect_uris, token_endpoint_auth_method: 'none' },
          { status: 201 },
        )
      }
      if (url.pathname === '/tenant/authorize') {
        const q = url.searchParams
        state.authorizeRequests.push(new URLSearchParams(q))
        const client = q.get('client_id') ?? ''
        const redirect = q.get('redirect_uri') ?? ''
        if (!clients.get(client)?.includes(redirect)) return deny('invalid_request')
        if (q.get('code_challenge_method') !== 'S256' || !q.get('resource')) {
          return deny('invalid_request')
        }
        const code = `code-${codes.size + 1}`
        codes.set(code, {
          client,
          redirect,
          challenge: q.get('code_challenge') ?? '',
          resource: q.get('resource') ?? '',
        })
        const back = new URL(redirect)
        back.searchParams.set('code', code)
        back.searchParams.set('state', q.get('state') ?? '')
        return new Response(null, { status: 302, headers: { location: back.href } })
      }
      if (url.pathname === '/tenant/token' && req.method === 'POST') {
        const form = new URLSearchParams(await req.text())
        state.tokenRequests.push(form)
        if (form.get('grant_type') === 'authorization_code') {
          const grant = codes.get(form.get('code') ?? '')
          codes.delete(form.get('code') ?? '')
          const verifier = form.get('code_verifier') ?? ''
          const challenge = createHash('sha256').update(verifier).digest('base64url')
          if (
            !grant ||
            grant.client !== form.get('client_id') ||
            grant.redirect !== form.get('redirect_uri') ||
            grant.challenge !== challenge ||
            grant.resource !== form.get('resource')
          ) {
            return deny('invalid_grant')
          }
          return issue(grant.client, grant.resource)
        }
        if (form.get('grant_type') === 'refresh_token') {
          if (state.unavailableRefresh) return new Response('busy', { status: 503 })
          const held = refresh.get(form.get('refresh_token') ?? '')
          if (state.rejectRefresh || !held || held.client !== form.get('client_id')) {
            return deny('invalid_grant')
          }
          refresh.delete(form.get('refresh_token') ?? '')
          return issue(held.client, held.resource)
        }
        return deny('unsupported_grant_type')
      }
      return new Response('not found', { status: 404 })
    },
  })

  const issuer = `http://127.0.0.1:${auth.port}/tenant`

  const mcp = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const metadataPath = '/.well-known/oauth-protected-resource/mcp'
      const resource = `${url.origin}/mcp`
      if (url.pathname === metadataPath) {
        return Response.json({
          resource,
          authorization_servers: [issuer],
          scopes_supported: ['mcp:read'],
        })
      }
      if (url.pathname !== '/mcp') return new Response('not found', { status: 404 })
      const header = req.headers.get('authorization')
      state.seenAuthorization.push(header)
      const token = /^Bearer (.+)$/.exec(header ?? '')?.[1]
      if (!token || access.get(token) !== resource) {
        const challenge =
          options.challengeMetadata === false
            ? 'Bearer realm="mcp"'
            : `Bearer realm="mcp", resource_metadata="${url.origin}${metadataPath}", scope="mcp:read"`
        return new Response('unauthorized', {
          status: 401,
          headers: { 'www-authenticate': challenge },
        })
      }
      if (req.method === 'DELETE') return new Response(null, { status: 204 })
      const msg = (await req.json()) as { id?: number; method?: string }
      if (msg.id === undefined) return new Response(null, { status: 202 })
      const result =
        msg.method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              serverInfo: { name: 'fixture-oauth', version: '1.0' },
              capabilities: { tools: {} },
            }
          : msg.method === 'tools/list'
            ? { tools: TOOLS }
            : { content: [{ type: 'text', text: token }] }
      return Response.json({ jsonrpc: '2.0', id: msg.id, result })
    },
  })

  return {
    mcpUrl: `http://127.0.0.1:${mcp.port}/mcp`,
    issuer,
    state,
    async authorize(url) {
      const res = await fetch(url, { redirect: 'manual' })
      const location = res.headers.get('location')
      if (res.status !== 302 || !location) {
        throw new Error(`授权服务没有重定向：HTTP ${res.status} ${await res.text()}`)
      }
      return new URL(location)
    },
    revokeAccess: () => access.clear(),
    async stop() {
      await Promise.all([auth.stop(true), mcp.stop(true)])
    },
  }
}
