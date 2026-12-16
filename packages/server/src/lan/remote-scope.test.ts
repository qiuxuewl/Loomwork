/**
 * 覆盖范围：经远程访问到达的请求能取得与修改的内容。
 * - 凭证文件经服务端文件接口、画布导入与 MCP 导入均不可读（`tools` 的 `resolveInWorkspace`、`../canvas/assets.ts`、`../api/mcp.ts`）。
 *
 * 监听器绑定回环地址（`ServeOptions.lanHost`），设备经配对码取得设备令牌后按局域网设备访问。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configDir, loadConfig, saveConfig } from '@qywork/runtime'
import { ContentStore, contentPathFor, Store } from '@qywork/store'
import { serve } from '../server.ts'

const KEY = 'sk-remote-scope-plaintext-0123456789'

let handle: ReturnType<typeof serve>
let store: Store
let content: ContentStore
let workspaceRoot = ''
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

beforeAll(async () => {
  await saveConfig({
    providers: {
      main: {
        kind: 'openai_chat_completions',
        baseUrl: 'https://api.example.com/v1',
        apiKey: KEY,
        models: { m1: {} },
      },
    },
  })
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
    const ws = ((await added.json()) as { workspace: { id: string } }).workspace.id
    for (const route of ['raw', 'preview']) {
      const res = await fetch(lan(`/api/files/${route}?path=config.json&ws=${ws}`), {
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
    const created = await fetch(lan('/api/canvas/new'), {
      method: 'POST',
      headers: device(),
      body: JSON.stringify({}),
    })
    const canvas = ((await created.json()) as { path: string }).path
    const imported = await fetch(lan('/api/canvas/import'), {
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
    const merged = await fetch(lan('/api/mcp/import?scope=project'), {
      method: 'POST',
      headers: device(),
      body: JSON.stringify({ path: join(configDir(), 'mcp.json') }),
    })
    expect(merged.status).toBe(422)
    expect(existsSync(join(workspaceRoot, '.agents', 'mcp.json'))).toBe(false)
  })
})
