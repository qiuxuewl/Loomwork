/**
 * 覆盖 `transcript/tools/PermissionPrompt.tsx`、`PlanCard.tsx` 及二者在 `ToolCard.tsx` 中的登记，`QuestionChip.tsx` 的文字，
 * `lib/store/questions.ts` 的权限确认读取，`events/tools.ts` 的 `tool.permission`，`views/history.ts` 由快照重建确认，
 * 以及 `lib/render-items.ts` 中等待确认的条目与计划卡片不并入工具组。
 *
 * DOM 在本文件内注册、用后注销，使用动态 import 的理由同 `settings/LoadState.test.tsx`。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ClientCommand } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterAll(async () => {
  const store = await import('../../../lib/store/index.ts')
  store.setState({ activeConversation: null, busyConversations: [], views: {}, followUps: [] })
  await GlobalRegistrator.unregister()
})

type Item = Record<string, unknown>

const COMMAND = 'echo ok > "/home/u/.qywork/x.txt"'
const REASON = '写入目标位于工作区之外'

function commandItem(id: string, extra: Item = {}): Item {
  return {
    id,
    kind: 'tool',
    text: '',
    toolName: 'run_command',
    args: { command: COMMAND },
    action: { kind: 'run', head: '代码', verb: '运行', object: COMMAND, target: COMMAND },
    status: 'running',
    ...extra,
  }
}

function planItem(extra: Item = {}): Item {
  return {
    id: 'st_plan',
    kind: 'tool',
    text: '',
    toolName: 'submit_plan',
    args: { plan: '## 修改首页\n1. 改标题' },
    action: { kind: 'query', head: '意见征询', verb: '提交', object: '计划', target: null },
    status: 'running',
    ...extra,
  }
}

async function seed(items: Item[]) {
  const store = await import('../../../lib/store/index.ts')
  store.setState({
    activeConversation: 'cv',
    busyConversations: ['cv'],
    views: {},
    followUps: [],
    notice: null,
  })
  store.openView('cv')
  store.setState('views', 'cv', 'transcript', items as never)
  return store
}

async function captureSend() {
  const { client } = await import('../../../lib/store/index.ts')
  const sent: ClientCommand[] = []
  const before = client.send
  client.send = (cmd) => {
    sent.push(cmd)
    return true
  }
  return {
    sent,
    restore: () => {
      ;(client as unknown as { send: typeof before }).send = before
    },
  }
}

/** 经工具卡片表渲染第 `index` 个条目，同时渲染输入区上方的待回答提示。 */
async function mount(items: Item[], index = 0) {
  const store = await seed(items)
  const { render } = await import('solid-js/web')
  const { ToolCard } = await import('./ToolCard.tsx')
  const { QuestionChip } = await import('../../QuestionChip.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const stop = render(
    () => (
      <>
        <QuestionChip />
        <ToolCard item={store.state.views.cv!.transcript[index]!} />
      </>
    ),
    host as unknown as HTMLElement,
  )
  return {
    host,
    store,
    dispose: () => {
      stop()
      host.remove()
    },
  }
}

const permissionEvent = (seq: number, stepId: string, on: boolean) => ({
  seq,
  at: 0,
  conversationId: 'cv' as never,
  event: {
    type: 'tool.permission' as const,
    stepId: stepId as never,
    request: on ? { reason: REASON, command: COMMAND } : null,
  },
})

describe('权限确认', () => {
  test('确认出现在等待的工具卡片下方：显示命令、拒绝理由与两个按钮；允许一次发出序号 0 的回答', async () => {
    const { host, store, dispose } = await mount([commandItem('st_cmd')])
    const sent = await captureSend()
    try {
      expect(host.querySelector('.permission-prompt')).toBeNull()
      store.applyEvent(permissionEvent(10, 'st_cmd', true))
      await until(() => host.querySelector('.permission-prompt') !== null, '确认出现')
      expect(host.querySelector('.permission-command')?.textContent).toBe(COMMAND)
      expect(host.querySelector('.permission-reason')?.textContent).toBe(REASON)
      const buttons = [...host.querySelectorAll('.permission-choice')] as HTMLButtonElement[]
      expect(buttons.map((b) => b.textContent)).toEqual(['允许一次', '拒绝'])
      expect(host.querySelector('.question-jump')?.textContent).toBe('待确认的操作')
      expect(host.querySelector('.permission-prompt')?.id).toBe(store.questionAnchor('st_cmd'))

      buttons[0]!.click()
      expect(sent.sent).toEqual([
        {
          type: 'question.answer',
          conversationId: 'cv' as never,
          stepId: 'st_cmd',
          answers: [{ selected: [0] }],
        },
      ])
      // 已发出后不重复提交。
      expect(buttons.every((b) => b.disabled)).toBe(true)

      // 服务端撤下确认：卡片上与输入区上方都不再显示。
      store.applyEvent(permissionEvent(11, 'st_cmd', false))
      await until(() => host.querySelector('.permission-prompt') === null, '确认撤下')
      expect(host.querySelector('.question-jump')).toBeNull()
    } finally {
      sent.restore()
      dispose()
    }
  })

  test('拒绝发出序号 1 的回答；条目已结束时不显示确认', async () => {
    const { host, store, dispose } = await mount([commandItem('st_cmd')])
    const sent = await captureSend()
    try {
      store.applyEvent(permissionEvent(20, 'st_cmd', true))
      await until(() => host.querySelector('.permission-prompt') !== null, '确认出现')
      ;(host.querySelectorAll('.permission-choice')[1] as HTMLButtonElement).click()
      expect(sent.sent.at(-1)).toMatchObject({ answers: [{ selected: [1] }] })
      store.setState('views', 'cv', 'transcript', 0, 'status' as never, 'failure' as never)
      await until(() => host.querySelector('.permission-prompt') === null, '结束后不显示')
    } finally {
      sent.restore()
      dispose()
    }
  })

  test('等待确认的条目不并入工具组，确认撤下后照常归组', async () => {
    const { buildRenderItems } = await import('../../../lib/render-items.ts')
    const items = [commandItem('st_a', { status: 'success' }), commandItem('st_b')] as never
    expect(buildRenderItems(items).map((r) => r.kind)).toEqual(['group'])
    expect(buildRenderItems(items, new Set(['st_b'])).map((r) => r.kind)).toEqual(['tool', 'tool'])
  })

  test('刷新后由历史页快照重建确认', async () => {
    const store = await seed([])
    const before = store.client.api
    ;(store.client as unknown as { api: (p: string) => Promise<unknown> }).api = async () => ({
      messages: [],
      runs: [],
      steps: [],
      todos: [],
      workflowStarts: [],
      goalChecks: [],
      earlierTurns: [],
      nextCursor: null,
      live: {
        runId: null,
        seq: 5,
        request: null,
        permission: { stepId: 'st_live', reason: REASON, command: COMMAND },
      },
    })
    try {
      // 只保留当前会话与已打开页签的视图：读取当前会话 `cv` 的历史页。
      await store.loadConversationView('cv')
      expect(store.viewOf('cv').permission).toEqual({
        stepId: 'st_live',
        reason: REASON,
        command: COMMAND,
      })
    } finally {
      ;(store.client as unknown as { api: typeof before }).api = before
    }
  })
})

describe('计划卡片', () => {
  test('等待批准时渲染计划正文与三个选项；点击选项发出该序号的回答，提示文字为待批准的计划', async () => {
    const { host, dispose } = await mount([planItem()])
    const sent = await captureSend()
    try {
      expect(host.querySelector('.plan-card h2')?.textContent).toBe('修改首页')
      const buttons = [...host.querySelectorAll('.plan-choice')] as HTMLButtonElement[]
      expect(buttons.map((b) => b.textContent)).toEqual([
        '批准并以自动审批执行',
        '批准并以完全访问执行',
        '继续修改',
      ])
      expect(host.querySelector('.question-jump')?.textContent).toBe('待批准的计划')
      buttons[1]!.click()
      expect(sent.sent).toEqual([
        {
          type: 'question.answer',
          conversationId: 'cv' as never,
          stepId: 'st_plan',
          answers: [{ selected: [1] }],
        },
      ])
    } finally {
      sent.restore()
      dispose()
    }
  })

  test('结束后只读：批准时标出所选的选项，要求修改时显示意见', async () => {
    const approved = await mount([
      planItem({
        status: 'success',
        outcome: { status: 'success', message: '', data: { kind: 'approved', mode: 'full' } },
      }),
    ])
    try {
      expect(approved.host.querySelector('.plan-choice')).toBeNull()
      expect(approved.host.querySelector('.plan-decision')?.textContent).toBe(
        '批准并以完全访问执行',
      )
    } finally {
      approved.dispose()
    }
    const revised = await mount([
      planItem({
        status: 'success',
        outcome: { status: 'success', message: '', data: { kind: 'revise', feedback: '只改标题' } },
      }),
    ])
    try {
      expect(revised.host.querySelector('.plan-decision')?.textContent).toBe('继续修改')
      expect(revised.host.querySelector('.plan-feedback')?.textContent).toBe('只改标题')
    } finally {
      revised.dispose()
    }
  })
})
