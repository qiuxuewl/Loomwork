/**
 * MCP 服务的 OAuth 登录信息：全局数据目录中的 `mcp-oauth.json`（`MCP_OAUTH_FILE`），按服务地址（`serverKey`）分条保存
 * 注册得到的客户端、令牌端点与令牌。一条只在已登录期间存在：退出登录与续期失败都删除整条，下一次登录重新注册客户端。
 * 不要在删除令牌时保留客户端：授权服务清理了长期未用的客户端后，沿用它的登录在授权页上失败，界面无法恢复。
 *
 * 它是凭证文件：命令与文件工具的读取经 `mentionsCredentialFile` 拒绝，其中的令牌与客户端密钥经 `mcpOAuthSecrets`
 * 进入凭证剥离的已知值。读接口只给出是否已登录，不下发其中的值。
 *
 * 读取按文件的修改时刻与大小缓存：传输层每个请求读取一次，凭证剥离在每次启动子进程时读取一次。
 * 不要改为只在启动时读取：同时运行的另一个进程续期后写入的令牌在本进程中不生效，而授权服务轮换刷新令牌后，
 * 本进程持有的旧刷新令牌无法再次续期。
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { globalScopeRoot, MCP_OAUTH_FILE } from '@qywork/agent'

/** 动态注册（RFC 7591）得到的客户端。 */
export interface OAuthClient {
  id: string
  secret?: string
  /** 令牌端点的客户端认证方式：`none`、`client_secret_basic` 或 `client_secret_post`。 */
  authMethod?: string
}

export interface OAuthTokens {
  access: string
  refresh?: string
  /** 访问令牌的过期时刻（epoch ms）；授权服务未给出有效期时没有。 */
  expiresAt?: number
  /** 完成登录的时刻（epoch ms）。续期不改变它，扩展缓存按它判断登录状态是否改变（`mcpLoginStamp`）。 */
  signedInAt: number
}

export interface OAuthEntry {
  issuer: string
  tokenEndpoint: string
  /** 授权请求与令牌请求的 `resource` 参数（RFC 8707）。 */
  resource: string
  client: OAuthClient
  tokens: OAuthTokens
}

interface StoreFile {
  servers: Record<string, OAuthEntry>
}

export function oauthStorePath(): string {
  return join(globalScopeRoot(), MCP_OAUTH_FILE)
}

/**
 * 服务地址作为键：按 URL 规范化（scheme 与主机小写、去掉片段）。同一地址在不同层、不同名称下共用一次登录；
 * 地址改变后原登录不再使用：令牌只发送给取得它的服务。
 */
export function serverKey(url: string): string {
  const parsed = new URL(url)
  parsed.hash = ''
  return parsed.href
}

let cache: { path: string; stamp: string; file: StoreFile } | null = null

function readStore(): StoreFile {
  const path = oauthStorePath()
  let stamp: string
  try {
    const stat = statSync(path)
    stamp = `${stat.mtimeMs}:${stat.size}`
  } catch {
    return { servers: {} }
  }
  if (cache?.path === path && cache.stamp === stamp) return cache.file
  let file: StoreFile = { servers: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { servers?: unknown }
    if (parsed.servers && typeof parsed.servers === 'object') file = parsed as StoreFile
  } catch {
    // 无法解析的文件按没有任何登录处理：其中的令牌无法使用，相关服务显示为需要登录，下一次登录覆盖该文件。
  }
  cache = { path, stamp, file }
  return file
}

export function readEntry(url: string): OAuthEntry | undefined {
  return readStore().servers[serverKey(url)]
}

/**
 * 写入或删除（`entry` 为 null）一个服务的登录信息。先写临时文件再改名：进程在写入中途退出时，
 * 原文件保持完整。权限设为仅本人可读写（Windows 上不生效，由用户目录的 ACL 限制）。
 */
export function writeEntry(url: string, entry: OAuthEntry | null): void {
  const servers = { ...readStore().servers }
  const key = serverKey(url)
  if (entry) servers[key] = entry
  else delete servers[key]
  const path = oauthStorePath()
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify({ servers }, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
  cache = null
}

/** 删除一个服务的登录信息：该服务需要重新登录。 */
export function forgetLogin(url: string): void {
  if (readEntry(url)) writeEntry(url, null)
}

/** 全部服务的访问令牌、刷新令牌与客户端密钥：凭证剥离的已知值（runtime 的 `collectSecrets`）。 */
export function mcpOAuthSecrets(): string[] {
  const values: string[] = []
  for (const entry of Object.values(readStore().servers)) {
    if (entry.tokens?.access) values.push(entry.tokens.access)
    if (entry.tokens?.refresh) values.push(entry.tokens.refresh)
    if (entry.client?.secret) values.push(entry.client.secret)
  }
  return values
}
