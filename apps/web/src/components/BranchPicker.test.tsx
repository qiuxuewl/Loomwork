/**
 * 覆盖 `BranchPicker.tsx` 切换分支期间的菜单状态。
 *
 * 原始失败形状：切换请求在途时菜单项仍可点击，再点另一个分支会并发发出第二次切换，
 * 两次 `git switch` 争用同一个仓库，后一次以索引锁报错。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function until(check: () => boolean, what: () => string) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未在时限内更新：${what()}`)
}

test('切换请求在途时禁用全部分支项，请求结束后恢复', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { BranchPicker } = await import('./BranchPicker.tsx')
  const original = store.client.api
  const switches: string[] = []
  let finish: (() => void) | undefined
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path, init) => {
    if (path === '/api/git/branches') {
      return {
        branches: [
          { name: 'main', current: true },
          { name: 'dev', current: false },
          { name: 'feat', current: false },
        ],
      }
    }
    if (path === '/api/git/switch') {
      switches.push(JSON.parse(String(init?.body)).branch)
      await new Promise<void>((resolve) => {
        finish = resolve
      })
      throw new Error('以下文件的本地改动会被覆盖：a.txt')
    }
    throw new Error(`未预期请求：${path}`)
  }
  store.setState('git', { branch: 'main' } as never)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <BranchPicker />, host as unknown as HTMLElement)
  const item = (name: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('.branch-item')].find(
      (b) => b.textContent === name,
    )!
  try {
    host.querySelector<HTMLButtonElement>('.mode-chip')!.click()
    await until(
      () => host.querySelectorAll('.branch-item').length === 3,
      () => host.innerHTML,
    )
    item('dev').click()
    await until(
      () => switches.length === 1,
      () => JSON.stringify(switches),
    )
    expect(item('feat').disabled).toBe(true)
    item('feat').click()
    finish?.()
    await until(
      () => host.querySelector('.branch-error') !== null,
      () => host.innerHTML,
    )
    expect(switches).toEqual(['dev'])
    expect(item('feat').disabled).toBe(false)
  } finally {
    dispose()
    host.remove()
    store.client.api = original
    store.setState('git', null)
  }
})
