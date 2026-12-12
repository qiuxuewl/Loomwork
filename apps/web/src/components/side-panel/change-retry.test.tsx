/**
 * 覆盖 `side-panel/ChangeRecord.tsx` 清单末尾的失败提示与重试，以及 `lib/store/views/changes.ts` 的 `refreshLatestChangeTurn`。
 *
 * 原始失败形状：一轮结束时重新读取最新一轮失败，清单末尾显示「历史记录加载失败」；之后的重新读取成功也不清除它，
 * 没有更早的分页时点击「重试」没有任何请求。
 */

import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
  ;(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return []
    }
  }
})

let dispose: (() => void) | undefined
const restores: (() => void)[] = []

afterEach(async () => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  for (const restore of restores.splice(0).reverse()) restore()
  const store = await import('../../lib/store/index.ts')
  store.setState({ activeConversation: null, views: {} })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(done: () => boolean, detail: () => string) {
  for (let i = 0; i < 200; i += 1) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未在时限内更新：${detail()}`)
}

const turn = (userMessageId: string, text: string) => ({
  userMessageId,
  text,
  origin: null,
  createdAt: 1,
  steps: [
    {
      id: `st_${userMessageId}`,
      toolName: 'edit_file',
      args: { path: 'a.ts' },
      fileChanges: [{ path: 'a.ts', changeType: 'modified' as const, additions: 1, deletions: 0 }],
      via: null,
    },
  ],
})

const PAGE = {
  turns: [turn('ms_1', '最新')],
  totals: { paths: ['a.ts'], additions: 1, deletions: 0 },
  nextCursor: null,
}

/** 已读取过一页、没有更早分页的变更页。前 `failures` 次请求失败，其后返回 `PAGE`。 */
async function mount(failures: number) {
  const store = await import('../../lib/store/index.ts')
  const original = store.client.api
  const requests: string[] = []
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    requests.push(path)
    if (requests.length <= failures) throw new Error('网络断开')
    return PAGE
  }
  restores.push(() => {
    store.client.api = original
  })
  store.setState({
    activeConversation: 'cv_retry',
    views: {
      cv_retry: {
        transcript: [],
        history: { loading: null, nextCursor: null, earlierTurns: [], error: null },
        changes: { ...structuredClone(PAGE), loading: null, error: null },
        runUserMessageId: null,
        runStartedAt: null,
        runId: null,
        liveSeq: 0,
        runSeq: 0,
        usage: null,
        generatingToolCall: false,
        request: null,
        error: null,
      } as never,
    },
  })
  const { render } = await import('solid-js/web')
  const { ChangeRecord } = await import('./ChangeRecord.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <ChangeRecord />, host as unknown as HTMLElement)
  await waitFor(
    () => host.querySelectorAll('.change-turn').length === 1,
    () => host.innerHTML,
  )
  return { host, requests }
}

const failure = (host: HTMLElement) =>
  host.querySelector('.change-more [role="alert"]')?.textContent ?? null

test('最新一轮重新读取失败后，再次读取成功时清单末尾的失败提示清除', async () => {
  const { host } = await mount(1)
  const { refreshLatestChangeTurn } = await import('../../lib/store/views/changes.ts')
  await refreshLatestChangeTurn('cv_retry')
  await waitFor(
    () => failure(host) === '历史记录加载失败：网络断开',
    () => host.innerHTML,
  )
  await refreshLatestChangeTurn('cv_retry')
  await waitFor(
    () => failure(host) === null,
    () => `${failure(host)}`,
  )
})

test('没有更早的分页时，清单末尾的「重试」从首页重新读取', async () => {
  const { host, requests } = await mount(1)
  const { refreshLatestChangeTurn } = await import('../../lib/store/views/changes.ts')
  await refreshLatestChangeTurn('cv_retry')
  await waitFor(
    () => failure(host) !== null,
    () => host.innerHTML,
  )
  host.querySelector<HTMLButtonElement>('.change-more .btn-ghost')!.click()
  await waitFor(
    () => failure(host) === null,
    () => `${failure(host)} ${JSON.stringify(requests)}`,
  )
  expect(requests).toHaveLength(2)
  expect(new URLSearchParams(requests[1]!.split('?')[1]).get('before')).toBeNull()
})
