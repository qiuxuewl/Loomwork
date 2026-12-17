/**
 * HTTP 类 MCP 服务的 OAuth 登录，端到端：本机的模拟授权服务与模拟 MCP 服务（`oauth.test-helper.ts`），不访问外部服务。
 *
 * 覆盖范围：`oauth/challenge.ts` 的质询解析，`oauth/discovery.ts` 的发现链（401 → 受保护资源元数据 → 授权服务器元数据，
 * 含 OpenID 配置的回退），`oauth/login.ts` 的动态注册、PKCE、`state` 与换取令牌，`oauth/token.ts` 的续期与需要登录的判定，
 * `oauth/store.ts` 的令牌文件（凭证文件判定），以及 `transport.ts` 携带令牌、`load.ts` 的 `login` 标记。
 *
 * 原始失败形状：要求 OAuth 登录的 HTTP 服务一律以「拒绝鉴权：检查 headers」失败，没有登录方式，只能手工填写令牌，
 * 令牌过期后连接失败。
 */

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { mentionsCredentialFile } from '@qywork/agent'
import type { HttpServerSpec } from '@qywork/core'
import { loadMcpServers } from '../load.ts'
import { bearerChallenge } from './challenge.ts'
import { beginMcpLogin, completeMcpLogin, logoutMcp } from './login.ts'
import { type OAuthFixtureOptions, startOAuthFixture } from './oauth.test-helper.ts'
import { mcpOAuthSecrets, oauthStorePath, readEntry } from './store.ts'
import { bearerFor, mcpLoginStamp } from './token.ts'

const REDIRECT = 'http://127.0.0.1:7717/internal/mcp-oauth/callback'

const fixtures: { stop(): Promise<void> }[] = []
afterAll(async () => {
  await Promise.all(fixtures.map((f) => f.stop()))
})
beforeEach(() => {
  rmSync(oauthStorePath(), { force: true })
})

function fixture(options?: OAuthFixtureOptions) {
  const f = startOAuthFixture(options)
  fixtures.push(f)
  const spec: HttpServerSpec = { transport: 'http', url: f.mcpUrl }
  return { f, spec }
}

/** 完成一次登录：开始登录 → 浏览器授权 → 回调。清空发现时探测请求的记录，此后的记录只含连接发出的请求。 */
async function signIn(f: ReturnType<typeof startOAuthFixture>, spec: HttpServerSpec) {
  const url = await beginMcpLogin('docs', spec, REDIRECT)
  const callback = await f.authorize(url)
  const name = await completeMcpLogin(callback.searchParams)
  f.state.seenAuthorization.length = 0
  return name
}

const connect = (spec: HttpServerSpec) =>
  loadMcpServers({ servers: { docs: spec }, error: null }, '.')

const grants = (f: ReturnType<typeof startOAuthFixture>, type: string) =>
  f.state.tokenRequests.filter((r) => r.get('grant_type') === type)

describe('Bearer 质询', () => {
  test('多个质询中取 Bearer 的参数，引号中的逗号与转义原样保留', () => {
    expect(
      bearerChallenge(
        'Basic realm="a, b", Bearer realm="mcp", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="files:read files:write"',
      ),
    ).toEqual({
      resourceMetadata: 'https://mcp.example.com/.well-known/oauth-protected-resource',
      scope: 'files:read files:write',
    })
    expect(bearerChallenge('Basic realm="x"')).toBeNull()
    expect(bearerChallenge(null)).toBeNull()
  })
})

describe('登录', () => {
  test('发现链与动态注册：授权地址带 S256 质询、resource 与 scope，回调换取令牌后带令牌连接成功', async () => {
    const { f, spec } = fixture()
    const url = new URL(await beginMcpLogin('docs', spec, REDIRECT))
    expect(`${url.origin}${url.pathname}`).toBe(`${f.issuer}/authorize`)
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: REDIRECT,
      code_challenge_method: 'S256',
      resource: f.mcpUrl,
      scope: 'mcp:read',
    })
    expect(url.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/)
    // issuer 带路径：OAuth 元数据的路径插入地址答复 404 后，按规定的顺序改用 OpenID 配置的路径插入地址。
    expect(f.state.metadataPaths).toEqual([
      '/.well-known/oauth-authorization-server/tenant',
      '/.well-known/openid-configuration/tenant',
    ])
    expect(f.state.registrations).toEqual([
      {
        client_name: 'Loomwork',
        redirect_uris: [REDIRECT],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
    ])

    const callback = await f.authorize(url.href)
    expect(await completeMcpLogin(callback.searchParams)).toBe('docs')
    expect(grants(f, 'authorization_code')[0]?.get('resource')).toBe(f.mcpUrl)

    const registry = await connect(spec)
    try {
      expect(registry.failures).toEqual([])
      expect(registry.servers[0]?.tools.map((t) => t.name)).toEqual(['whoami'])
      expect(f.state.seenAuthorization.at(-1)).toBe('Bearer at-1')
    } finally {
      await registry.stopAll()
    }
  })

  test('令牌文件属于凭证文件，其中的令牌进入凭证剥离的已知值', async () => {
    const { f, spec } = fixture()
    await signIn(f, spec)
    expect(existsSync(oauthStorePath())).toBe(true)
    expect(readFileSync(oauthStorePath(), 'utf8')).toContain('at-1')
    expect(mentionsCredentialFile(oauthStorePath())).toBe(true)
    expect(mcpOAuthSecrets()).toEqual(expect.arrayContaining(['at-1', 'rt-1']))
  })

  test('PKCE：令牌请求的 code_verifier 经 SHA-256 后等于授权请求的 S256 质询，且每次登录不同', async () => {
    const { f, spec } = fixture()
    await signIn(f, spec)
    await signIn(f, spec)
    const challenges = f.state.authorizeRequests.map((q) => q.get('code_challenge') ?? '')
    const verifiers = grants(f, 'authorization_code').map((r) => r.get('code_verifier') ?? '')
    expect(verifiers.map((v) => createHash('sha256').update(v).digest('base64url'))).toEqual(
      challenges,
    )
    expect(verifiers.every((v) => /^[\w-]{43}$/.test(v))).toBe(true)
    expect(new Set(verifiers).size).toBe(2)
  })

  test('用另一次登录的授权码回调时授权服务拒绝（客户端与 code_verifier 均不匹配），令牌不保存', async () => {
    const { f, spec } = fixture()
    const first = await beginMcpLogin('docs', spec, REDIRECT)
    const second = new URL(await beginMcpLogin('docs', spec, REDIRECT))
    const stolen = await f.authorize(first)
    const injected = new URLSearchParams({
      code: stolen.searchParams.get('code') ?? '',
      state: second.searchParams.get('state') ?? '',
    })
    await expect(completeMcpLogin(injected)).rejects.toThrow(/invalid_grant/)
    expect(readEntry(spec.url)).toBeUndefined()
  })

  test('state 不匹配或已使用时拒绝回调，不发送令牌请求', async () => {
    const { f, spec } = fixture()
    const callback = await f.authorize(await beginMcpLogin('docs', spec, REDIRECT))
    const forged = new URLSearchParams(callback.searchParams)
    forged.set('state', 'forged')
    await expect(completeMcpLogin(forged)).rejects.toThrow('登录请求无效或已过期')
    expect(f.state.tokenRequests).toHaveLength(0)

    await completeMcpLogin(callback.searchParams)
    await expect(completeMcpLogin(callback.searchParams)).rejects.toThrow('登录请求无效或已过期')
    expect(f.state.tokenRequests).toHaveLength(1)
  })

  test('授权服务拒绝时回调带 error：报告原因，不保存令牌', async () => {
    const { spec } = fixture()
    const url = new URL(await beginMcpLogin('docs', spec, REDIRECT))
    const denied = new URLSearchParams({
      error: 'access_denied',
      state: url.searchParams.get('state') ?? '',
    })
    await expect(completeMcpLogin(denied)).rejects.toThrow('授权服务拒绝了登录：access_denied')
    expect(readEntry(spec.url)).toBeUndefined()
  })

  test('质询中没有 resource_metadata 时按服务路径上的 well-known 地址查找', async () => {
    const { f, spec } = fixture({ challengeMetadata: false })
    const url = new URL(await beginMcpLogin('docs', spec, REDIRECT))
    expect(url.searchParams.get('resource')).toBe(f.mcpUrl)
  })

  test('授权服务未声明 S256 时停止登录，不注册客户端', async () => {
    const { f, spec } = fixture({ pkce: false })
    await expect(beginMcpLogin('docs', spec, REDIRECT)).rejects.toThrow('未声明支持 PKCE')
    expect(f.state.registrations).toHaveLength(0)
  })
})

describe('连接与续期', () => {
  test('未登录时 401 带 Bearer 质询：失败记录标记为需要登录', async () => {
    const { spec } = fixture()
    const registry = await connect(spec)
    expect(registry.failures).toEqual([
      { server: 'docs', reason: expect.stringContaining('要求登录'), login: true },
    ])
  })

  test('访问令牌被拒绝时用刷新令牌续期一次，重发后连接成功，登录标记不变', async () => {
    const { f, spec } = fixture()
    await signIn(f, spec)
    const stamp = mcpLoginStamp(spec)
    f.revokeAccess()
    const registry = await connect(spec)
    try {
      expect(registry.failures).toEqual([])
      expect(grants(f, 'refresh_token')).toHaveLength(1)
      expect(grants(f, 'refresh_token')[0]?.get('resource')).toBe(f.mcpUrl)
      expect(f.state.seenAuthorization.slice(0, 2)).toEqual(['Bearer at-1', 'Bearer at-2'])
      expect(readEntry(spec.url)?.tokens?.access).toBe('at-2')
      expect(mcpLoginStamp(spec)).toBe(stamp)
    } finally {
      await registry.stopAll()
    }
  })

  test('即将过期的访问令牌在发送前续期', async () => {
    const { f, spec } = fixture()
    f.state.expiresIn = 30
    await signIn(f, spec)
    f.state.expiresIn = 3600
    const registry = await connect(spec)
    try {
      expect(registry.failures).toEqual([])
      expect(grants(f, 'refresh_token')).toHaveLength(1)
      expect(new Set(f.state.seenAuthorization)).toEqual(new Set(['Bearer at-2']))
    } finally {
      await registry.stopAll()
    }
  })

  test('续期失败时删除登录信息并标记为需要登录，再次连接不重复续期', async () => {
    const { f, spec } = fixture()
    await signIn(f, spec)
    f.revokeAccess()
    f.state.rejectRefresh = true
    const failed = await connect(spec)
    expect(failed.failures).toEqual([
      { server: 'docs', reason: expect.stringContaining('要求登录'), login: true },
    ])
    expect(grants(f, 'refresh_token')).toHaveLength(1)
    expect(readEntry(spec.url)).toBeUndefined()
    expect(mcpLoginStamp(spec)).toBeNull()

    const again = await connect(spec)
    expect(again.failures[0]?.login).toBe(true)
    expect(grants(f, 'refresh_token')).toHaveLength(1)
  })

  test('续期时令牌端点暂时故障（503）：保留登录信息，恢复后续期成功', async () => {
    const { f, spec } = fixture()
    await signIn(f, spec)
    f.revokeAccess()
    f.state.unavailableRefresh = true
    const failed = await connect(spec)
    expect(failed.failures[0]?.login).toBeUndefined()
    expect(readEntry(spec.url)).toBeDefined()

    f.state.unavailableRefresh = false
    const again = await connect(spec)
    expect(again.failures).toEqual([])
    expect(grants(f, 'refresh_token')).toHaveLength(2)
  })

  test('退出登录后不再携带令牌，连接回到需要登录', async () => {
    const { f, spec } = fixture()
    await signIn(f, spec)
    logoutMcp(spec)
    expect(readEntry(spec.url)).toBeUndefined()
    const registry = await connect(spec)
    expect(registry.failures[0]?.login).toBe(true)
    expect(f.state.seenAuthorization.at(-1)).toBeNull()
  })

  test('非回环的 http 服务地址不登录、不携带令牌：令牌以明文传输', async () => {
    const plain: HttpServerSpec = { transport: 'http', url: 'http://mcp.example.com/mcp' }
    await expect(beginMcpLogin('docs', plain, REDIRECT)).rejects.toThrow('不是 https')
    expect(bearerFor(plain)).toBeNull()
  })

  test('配置中已填写 Authorization 请求头的服务不走 OAuth：沿用该请求头，失败时指向 headers', async () => {
    const { f } = fixture()
    const manual: HttpServerSpec = {
      transport: 'http',
      url: f.mcpUrl,
      headers: { Authorization: 'Bearer manual-token' },
    }
    const registry = await connect(manual)
    expect(registry.failures).toEqual([
      { server: 'docs', reason: expect.stringContaining('headers') },
    ])
    expect(f.state.seenAuthorization).toEqual(['Bearer manual-token'])
    await expect(beginMcpLogin('docs', manual, REDIRECT)).rejects.toThrow('Authorization 请求头')
    expect(f.state.registrations).toHaveLength(0)
  })
})
