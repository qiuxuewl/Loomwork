/** 覆盖 `PluginsPanel.tsx` 的条目说明：权限以界面名称显示，不显示清单中的权限名。 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

/** 原始失败形状：插件卡片显示「权限 workspace:read、process:exec」。 */
test('插件权限显示为界面名称', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { Suspense } = await import('solid-js')
  const { PluginsPanel } = await import('./PluginsPanel.tsx')
  const originalApi = store.client.api
  store.client.api = async <T,>(path: string) => {
    if (path !== '/api/plugins') throw new Error(`未预期请求：${path}`)
    return {
      dir: 'C:/plugins',
      plugins: [
        {
          id: 'demo',
          name: '示例',
          version: '1.0.0',
          permissions: ['workspace:read', 'workspace:write', 'process:exec', 'network', 'storage'],
          tools: [],
          process: 'declarative',
        },
      ],
      failures: [],
    } as T
  }
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Suspense>
        <PluginsPanel />
      </Suspense>
    ),
    host,
  )
  try {
    for (let i = 0; i < 100 && !host.querySelector('.entry-desc'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(host.querySelector('.entry-desc')?.textContent).toBe(
      '示例 · 1.0.0 · 0 个工具 · 权限 读取、写入、执行、网络访问、私有存储',
    )
  } finally {
    dispose()
    host.remove()
    store.client.api = originalApi
  }
})
