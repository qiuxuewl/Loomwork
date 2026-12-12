/**
 * 覆盖 `AgentsSettings.tsx` 的角色删除：删除以 `team.json` 原文为基础整体写回。
 *
 * 原始失败形状：原文读取失败时按空对象写回，删除一个角色即把编排图、规则与其余角色一并清空。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let store: typeof import('../../lib/store/index.ts')
let originalApi: typeof store.client.api

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  store = await import('../../lib/store/index.ts')
  originalApi = store.client.api
})
afterAll(async () => {
  store.client.api = originalApi
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function click(target: HTMLElement) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (target as unknown as { $$click?: (e: MouseEvent) => void }).$$click
  if (delegated) delegated.call(target, event)
  else target.dispatchEvent(event)
}

test('原文已取得时删除只移除该角色，编排图与其余角色保留', async () => {
  const puts: unknown[] = []
  const raw = { roles: [{ id: 'a' }, { id: 'b' }], plan: [{ role: 'b' }] }
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/team') {
      return {
        roles: [
          { id: 'a', name: '审阅', description: '' },
          { id: 'b', name: '编写', description: '' },
        ],
        rules: null,
        error: null,
      } as T
    }
    if (path === '/api/team/cli') return { agents: [] } as T
    if (path === '/api/team/raw') {
      if (init?.method === 'PUT') {
        puts.push(JSON.parse(JSON.parse(String(init.body)).raw))
        return { ok: true } as T
      }
      return { path: 'D:\\ws\\.qy\\team.json', exists: true, raw: JSON.stringify(raw) } as T
    }
    throw new Error(`unexpected ${path}`)
  }

  const { render } = await import('solid-js/web')
  const { default: AgentsSettings } = await import('./AgentsSettings.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <AgentsSettings />, host)
  try {
    await tick()
    await tick()
    const remove = host.querySelector<HTMLButtonElement>('button[aria-label="删除角色 审阅"]')!
    expect(remove.disabled).toBe(false)
    click(remove)
    click(document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')!)
    await tick()
    expect(puts).toEqual([{ roles: [{ id: 'b' }], plan: [{ role: 'b' }] }])
  } finally {
    dispose()
    host.remove()
  }
})

test('team.json 原文读取失败时不能删除角色，也不写回', async () => {
  const puts: string[] = []
  store.client.api = async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path === '/api/team') {
      return {
        roles: [
          { id: 'a', name: '审阅', description: '' },
          { id: 'b', name: '编写', description: '' },
        ],
        rules: null,
        error: null,
      } as T
    }
    if (path === '/api/team/cli') return { agents: [] } as T
    if (path === '/api/team/raw') {
      if (init?.method === 'PUT') {
        puts.push(String(init.body))
        return { ok: true } as T
      }
      throw new Error('读取失败')
    }
    throw new Error(`unexpected ${path}`)
  }

  const { render } = await import('solid-js/web')
  const { default: AgentsSettings } = await import('./AgentsSettings.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <AgentsSettings />, host)
  try {
    await tick()
    await tick()
    const remove = host.querySelector<HTMLButtonElement>('button[aria-label="删除角色 审阅"]')!
    expect(remove).not.toBeNull()
    expect(remove.disabled).toBe(true)

    // 入口被绕过时写入同样拒绝：确认删除后不发出 PUT。
    click(remove)
    const confirm = document.querySelector<HTMLButtonElement>('.confirm-dialog .btn-primary')
    if (confirm) click(confirm)
    await tick()
    expect(puts).toEqual([])
  } finally {
    dispose()
    host.remove()
  }
})
