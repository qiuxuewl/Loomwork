/**
 * 覆盖 `SchedulesPanel.tsx`。
 *
 * 面板读取的 API 与仓储另有测试（`packages/server/src/scheduler.test.ts`），本文件只验证面板本身：
 * 上次触发的三种结果各显示哪一行、哪些变化触发重新获取、启停开关发送的请求内容。
 *
 * **DOM 在本文件内注册、用后注销**，理由同 `LoadState.test.tsx`：happy-dom 的全局对象带有自身的
 * `fetch`，注册为全局会使服务端各包的测试全部失败。
 *
 * **桩设在 `client.api` 上，不设在 `settings.ts` 的导出上**：面板经由 `loadSchedules` /
 * `updateSchedule` 到达同一个出口，桩设在出口才能同时验证请求方法与请求体。`ws=` 由 `api()`
 * 内部拼接，桩收到的是拼接前的路径。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ScheduleView } from '@qywork/core'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})

let dispose: (() => void) | undefined
let restoreApi: (() => void) | undefined

beforeEach(async () => {
  const store = await import('../lib/store/index.ts')
  store.setState({ connection: 'ready', busyConversations: [] })
})

afterEach(async () => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
  restoreApi?.()
  restoreApi = undefined
  const store = await import('../lib/store/index.ts')
  store.setWorkspace(null)
  store.setState({ busyConversations: [] })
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

interface Call {
  path: string
  method: string
  body: string | null
}

/** 记录每条请求，并返回调用方提供的应答。 */
async function stub(reply: (path: string, init?: RequestInit) => unknown): Promise<Call[]> {
  const store = await import('../lib/store/index.ts')
  const original = store.client.api
  const calls: Call[] = []
  ;(
    store.client as unknown as { api: (path: string, init?: RequestInit) => Promise<unknown> }
  ).api = async (path: string, init?: RequestInit) => {
    calls.push({
      path,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : null,
    })
    return reply(path, init)
  }
  restoreApi = () => {
    ;(store.client as unknown as { api: typeof original }).api = original
  }
  return calls
}

function schedule(over: Partial<ScheduleView>): ScheduleView {
  return {
    id: 'sc_1',
    workspaceRoot: 'C:\\work',
    title: '每日汇报',
    prompt: '汇报一遍今天的改动。',
    kind: 'interval',
    everyMinutes: 60,
    enabled: true,
    createdAt: 1,
    newConversation: false,
    nextRunAt: null,
    due: false,
    lastRun: null,
    ...over,
  }
}

async function mount() {
  const { render } = await import('solid-js/web')
  const { SchedulesPanel } = await import('./SchedulesPanel.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  dispose = render(() => <SchedulesPanel />, host as unknown as HTMLElement)
  return host
}

describe('上次触发的结果', () => {
  test('没有执行记录 / 失败带正文 / 被中断 各显示一行，执行完毕的任务不显示文字', async () => {
    await stub(() => ({
      runtimeOnly: '仅在应用运行时触发',
      schedules: [
        schedule({
          id: 'sc_none',
          title: '有触发时刻没有执行记录',
          lastRunAt: 1_700_000_000_000,
          lastRun: {
            conversationId: 'cv_a',
            runId: null,
            status: null,
            errorMessage: null,
            startedAt: null,
          },
        }),
        schedule({
          id: 'sc_failed',
          title: '上次失败',
          lastRunAt: 1_700_000_000_000,
          lastRun: {
            conversationId: 'cv_b',
            runId: 'rn_b',
            status: 'failed',
            errorMessage: 'Incorrect API key provided',
            startedAt: 1_700_000_000_000,
          },
        }),
        schedule({
          id: 'sc_interrupted',
          title: '上次被中断',
          lastRunAt: 1_700_000_000_000,
          lastRun: {
            conversationId: 'cv_c',
            runId: 'rn_c',
            status: 'interrupted',
            errorMessage: null,
            startedAt: 1_700_000_000_000,
          },
        }),
        schedule({
          id: 'sc_done',
          title: '跑完了',
          lastRunAt: 1_700_000_000_000,
          lastRun: {
            conversationId: 'cv_d',
            runId: 'rn_d',
            status: 'done',
            errorMessage: null,
            startedAt: 1_700_000_000_000,
          },
        }),
      ],
    }))

    const host = await mount()
    await waitFor(
      () => host.querySelectorAll('.schedule-card').length === 4,
      () => `卡片 ${host.querySelectorAll('.schedule-card').length} 张`,
    )
    const cards = [...host.querySelectorAll('.schedule-card')]
    const badOf = (i: number) => cards[i]?.querySelector('.field-hint.bad')?.textContent ?? null

    expect(badOf(0)).toBe('没有执行记录')
    expect(badOf(1)).toBe('上次失败：Incorrect API key provided')
    expect(badOf(2)).toBe('上次被中断')
    // 执行完毕的任务无需说明，该行不显示，不写「成功」。
    expect(badOf(3)).toBeNull()
  })

  test('失败但没有报错正文时明确显示，不显示不完整的句子', async () => {
    await stub(() => ({
      runtimeOnly: '仅在应用运行时触发',
      schedules: [
        schedule({
          lastRunAt: 1_700_000_000_000,
          lastRun: {
            conversationId: 'cv_e',
            runId: 'rn_e',
            status: 'failed',
            errorMessage: null,
            startedAt: 1_700_000_000_000,
          },
        }),
      ],
    }))
    const host = await mount()
    await waitFor(
      () => host.querySelector('.field-hint.bad') !== null,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.field-hint.bad')?.textContent).toBe('上次失败：没有报错正文')
  })
})

describe('触发重新获取的变化', () => {
  test('切换项目时重新获取，列出新项目的定时任务', async () => {
    const store = await import('../lib/store/index.ts')
    const calls = await stub(() => ({
      runtimeOnly: '仅在应用运行时触发',
      schedules: [
        schedule({
          id: `sc_${store.workspace()?.id ?? 'none'}`,
          title: store.workspace()?.id ?? '',
        }),
      ],
    }))

    store.setWorkspace({ id: 'ws_a', root: 'C:\\a', name: 'a' })
    const host = await mount()
    await waitFor(
      () => host.querySelector('.schedule-title')?.textContent === 'ws_a',
      () => host.textContent ?? '',
    )
    expect(calls.filter((c) => c.path === '/api/schedules').length).toBe(1)

    store.setWorkspace({ id: 'ws_b', root: 'C:\\b', name: 'b' })
    await waitFor(
      () => host.querySelector('.schedule-title')?.textContent === 'ws_b',
      () => host.textContent ?? '',
    )
    expect(calls.filter((c) => c.path === '/api/schedules').length).toBe(2)
  })

  test('运行中的会话集合变化时重新获取：后台触发不经过此面板', async () => {
    const store = await import('../lib/store/index.ts')
    let turn = 0
    const calls = await stub(() => {
      turn += 1
      return {
        runtimeOnly: '仅在应用运行时触发',
        schedules: [schedule({ title: `第 ${turn} 次` })],
      }
    })

    store.setWorkspace({ id: 'ws_busy', root: 'C:\\busy', name: 'busy' })
    const host = await mount()
    await waitFor(
      () => host.querySelector('.schedule-title')?.textContent === '第 1 次',
      () => host.textContent ?? '',
    )

    // 一次触发创建的会话进入 busy 集合，执行完毕后移出，两次变化各触发一次重新获取。
    store.setState({ busyConversations: ['cv_sched'] })
    await waitFor(
      () => host.querySelector('.schedule-title')?.textContent === '第 2 次',
      () => host.textContent ?? '',
    )
    store.setState({ busyConversations: [] })
    await waitFor(
      () => host.querySelector('.schedule-title')?.textContent === '第 3 次',
      () => host.textContent ?? '',
    )
    expect(calls.filter((c) => c.path === '/api/schedules').length).toBe(3)
  })
})

describe('启停开关', () => {
  test('只发送 enabled 一个字段，返回后重新获取一次', async () => {
    const store = await import('../lib/store/index.ts')
    let enabled = true
    const calls = await stub((_path, init) => {
      if (init?.method === 'PUT') {
        enabled = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled
        return { schedule: schedule({ enabled }) }
      }
      return {
        runtimeOnly: '仅在应用运行时触发',
        schedules: [schedule({ enabled })],
      }
    })

    store.setWorkspace({ id: 'ws_toggle', root: 'C:\\t', name: 't' })
    const host = await mount()
    await waitFor(
      () => host.querySelector('.schedule-actions button')?.textContent === '停用',
      () => host.textContent ?? '',
    )

    host.querySelector<HTMLButtonElement>('.schedule-actions button')?.click()
    await waitFor(
      () => host.querySelector('.schedule-actions button')?.textContent === '启用',
      () => host.textContent ?? '',
    )

    const put = calls.filter((c) => c.method === 'PUT')
    expect(put.length).toBe(1)
    expect(put[0]?.path).toBe('/api/schedules/sc_1')
    // 不带任何时间字段：服务端沿用现值，带上时间字段等于让面板复述一份它不具有权威的配置。
    expect(JSON.parse(String(put[0]?.body))).toEqual({ enabled: false })
    expect(calls.filter((c) => c.path === '/api/schedules').length).toBe(2)
    expect(host.querySelector('.schedule-card')?.classList.contains('off')).toBe(true)
  })

  test('写入失败时显示错误原文，卡片保留', async () => {
    const store = await import('../lib/store/index.ts')
    await stub((_path, init) => {
      if (init?.method === 'PUT') throw new Error('间隔必须是不小于 1 的分钟数')
      return { runtimeOnly: '仅在应用运行时触发', schedules: [schedule({})] }
    })

    store.setWorkspace({ id: 'ws_bad', root: 'C:\\b', name: 'b' })
    const host = await mount()
    await waitFor(
      () => host.querySelector('.schedule-actions button') !== null,
      () => host.textContent ?? '',
    )
    host.querySelector<HTMLButtonElement>('.schedule-actions button')?.click()
    await waitFor(
      () => host.querySelector('.settings-notices.bad') !== null,
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.settings-notices.bad')?.textContent).toBe(
      '间隔必须是不小于 1 的分钟数',
    )
    expect(host.querySelectorAll('.schedule-card').length).toBe(1)
  })
})

describe('立即运行', () => {
  const runButton = (host: HTMLElement) =>
    [...host.querySelectorAll<HTMLButtonElement>('.schedule-actions button')].find(
      (b) => b.textContent === '立即运行',
    )

  /** 原始失败形状：上一轮仍在排队或执行时按钮照常可点，点击后服务端以 409「上一次触发尚未执行完毕」拒绝。 */
  test('上一轮排队或执行中时不可点击，进入终态后恢复', async () => {
    const store = await import('../lib/store/index.ts')
    let status: 'queued' | 'running' | 'done' = 'running'
    await stub(() => ({
      runtimeOnly: '仅在应用运行时触发',
      schedules: [
        schedule({
          lastRunAt: 1_700_000_000_000,
          lastRun: {
            conversationId: 'cv_run',
            runId: 'rn_run',
            status,
            errorMessage: null,
            startedAt: 1_700_000_000_000,
          },
        }),
      ],
    }))
    store.setWorkspace({ id: 'ws_run', root: 'C:\\run', name: 'run' })
    const host = await mount()
    await waitFor(
      () => runButton(host) !== undefined,
      () => host.textContent ?? '',
    )
    expect(runButton(host)?.disabled).toBe(true)

    status = 'queued'
    store.setState({ busyConversations: ['cv_run'] })
    await waitFor(
      () => runButton(host)?.disabled === true,
      () => host.textContent ?? '',
    )

    status = 'done'
    store.setState({ busyConversations: [] })
    await waitFor(
      () => runButton(host)?.disabled === false,
      () => host.textContent ?? '',
    )
  })

  /** 原始失败形状：「立即运行」被拒绝的原因一直显示，上一轮执行完毕、列表已重新读取后仍在。 */
  test('被拒绝的原因在运行中的会话集合变化、列表重新读取后清除', async () => {
    const store = await import('../lib/store/index.ts')
    await stub((_path, init) => {
      if (init?.method === 'POST') throw new Error('上一次触发尚未执行完毕')
      return { runtimeOnly: '仅在应用运行时触发', schedules: [schedule({})] }
    })
    store.setWorkspace({ id: 'ws_refused', root: 'C:\\r', name: 'r' })
    const host = await mount()
    await waitFor(
      () => runButton(host) !== undefined,
      () => host.textContent ?? '',
    )
    runButton(host)?.click()
    await waitFor(
      () => host.querySelector('.settings-notices.bad') !== null,
      () => host.textContent ?? '',
    )

    store.setState({ busyConversations: ['cv_other'] })
    await waitFor(
      () => host.querySelector('.settings-notices.bad') === null,
      () => host.textContent ?? '',
    )
  })

  /** 原始失败形状：「立即运行」不更新触发游标，卡片按游标判断为从未执行，执行中、完毕与失败都不显示。 */
  test('「立即运行」之后：执行中显示「运行中」，完毕后显示上次时刻，失败时显示原因', async () => {
    const store = await import('../lib/store/index.ts')
    const created = new Date(2026, 11, 1, 8, 0).getTime()
    const started = new Date(2026, 11, 1, 9, 30).getTime()
    // 创建任务的那一轮在绑定会话中，开始于任务创建之前。
    let run: ScheduleView['lastRun'] = {
      conversationId: 'cv_home',
      runId: 'rn_home',
      status: 'done',
      errorMessage: null,
      startedAt: created - 60_000,
    }
    await stub((_path, init) => {
      if (init?.method === 'POST') {
        run = { ...run!, runId: 'rn_now', status: 'running', startedAt: started }
        return { ok: true, conversationId: 'cv_home' }
      }
      return {
        runtimeOnly: '仅在应用运行时触发',
        schedules: [schedule({ createdAt: created, lastRun: run })],
      }
    })
    store.setWorkspace({ id: 'ws_now', root: 'C:\\now', name: 'now' })
    const host = await mount()
    await waitFor(
      () => runButton(host) !== undefined,
      () => host.textContent ?? '',
    )
    const outcomeText = () => host.querySelector('.schedule-outcome')?.textContent ?? null
    const meta = () => host.querySelector('.schedule-meta')?.textContent ?? ''
    expect(outcomeText()).toBeNull()
    expect(meta()).not.toContain('上次')

    runButton(host)?.click()
    await waitFor(
      () => outcomeText() === '运行中',
      () => host.textContent ?? '',
    )
    expect(host.querySelector('.schedule-outcome.bad')).toBeNull()
    expect(meta()).toContain('上次 2026-12-01 09:30')

    run = { ...run!, status: 'done' }
    store.setState({ busyConversations: ['cv_home'] })
    await waitFor(
      () => outcomeText() === null,
      () => host.textContent ?? '',
    )
    expect(meta()).toContain('上次 2026-12-01 09:30')

    run = { ...run!, status: 'failed', errorMessage: '额度不足' }
    store.setState({ busyConversations: [] })
    await waitFor(
      () => host.querySelector('.schedule-outcome.bad')?.textContent === '上次失败：额度不足',
      () => host.textContent ?? '',
    )
  })
})
