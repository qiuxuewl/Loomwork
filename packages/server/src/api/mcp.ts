/**
 * MCP。
 *
 * 界面需要显示每个 server 的连接状态、提供的工具与失败原因。MCP 最需要显示失败：
 * 只提供 `prompts` 的 server 会连接成功、握手成功、注册 0 个工具且不报任何错误，
 * 界面上表现为已配置但没有任何效果。
 *
 * `mcp.json` 决定模型获得哪些工具，因此它在 `auto` 下是受保护路径，`write_file` / `edit_file` 拒绝写入。
 * 导入接口与模型专用工具共用 runtime 的配置写入实现，不能各自解析与合并。
 *
 * **导入现有配置。** `/api/mcp/import` 读取本机上的一个文件，把其中的 server 合并到本层。用户通常
 * 从其他 MCP 客户端整段复制配置，要求先另存为文件再指定路径：同名冲突可以在此报告。
 *
 * 经远程访问到达的导入（`ApiDeps.caller`）另有三条限制：不写入全局层（全局层的服务对全部项目启动且无需确认）；
 * 写入项目层的条目不记为已确认，回到待确认，由本机用户经模型询问后启用；不读取凭证文件
 * （`mentionsCredentialFile`，按真实路径判定），全局层的 `mcp.json` 合并进项目层之后，其中的 `env` 与 `headers`
 * 即可经文件接口读取。三者都在吊销设备后仍然有效。本机界面的导入不受这些限制。
 *
 * **OAuth 登录。** `/api/mcp/<名称>/login` 返回授权地址，界面在系统浏览器中打开它；授权服务把浏览器重定向到本机服务的
 * `MCP_OAUTH_CALLBACK`（`handleMcpOAuthCallback`），令牌写入全局数据目录的 `mcp-oauth.json`。回调地址是回环地址，
 * 经远程访问到达的界面无法接收，因此远程访问的请求不能登录或退出登录，列表中的 `login` 为 false，界面不显示这两个按钮。
 * 读接口只给出是否已登录（`signedIn`），不下发令牌。
 */

import { readFile, realpath } from 'node:fs/promises'
import { mentionsCredentialFile } from '@qywork/agent'
import { isHttpSpec, type McpServerSpec, parseMcpConfig } from '@qywork/core'
import { beginMcpLogin, completeMcpLogin, isMcpSignedIn, logoutMcp } from '@qywork/mcp'
import {
  loadScopedMcpConfig,
  MCP_CONFIG,
  mergeMcpServers,
  refreshExtensions,
  removeMcpServer,
} from '@qywork/runtime'
import type { EventBus } from '../bus.ts'
import { type ApiHandler, json } from './types.ts'

/**
 * OAuth 授权的回调路径，由主监听器处理（`server.ts`）。位于 `/internal/` 之下：远程监听器对该前缀一律返回 404，
 * 主监听器只接受回环地址的请求，以 `state` 识别本次登录，不校验本机接口令牌（浏览器的重定向不携带它）。
 */
export const MCP_OAUTH_CALLBACK = '/internal/mcp-oauth/callback'

/** 配置中的 HTTP 服务是否持有 OAuth 令牌。 */
function signedIn(spec: McpServerSpec | undefined): boolean {
  return spec !== undefined && isHttpSpec(spec) && isMcpSignedIn(spec)
}

/**
 * 登录状态改变之后：令牌按服务地址保存，与层无关，因此刷新全部已缓存的工作区（`global`），各连接按新的登录状态
 * 重新连接（`mcpLoginStamp` 计入连接指纹）；完成后通知各屏幕重新读取。`root` 是任一已打开的工作区。
 */
async function afterLoginChange(bus: EventBus, root: string): Promise<void> {
  try {
    await refreshExtensions(root, true)
  } finally {
    bus.publish({ type: 'mcp.changed' })
  }
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/**
 * 处理授权服务重定向回来的请求：换取令牌、保存，返回一个只含结果的页面。连接的刷新在返回页面之后进行，
 * 完成后发出 `mcp.changed`。页面不缓存、不发送 Referer：地址中有授权码。
 */
export async function handleMcpOAuthCallback(
  url: URL,
  deps: { bus: EventBus; workspaceRoot: string; onError(message: string): void },
): Promise<Response> {
  let status = 200
  let text: string
  try {
    const name = await completeMcpLogin(url.searchParams)
    text = `已登录 MCP 服务「${name}」，可以关闭此页面。`
    void afterLoginChange(deps.bus, deps.workspaceRoot).catch((err: unknown) =>
      deps.onError(
        `登录后重新连接 MCP 服务失败：${err instanceof Error ? err.message : String(err)}`,
      ),
    )
  } catch (err) {
    status = 400
    text = `登录失败：${err instanceof Error ? err.message : String(err)}`
  }
  const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Loomwork</title></head><body><p>${escapeHtml(text)}</p></body></html>`
  return new Response(page, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'",
    },
  })
}

/** 只有项目层与全局层可写。内置层随程序发布，写入的内容在下次升级时丢失。 */
function writableScope(raw: string | null): 'project' | 'global' | null {
  if (raw === null || raw === 'project') return 'project'
  if (raw === 'global') return 'global'
  return null
}

export const handleMcpApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname

  /**
   * 已连接的 server 及其提供的工具。
   *
   * 失败项与成功项一并返回：连接失败的 server 是界面最需要显示的部分。
   * `unsupported` 同样返回：该字段用于消除「握手成功但没有任何工具」这种静默失败。
   */
  if (p === '/api/mcp' && req.method === 'GET') {
    /*
     * 使用引用计数，与 release 配对。直接调用 `loadExtensions` 会为每次请求启动一批新的
     * 插件与 MCP 子进程且无人关闭，每打开一次该页面即泄漏一组子进程。异常路径同样需要 release，
     * 因此使用 try/finally。与 `/api/tools` 相同。
     *
     * 另一作用：此处返回的必须是模型持有的同一份扩展。另行启动一份时，配置刚修改后
     * 页面显示的连接状态会与模型持有的不一致。
     */
    const { acquireExtensions, releaseExtensions } = await import('@qywork/runtime')
    const ext = await acquireExtensions(d.workspaceRoot)
    try {
      const config = ext.mcpConfig
      const login = (name: string) => (signedIn(config.servers[name]) ? { signedIn: true } : {})
      return json({
        configPath: MCP_CONFIG,
        files: config.files,
        servers: ext.mcp.servers.map((s) => ({
          name: s.name,
          scope: config.scopeOf[s.name] ?? 'project',
          serverInfo: s.serverInfo,
          protocolVersion: s.protocolVersion,
          unsupported: s.unsupported,
          tools: s.tools.map((t) => ({ name: t.name, description: t.description ?? '' })),
          ...login(s.name),
        })),
        failures: ext.mcp.failures,
        /** 已配置但本次未连接的 server 同样列出，否则它们在界面上消失。 */
        configured: [
          ...Object.keys(config.servers).map((name) => ({
            name,
            scope: config.scopeOf[name] ?? 'project',
            ...(config.servers[name]?.enabled === false ? { disabled: true } : {}),
            ...login(name),
          })),
          // 项目配置中尚未确认的服务：未启动，列出将要运行的命令。
          ...config.pending.map((p) => ({
            name: p.name,
            scope: 'project' as const,
            pendingCommand: p.command,
          })),
        ],
        error: config.error,
        login: d.caller === 'local',
      })
    } finally {
      await releaseExtensions(ext)
    }
  }

  /**
   * 登录与退出登录。服务按名称在合并后的配置中查找（与连接所用的是同一份），只接受 HTTP 服务。
   * 登录返回授权地址，令牌在回调中保存；退出登录删除令牌与注册得到的客户端，并重新连接。
   */
  const authMatch = /^\/api\/mcp\/([^/]+)\/(login|logout)$/.exec(p)
  if (authMatch && req.method === 'POST') {
    if (d.caller === 'remote') {
      return json({ error: 'forbidden', message: '经远程访问不能登录或退出登录 MCP 服务' }, 403)
    }
    let name: string
    try {
      name = decodeURIComponent(authMatch[1] as string)
    } catch {
      return json({ error: 'bad request', message: '服务名编码无效' }, 400)
    }
    const spec = (await loadScopedMcpConfig(d.workspaceRoot)).servers[name]
    if (!spec || !isHttpSpec(spec)) {
      return json({ error: 'not found', message: `没有名为「${name}」的 HTTP 类 MCP 服务` }, 404)
    }
    if (authMatch[2] === 'logout') {
      logoutMcp(spec)
      await afterLoginChange(d.bus, d.workspaceRoot)
      return json({ ok: true })
    }
    try {
      const url = await beginMcpLogin(name, spec, `http://127.0.0.1:${d.port}${MCP_OAUTH_CALLBACK}`)
      return json({ url })
    } catch (err) {
      return json(
        { error: 'invalid', message: err instanceof Error ? err.message : String(err) },
        422,
      )
    }
  }

  /**
   * 从本机上的现有配置中合并 server。
   *
   * 用户通常从其他 MCP 客户端整段复制配置，文件的键名可能是 `servers`，
   * 也可能是 `mcpServers`；`parseMcpConfig` 两者都识别，因此此处读取其解析结果，
   * 不另行识别键名。
   *
   * 同名不覆盖：本层已有同名 server 时整个请求返回 409 并列出名称，
   * 不从中选择一个保留。覆盖会直接删除用户自行配置的条目，且没有任何提示。
   *
   * 写回时使用本层已在使用的键：解析器同时识别两个键但只取其中一个，
   * 且 `servers` 优先。本层原文使用 `servers` 而此处写入 `mcpServers` 时，
   * 合并进来的条目会被整体忽略，界面不报任何错误。
   */
  if (p === '/api/mcp/import' && req.method === 'POST') {
    const scope = writableScope(url.searchParams.get('scope'))
    if (!scope) return json({ error: 'bad request', message: '只能写入项目层或全局层' }, 400)
    if (scope === 'global' && d.caller === 'remote') {
      return json({ error: 'forbidden', message: '经远程访问不能写入全局层的 MCP 配置' }, 403)
    }
    const body = (await req.json().catch(() => null)) as { path?: string } | null
    const src = body?.path?.trim()
    if (!src) return json({ error: 'bad request', message: '缺少文件路径' }, 400)

    if (d.caller === 'remote' && mentionsCredentialFile(await realpath(src).catch(() => src))) {
      return json({ error: 'invalid', message: `该文件是凭证文件，不能导入：${src}` }, 422)
    }
    const raw = await readFile(src, 'utf8').catch(() => null)
    if (raw === null) return json({ error: 'invalid', message: `无法读取该文件：${src}` }, 422)
    const incoming = parseMcpConfig(raw)
    const names = Object.keys(incoming.servers)
    // 未解析出任何条目时拒绝：否则指定了错误的文件时会报告导入成功而列表不变，
    // 用户无从得知原因。`error` 中是被忽略条目的原因。
    if (incoming.error || names.length === 0) {
      return json(
        { error: 'invalid', message: incoming.error ?? '该文件中没有可用的 MCP server' },
        422,
      )
    }

    const merged = await mergeMcpServers(d.workspaceRoot, scope, incoming.servers, {
      approve: d.caller !== 'remote',
    })
    if (!merged.ok) {
      return json(
        {
          error: merged.kind,
          message: merged.error,
          ...(merged.names ? { names: merged.names } : {}),
        },
        merged.kind === 'conflict' ? 409 : 422,
      )
    }
    // 保存与实际连接结果一并返回。
    return json(merged)
  }

  const deleteMatch = /^\/api\/mcp\/([^/]+)$/.exec(p)
  if (deleteMatch && req.method === 'DELETE') {
    let name: string
    try {
      name = decodeURIComponent(deleteMatch[1] as string).trim()
    } catch {
      return json({ error: 'bad request', message: '服务名编码无效' }, 400)
    }
    if (!name) return json({ error: 'bad request', message: '缺少服务名' }, 400)
    const scope = writableScope(url.searchParams.get('scope'))
    if (!scope) {
      return json({ error: 'bad request', message: '只能删除项目层或全局层的服务' }, 400)
    }
    const removed = await removeMcpServer(d.workspaceRoot, scope, name)
    if (!removed.ok) {
      return json(
        { error: removed.kind === 'missing' ? 'not found' : 'invalid', message: removed.error },
        removed.kind === 'missing' ? 404 : 422,
      )
    }
    return json({ ok: true })
  }

  return null
}
