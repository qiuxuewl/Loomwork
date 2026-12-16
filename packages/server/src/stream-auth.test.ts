/**
 * 覆盖范围：`server.ts` 中 `/stream` 连接的握手截止时间（`ServeOptions.helloTimeoutMs`）。
 *
 * WebSocket 的空闲超时按 ping 的应答重新计时，标准客户端自动应答 ping，因此不发送 hello 的连接不会因空闲而关闭；
 * 未配对的设备可以在局域网监听器上打开任意数量、无限期保持的连接。截止时间按连接计时，与是否收到数据无关。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, saveConfig } from '@qywork/runtime'
import { ContentStore, contentPathFor, Store } from '@qywork/store'
import { serve } from './server.ts'

let handle: ReturnType<typeof serve>
let store: Store
let content: ContentStore

beforeAll(async () => {
  await saveConfig({ providers: {} })
  const dir = await mkdtemp(join(tmpdir(), 'qywork-stream-auth-'))
  const dbPath = join(dir, 'db.sqlite3')
  store = new Store({ path: dbPath })
  content = new ContentStore(contentPathFor(dbPath))
  handle = serve({
    store,
    config: await loadConfig(),
    workspaceRoot: dir,
    content,
    port: 0,
    host: '127.0.0.1',
    helloTimeoutMs: 300,
  })
})

afterAll(async () => {
  await handle?.stop()
  store?.close()
  content?.close()
})

/** 打开 `/stream`，返回连接与关闭码。 */
async function open(): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/stream?origin=mobile`)
  const closed = new Promise<number>((resolve) =>
    ws.addEventListener('close', (e) => resolve(e.code)),
  )
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }))
  return { ws, closed }
}

test('未在截止时间内发送 hello 的连接以 1008 关闭，持续发送其他帧不延长截止时间', async () => {
  const silent = await open()
  const chatty = await open()
  const timer = setInterval(() => chatty.ws.send('{}'), 50)
  try {
    expect(await silent.closed).toBe(1008)
    expect(await chatty.closed).toBe(1008)
  } finally {
    clearInterval(timer)
  }
})

test('截止时间之前完成握手的连接不受影响', async () => {
  const { ws, closed } = await open()
  const first = new Promise<{ type: string }>((resolve) =>
    ws.addEventListener('message', (e) => resolve(JSON.parse(String(e.data))), { once: true }),
  )
  ws.send(JSON.stringify({ type: 'hello', token: handle.token, origin: 'mobile' }))
  expect((await first).type).toBe('hello.ok')
  await Bun.sleep(600)
  expect(ws.readyState).toBe(WebSocket.OPEN)
  ws.close()
  await closed
})
