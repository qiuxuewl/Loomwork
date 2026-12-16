/**
 * 覆盖 `transcript/tools/NewConversationCard.tsx` 及其在 `ToolCard.tsx` 与 `lib/render-items.ts` 中的登记、
 * `Fold.tsx` 与 `GenericToolCard.tsx` 的标题行末尾操作（`trailing`），以及 `store/actions.ts` 的 `openConversation`：
 * 成功后标题行显示新会话的标题与「打开」按钮，点击切换到新会话（列表中的会话、已归档而不在列表中的会话）；
 * 新会话已删除时按钮之后显示失败原因，当前会话不变；执行中与失败时没有按钮；该工具不并入工具组。
 *
 * DOM 在本文件内注册、用后注销，使用动态 import 的理由同 `settings/LoadState.test.tsx`。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterAll(async () => {
  const store = await import('../../../lib/store/index.ts')
  store.setState({ activeConversation: null, conversations: [], views: {}, followUps: [] })
  await GlobalRegistrator.unregister()
})

type Item = Record<string, unknown>

const conv = (id: string, title: string) => ({
  id,
  workspaceId: 'ws',
  title,
  provider: 'p',
  model: 'm',
  cacheGeneration: 0,
  source: null,
  sourceRef: null,
  createdAt: 1,
  updatedAt: 1,
})

function openItem(conversationId: string, extra: Item = {}): Item {
  return {
    id: 'st_open',
    kind: 'tool',
    text: '',
    toolName: 'new_conversation',
    args: { title: '迁移脚本', message: '补测试', handoff: true },
    action: {
      kind: 'create',
      head: '任务派发',
      verb: '新建',
      object: '迁移脚本',
      target: '迁移脚本',
    },
    status: 'success',
    outcome: {
      status: 'success',
      executed: true,
      message: '该任务已转交到新会话「迁移脚本」',
      data: { conversationId, title: '迁移脚本' },
      subject: '迁移脚本',
    },
    ...extra,
  }
}

/**
 * 当前会话为 `cv_here`，列表中有它与 `cv_new`。记录 `client.api` 的请求路径：`cv_gone` 已删除（404），
 * `cv_archived` 已归档（不在列表中，按 id 可读取），其余路径按空历史回复。
 */
async function seed() {
  const store = await import('../../../lib/store/index.ts')
  const { ApiError } = await import('../../../lib/client.ts')
  store.setWorkspace({ id: 'ws', root: '/tmp/ws', name: 'ws' })
  store.setState({
    conversations: [conv('cv_here', '整理发布说明'), conv('cv_new', '迁移脚本')] as never,
    activeConversation: 'cv_here',
    views: {},
    followUps: [],
  })
  const requested: string[] = []
  const before = store.client.api
  ;(store.client as unknown as { api: (p: string) => Promise<unknown> }).api = async (p) => {
    requested.push(p)
    if (p === '/api/conversations/cv_gone') {
      throw new ApiError(
        404,
        p,
        JSON.stringify({ error: 'conversation not found', message: '会话不存在' }),
      )
    }
    if (p === '/api/conversations/cv_archived') {
      return { conversation: conv('cv_archived', '迁移脚本'), workspace: null }
    }
    if (p.includes('/queue')) return { queue: [] }
    if (p.includes('/commands')) return { commands: [] }
    return {
      messages: [],
      runs: [],
      steps: [],
      todos: [],
      workflowStarts: [],
      goalChecks: [],
      earlierTurns: [],
      nextCursor: null,
    }
  }
  const restore = () => {
    ;(store.client as unknown as { api: typeof before }).api = before
  }
  return { store, requested, restore }
}

async function mountCard(item: Item) {
  const { render } = await import('solid-js/web')
  // 经工具卡片表渲染：`new_conversation` 须在 `TOOL_CARDS` 中登记。
  const { ToolCard } = await import('./ToolCard.tsx')
  // 挂到文档上：Solid 的点击经文档上的委托监听分派。
  const host = document.createElement('div')
  document.body.append(host)
  const stop = render(() => <ToolCard item={item as never} />, host as unknown as HTMLElement)
  const dispose = () => {
    stop()
    host.remove()
  }
  const button = () => host.querySelector('.fold-head button') as HTMLButtonElement | null
  return { host, dispose, button }
}

describe('打开新会话', () => {
  test('成功后标题行显示新会话的标题与「打开」按钮，点击切换到该会话', async () => {
    const { store, requested, restore } = await seed()
    const { host, dispose, button } = await mountCard(openItem('cv_new'))
    try {
      expect(host.querySelector('.fold-target')?.textContent).toContain('迁移脚本')
      expect(button()?.textContent).toBe('打开')
      button()!.click()
      await until(() => store.state.activeConversation === 'cv_new', '切换到新会话')
      // 列表中已有该会话：不另行读取会话本身。
      expect(requested).not.toContain('/api/conversations/cv_new')
      expect(host.querySelector('.fold-open-error')).toBeNull()
    } finally {
      restore()
      dispose()
    }
  })

  test('已归档而不在列表中的会话：经服务端确认存在后切换', async () => {
    const { store, requested, restore } = await seed()
    const { dispose, button } = await mountCard(openItem('cv_archived'))
    try {
      button()!.click()
      await until(() => store.state.activeConversation === 'cv_archived', '切换到已归档的会话')
      expect(requested[0]).toBe('/api/conversations/cv_archived')
    } finally {
      restore()
      dispose()
    }
  })

  /**
   * 原始失败形状：新会话已删除时直接调用 `selectConversation`，界面切换到一条只有加载错误的会话，
   * 用户离开了原会话，卡片上没有任何说明。
   */
  test('新会话已删除时按钮之后显示失败原因，当前会话不变', async () => {
    const { store, restore } = await seed()
    const { host, dispose, button } = await mountCard(openItem('cv_gone'))
    try {
      button()!.click()
      await until(() => host.querySelector('.fold-open-error') !== null, '显示失败原因')
      expect(host.querySelector('.fold-open-error')?.textContent).toBe('会话不存在')
      expect(store.state.activeConversation).toBe('cv_here')
    } finally {
      restore()
      dispose()
    }
  })

  test('执行中与失败时没有「打开」按钮', async () => {
    const running = await mountCard(openItem('cv_new', { status: 'running', outcome: undefined }))
    const failed = await mountCard(
      openItem('cv_new', {
        status: 'failure',
        outcome: { status: 'failure', executed: true, message: '新开会话失败：本会话已不存在' },
      }),
    )
    try {
      expect(running.button()).toBeNull()
      expect(failed.button()).toBeNull()
    } finally {
      running.dispose()
      failed.dispose()
    }
  })
})

test('不并入工具组：与相邻的工具调用各自成行', async () => {
  const { buildRenderItems } = await import('../../../lib/render-items.ts')
  const read = {
    id: 'st_read',
    kind: 'tool',
    text: '',
    toolName: 'read_file',
    args: { path: 'a.ts' },
    status: 'success',
  }
  const items = buildRenderItems([read, openItem('cv_new'), { ...read, id: 'st_read_2' }] as never)
  expect(items.map((r) => [r.kind, r.id])).toEqual([
    ['tool', 'st_read'],
    ['tool', 'st_open'],
    ['tool', 'st_read_2'],
  ])
})
