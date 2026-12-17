/** 覆盖 `conversations/open.ts`：新开的会话的归属、模型、权限模式与标题，列表广播，以及第一条消息的投递（含转交的来源说明）。 */

import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { AgentEvent, ConversationId } from '@qywork/core'
import {
  conversationSummaryOf,
  createConversation,
  getConversation,
  listConversations,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import type { EventBus } from '../bus.ts'
import { conversationPortOf } from './open.ts'

let store: Store
let published: AgentEvent[]
let bus: EventBus

beforeEach(() => {
  store = new Store({ path: ':memory:' })
  published = []
  bus = { publish: (ev: AgentEvent) => published.push(ev) } as unknown as EventBus
})
afterEach(() => store.close())

test('新会话与本会话同工作区、同模型与权限模式，显示在会话列表中，广播后投递第一条消息', async () => {
  const workspace = upsertWorkspace(store, '/tmp/qy-open-ws', 'ws')
  const from = createConversation(store, {
    workspaceId: workspace.id,
    provider: 'relay',
    model: 'claude-opus-5-5',
    mode: 'auto',
  })
  const sent: { to: ConversationId; text: string; listed: boolean }[] = []
  const port = conversationPortOf({ store, bus }, from.id, async (to, text) => {
    sent.push({ to, text, listed: published.some((ev) => ev.type === 'conversation.created') })
  })

  const opened = await port.open({ title: '静态审计', message: '审计 src/ 的改动', handoff: false })

  const conversation = getConversation(store, opened.id as ConversationId)!
  expect(conversation).toMatchObject({
    workspaceId: workspace.id,
    title: '静态审计',
    provider: 'relay',
    model: 'claude-opus-5-5',
    mode: 'auto',
    source: null,
    parentConversationId: null,
  })
  expect(listConversations(store, workspace.id).map((c) => c.id)).toContain(conversation.id)
  expect(published).toEqual([
    { type: 'conversation.created', conversation: conversationSummaryOf(store, conversation.id)! },
  ])
  // 先广播再投递：列表中出现该会话之后，它的第一轮事件才有归属。
  expect(sent).toEqual([{ to: conversation.id, text: '审计 src/ 的改动', listed: true }])
})

test('权限模式取本会话的当前值，不取配置中的默认值', async () => {
  const workspace = upsertWorkspace(store, '/tmp/qy-open-ws', 'ws')
  const from = createConversation(store, {
    workspaceId: workspace.id,
    provider: 'relay',
    model: 'm',
    mode: 'full',
  })
  const port = conversationPortOf({ store, bus }, from.id, async () => {})
  const opened = await port.open({ title: '', message: '继续', handoff: false })
  expect(getConversation(store, opened.id as ConversationId)?.mode).toBe('full')
})

test('本会话已不存在时失败，不新建会话', async () => {
  const workspace = upsertWorkspace(store, '/tmp/qy-open-ws', 'ws')
  const port = conversationPortOf({ store, bus }, 'cv_missing' as ConversationId, async () => {})
  await expect(port.open({ title: '审计', message: '审计改动', handoff: false })).rejects.toThrow(
    '本会话已不存在',
  )
  expect(listConversations(store, workspace.id)).toEqual([])
  expect(published).toEqual([])
})

/**
 * 原始失败形状：新会话无法读取本会话，第一条消息中没有来源时，新会话与用户都无从得知该任务从哪条会话转交而来。
 */
test('转交时第一条消息前附一行来源说明，写明本会话的标题，其后是原消息', async () => {
  const workspace = upsertWorkspace(store, '/tmp/qy-open-ws', 'ws')
  const from = createConversation(store, {
    workspaceId: workspace.id,
    provider: 'relay',
    model: 'm',
    title: '整理发布说明',
    mode: 'auto',
  })
  const sent: string[] = []
  const port = conversationPortOf({ store, bus }, from.id, async (_to, text) => {
    sent.push(text)
  })
  const opened = await port.open({
    title: '迁移脚本',
    message: '目标：完成迁移脚本。\n剩余计划：补测试。',
    handoff: true,
  })
  expect(sent).toEqual(['转交自会话「整理发布说明」\n\n目标：完成迁移脚本。\n剩余计划：补测试。'])
  expect(getConversation(store, opened.id as ConversationId)?.title).toBe('迁移脚本')
})

test('本会话没有标题时来源说明写「新对话」，与会话列表的显示一致', async () => {
  const workspace = upsertWorkspace(store, '/tmp/qy-open-ws', 'ws')
  const from = createConversation(store, {
    workspaceId: workspace.id,
    provider: 'relay',
    model: 'm',
  })
  const sent: string[] = []
  const port = conversationPortOf({ store, bus }, from.id, async (_to, text) => {
    sent.push(text)
  })
  await port.open({ title: '迁移脚本', message: '补测试', handoff: true })
  expect(sent).toEqual(['转交自会话「新对话」\n\n补测试'])
})

/**
 * 原始失败形状：标题留空时由第一轮按第一条消息的首行派生，转交的第一条消息首行是来源说明，
 * 新会话的标题因此成为「转交自会话「…」」。
 */
test('标题留空时取 message 的首行，转交时不取来源说明', async () => {
  const workspace = upsertWorkspace(store, '/tmp/qy-open-ws', 'ws')
  const from = createConversation(store, {
    workspaceId: workspace.id,
    provider: 'relay',
    model: 'm',
    title: '整理发布说明',
  })
  const port = conversationPortOf({ store, bus }, from.id, async () => {})
  const handed = await port.open({
    title: '',
    message: '完成迁移脚本\n剩余计划：补测试',
    handoff: true,
  })
  expect(handed.title).toBe('完成迁移脚本')
  expect(getConversation(store, handed.id as ConversationId)?.title).toBe('完成迁移脚本')
  const opened = await port.open({ title: '', message: '审计改动', handoff: false })
  expect(opened.title).toBe('审计改动')
  expect(
    published.map((ev) => ev.type === 'conversation.created' && ev.conversation.title),
  ).toEqual(['完成迁移脚本', '审计改动'])
})
