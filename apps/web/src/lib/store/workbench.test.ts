/** 覆盖 `workbench.ts`：工作台调用插件工具的请求参数。 */

import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let workbench: typeof import('./workbench.ts')
let client: typeof import('./client.ts')['client']
let original: (typeof client)['api']

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  workbench = await import('./workbench.ts')
  client = (await import('./client.ts')).client
  original = client.api
})

afterEach(() => {
  ;(client as unknown as { api: typeof original }).api = original
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

test('调用插件工具不设客户端超时：调用时限由服务端按插件的时限给出', async () => {
  const seen: { path: string; timeoutMs: unknown }[] = []
  ;(
    client as unknown as {
      api: (path: string, init?: { timeoutMs?: unknown }) => Promise<unknown>
    }
  ).api = async (path, init) => {
    seen.push({ path, timeoutMs: init?.timeoutMs })
    return { ok: true }
  }
  await workbench.callWorkbenchTool('demo', 'run', { a: 1 })
  expect(seen).toEqual([{ path: '/api/plugins/demo/call', timeoutMs: null }])
})
