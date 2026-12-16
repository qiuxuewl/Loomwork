/**
 * 覆盖范围：经远程访问到达的请求能取得与修改的内容。
 * - 凭证文件经服务端文件接口、画布导入与 MCP 导入均不可读（`tools` 的 `resolveInWorkspace`、`../canvas/assets.ts`、`../api/mcp.ts`）。
 * - 配置的读写（`../api/config.ts`）：名称形似凭证的请求头只下发屏蔽标记，回写屏蔽标记时沿用原值；`lanAccess` 只经 `/api/lan` 写入；
 *   远程请求不能修改钩子，不能改变沿用已保存凭证的接口地址。
 * - 远程请求不能写入全局层的 MCP 配置（`../api/mcp.ts`），不能安装插件（`../api/plugins.ts`）。
 * 是否为远程请求只由 `server.ts` 的远程监听器传入（`ApiDeps.caller`）。
 *
 * 监听器绑定回环地址（`ServeOptions.lanHost`），设备经配对码取得设备令牌后按局域网设备访问。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configDir, loadConfig, type QyConfig, saveConfig } from '@qywork/runtime'
import { ContentStore, contentPathFor, Store } from '@qywork/store'
import { REDACTED } from '@qywork/tools'
import { serve } from '../server.ts'

const KEY = 'sk-remote-scope-plaintext-0123456789'
const HEADER = 'hdr-remote-scope-secret-0123456789'

let handle: ReturnType<typeof serve>
let store: Store
let content: ContentStore
let workspaceRoot = ''
/** 测试工作区的 id：设备添加其他项目后，未带 `ws=` 的请求指向最近打开的项目。 */
let ws = ''
let lanPort = 0
let deviceToken = ''

const main = (path: string) => `http://127.0.0.1:${handle.port}${path}`
const lan = (path: string) => `http://127.0.0.1:${lanPort}${path}`
const local = () => ({
  authorization: `Bearer ${handle.token}`,
  'content-type': 'application/json',
})
const device = () => ({
  authorization: `Bearer ${deviceToken}`,
  'content-type': 'application/json',
})

type Wire = {
  config: Record<string, unknown> & { providers: Record<string, Record<string, unknown>> }
  version: string
}

async function readConfig(base: (path: string) => string, headers: Record<string, string>) {
  return (await (await fetch(base('/api/config'), { headers })).json()) as Wire
}

/** 以读取到的配置为基础修改后写回，返回状态码。 */
async function putConfig(
  base: (path: string) => string,
  headers: Record<string, string>,
  edit: (config: Wire['config']) => void,
): Promise<number> {
  const got = await readConfig(base, headers)
  const next = structuredClone(got.config)
  edit(next)
  const res = await fetch(base('/api/config'), {
    method: 'PUT',
    headers,
    body: JSON.stringify({ config: next, baseVersion: got.version }),
  })
  return res.status
}

/** 用例之间恢复的配置。远程访问开启之后带 `lanAccess`：直接落盘的配置不带它时，下一次写入后局域网监听器随之关闭。 */
const baseConfig = (): QyConfig => ({
  ...(lanPort ? { lanAccess: { enabled: true, port: lanPort } } : {}),
  providers: {
    main: {
      kind: 'openai_chat_completions',
      baseUrl: 'https://api.example.com/v1',
      apiKey: KEY,
      headers: { 'x-api-key': HEADER, 'user-agent': 'demo/1.0' },
      models: { m1: {} },
    },
  },
})

beforeAll(async () => {
  await saveConfig(baseConfig())
  workspaceRoot = await mkdtemp(join(tmpdir(), 'qywork-remote-scope-'))
  const dbPath = join(workspaceRoot, 'db.sqlite3')
  store = new Store({ path: dbPath })
  content = new ContentStore(contentPathFor(dbPath))
  handle = serve({
    store,
    config: await loadConfig(),
    workspaceRoot,
    content,
    port: 0,
    host: '127.0.0.1',
    lanHost: '127.0.0.1',
  })
  ws = (
    (await (await fetch(main('/api/workspace'), { headers: local() })).json()) as { id: string }
  ).id
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') })
  lanPort = probe.port ?? 0
  await probe.stop(true)
  const on = await fetch(main('/api/lan'), {
    method: 'PUT',
    headers: local(),
    body: JSON.stringify({ enabled: true, port: lanPort }),
  })
  expect(on.status).toBe(200)
  const issued = await fetch(main('/api/lan/code'), { method: 'POST', headers: local() })
  const { code } = ((await issued.json()) as { code: { code: string } }).code
  const paired = await fetch(lan('/api/pair'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  })
  deviceToken = ((await paired.json()) as { token: string }).token
})

afterAll(async () => {
  await handle?.stop()
  store?.close()
  content?.close()
})

describe('凭证文件', () => {
  /**
   * 原始失败形状：设备从 `GET /api/config` 的 `path` 得知全局数据目录，把它添加为项目后，
   * `/api/files/raw?path=config.json` 与 `/api/files/preview` 答复 200，正文含明文 key。
   */
  test('设备把全局数据目录添加为项目后，文件接口不返回 config.json 的内容', async () => {
    const added = await fetch(lan('/api/workspaces'), {
      method: 'POST',
      headers: device(),
      body: JSON.stringify({ path: configDir() }),
    })
    expect(added.status).toBe(200)
    const home = ((await added.json()) as { workspace: { id: string } }).workspace.id
    for (const route of ['raw', 'preview']) {
      const res = await fetch(lan(`/api/files/${route}?path=config.json&ws=${home}`), {
        headers: device(),
      })
      const body = await res.text()
      expect({ route, ok: res.ok, leaked: body.includes(KEY) }).toEqual({
        route,
        ok: false,
        leaked: false,
      })
    }
  })

  test('画布导入与 MCP 导入不读取凭证文件', async () => {
    const created = await fetch(lan(`/api/canvas/new?ws=${ws}`), {
      method: 'POST',
      headers: device(),
      body: JSON.stringify({}),
    })
    const canvas = ((await created.json()) as { path: string }).path
    const imported = await fetch(lan(`/api/canvas/import?ws=${ws}`), {
      method: 'POST',
      headers: device(),
      body: JSON.stringify({
        path: canvas,
        files: [join(configDir(), 'config.json')],
        near: { x: 0, y: 0 },
      }),
    })
    expect(imported.status).toBe(422)
    expect(existsSync(join(workspaceRoot, 'uploads', 'config.json'))).toBe(false)

    await writeFile(
      join(configDir(), 'mcp.json'),
      JSON.stringify({ servers: { s: { command: 'x', env: { TOKEN: KEY } } } }),
    )
    const merged = await fetch(lan(`/api/mcp/import?scope=project&ws=${ws}`), {
      method: 'POST',
      headers: device(),
      body: JSON.stringify({ path: join(configDir(), 'mcp.json') }),
    })
    expect(merged.status).toBe(422)
    expect(existsSync(join(workspaceRoot, '.agents', 'mcp.json'))).toBe(false)
    await rm(join(configDir(), 'mcp.json'))
  })
})

describe('请求头与接口地址', () => {
  /** 原始失败形状：设备经 `GET /api/config` 取得名称形似凭证的请求头的明文。 */
  test('读接口对本机与远程都只下发凭证型请求头的屏蔽标记；原样写回时沿用原值', async () => {
    await saveConfig(baseConfig())
    for (const [base, headers] of [
      [lan, device()],
      [main, local()],
    ] as const) {
      const got = await readConfig(base, headers)
      expect(JSON.stringify(got)).not.toContain(HEADER)
      expect(got.config.providers.main?.headers).toEqual({
        'x-api-key': REDACTED,
        'user-agent': 'demo/1.0',
      })
    }
    expect(await putConfig(main, local(), (c) => Object.assign(c, { mode: 'auto' }))).toBe(200)
    expect((await loadConfig()).providers.main?.headers).toEqual({
      'x-api-key': HEADER,
      'user-agent': 'demo/1.0',
    })
  })

  test('写回屏蔽标记而该请求头没有已保存的值时答复 422，不落盘', async () => {
    await saveConfig(baseConfig())
    const status = await putConfig(main, local(), (c) => {
      c.providers.main!.headers = { authorization: REDACTED }
    })
    expect(status).toBe(422)
    expect((await loadConfig()).providers.main?.headers?.['x-api-key']).toBe(HEADER)
  })

  /**
   * 原始失败形状：设备把接口地址改为自己指定的地址并保留 `hasApiKey`，再调用拉取型号，本机把明文 key 与凭证型请求头发往该地址。
   * 本用例只核对写入被拒绝且不落盘，不发出拉取请求。
   */
  test('远程请求改变沿用已保存凭证的接口地址时答复 403，不落盘；本机界面照常保存', async () => {
    await saveConfig(baseConfig())
    const target = 'http://127.0.0.1:9/v1'
    const redirect = (c: Wire['config']) => {
      c.providers.main!.baseUrl = target
    }
    expect(await putConfig(lan, device(), redirect)).toBe(403)
    expect((await loadConfig()).providers.main?.baseUrl).toBe('https://api.example.com/v1')

    // 远程请求同时填写新的 key 与请求头时可以修改地址：发往新地址的不是已保存的凭证。
    expect(
      await putConfig(lan, device(), (c) => {
        redirect(c)
        c.providers.main!.apiKey = 'sk-entered-on-device'
        c.providers.main!.headers = { 'x-api-key': 'entered-on-device' }
      }),
    ).toBe(200)

    await saveConfig(baseConfig())
    expect(await putConfig(main, local(), redirect)).toBe(200)
    const saved = (await loadConfig()).providers.main
    expect([saved?.baseUrl, saved?.apiKey, saved?.headers?.['x-api-key']]).toEqual([
      target,
      KEY,
      HEADER,
    ])
  })
})

describe('远程请求不能写入的配置', () => {
  /** 原始失败形状：设备经 `PUT /api/config` 写入全局钩子，钩子在之后的每一轮执行设备指定的命令，吊销设备后仍在配置中。 */
  test('远程请求不能修改钩子；未修改钩子的保存照常；本机界面可以修改', async () => {
    await saveConfig(baseConfig())
    const hook = { event: 'UserPromptSubmit' as const, command: 'echo remote' }
    expect(await putConfig(lan, device(), (c) => Object.assign(c, { hooks: [hook] }))).toBe(403)
    expect((await loadConfig()).hooks).toBeUndefined()
    expect(await putConfig(main, local(), (c) => Object.assign(c, { hooks: [hook] }))).toBe(200)
    expect(await putConfig(lan, device(), (c) => Object.assign(c, { mode: 'full' }))).toBe(200)
    expect(await putConfig(lan, device(), (c) => Object.assign(c, { hooks: [] }))).toBe(403)
    expect((await loadConfig()).hooks).toEqual([hook])
  })

  /** 原始失败形状：设备经 `PUT /api/config` 把二维码中的外部地址改为任意地址，而 `/api/lan` 对设备返回 404。 */
  test('配置写接口不修改 lanAccess：本机与远程请求都只能经 /api/lan 修改', async () => {
    const before = (await loadConfig()).lanAccess
    const moved = { enabled: true, port: lanPort, externalUrl: 'https://elsewhere.example' }
    for (const [base, headers] of [
      [lan, device()],
      [main, local()],
    ] as const) {
      expect(await putConfig(base, headers, (c) => Object.assign(c, { lanAccess: moved }))).toBe(
        200,
      )
      expect((await loadConfig()).lanAccess).toEqual(before)
    }
  })

  /** 原始失败形状：设备上传一个附件作为 MCP 配置并导入全局层，其中的命令随即在本机启动，吊销设备后仍在全局配置中。 */
  test('远程请求不能导入全局层的 MCP 配置，不能安装插件', async () => {
    const file = join(workspaceRoot, 'servers.json')
    await writeFile(file, JSON.stringify({ servers: { remote: { command: 'echo' } } }))
    const global = await fetch(lan(`/api/mcp/import?scope=global&ws=${ws}`), {
      method: 'POST',
      headers: device(),
      body: JSON.stringify({ path: file }),
    })
    expect(global.status).toBe(403)
    expect(existsSync(join(configDir(), 'mcp.json'))).toBe(false)

    const plugin = await fetch(lan(`/api/plugins/install?ws=${ws}`), {
      method: 'POST',
      headers: device(),
      body: JSON.stringify({ path: workspaceRoot }),
    })
    expect(plugin.status).toBe(403)
    const localPlugin = await fetch(main(`/api/plugins/install?ws=${ws}`), {
      method: 'POST',
      headers: local(),
      body: JSON.stringify({ path: workspaceRoot }),
    })
    expect(localPlugin.status).toBe(422)
  })
})
