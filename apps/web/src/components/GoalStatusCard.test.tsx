/**
 * 覆盖 `GoalStatusCard.tsx` 的「已运行」：服务端给出的开始时刻先换算为本机时刻，再与本机时钟相减。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

/** 原始失败形状：经远程访问打开时，本机时钟比电脑快一小时，运行了一分钟的目标显示为已运行一小时一分。 */
test('已运行时长按服务端时刻换算为本机时刻后计算，两台设备的时钟差不计入', async () => {
  const store = await import('../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { GoalStatusCard } = await import('./GoalStatusCard.tsx')
  const client = store.client as unknown as { clockOffset: number }
  const offsetBefore = client.clockOffset
  const apiBefore = store.client.api
  // 本机时钟比电脑快一小时：本机时刻 = 服务端时刻 + 3600 秒。
  client.clockOffset = 3_600_000
  const startedOnServer = Date.now() - 3_600_000 - 60_000
  store.client.api = async <T,>() =>
    ({ goal: null, checks: [], runningSince: startedOnServer }) as T
  store.setState('activeConversation', 'cv_goal_clock')
  const goal = {
    id: 'gl_clock',
    conversationId: 'cv_goal_clock',
    objective: '把测试全部修好',
    status: 'active',
    revision: 1,
    blockedCode: null,
    blockedReason: null,
    createdAt: 0,
    updatedAt: 0,
  } as never
  const anchor = document.createElement('button')
  document.body.append(anchor)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => <GoalStatusCard goal={goal} anchor={anchor} onClose={() => {}} />,
    host as unknown as HTMLElement,
  )
  try {
    const elapsed = () => {
      const rows = [...document.querySelectorAll('.goal-status-rows dt')]
      return rows.find((dt) => dt.textContent === '已运行')?.nextElementSibling?.textContent ?? ''
    }
    await until(() => elapsed() !== '未运行' && elapsed() !== '', '读取到运行开始时刻')
    expect(elapsed()).toMatch(/^1分0[0-2]秒$/)
  } finally {
    dispose()
    host.remove()
    anchor.remove()
    client.clockOffset = offsetBefore
    store.client.api = apiBefore
    store.setState('activeConversation', null)
  }
})
