/**
 * 撤回接口，与截至一条用户消息的分支。
 *
 * 覆盖范围：`api/conversations.ts` 的 `POST /api/conversations/<id>/rewind`，以及 `/fork` 带 `messageId` 的形状：
 * 前置条件（会话存在、不是子会话、没有运行中的轮次或子 agent）、广播的事件、分支截断的位置与附件的复制。
 * 账本一侧的删除由 `store/src/repos/history-edit.test.ts` 覆盖，整棵会话树的复制由 `store/src/fork/` 与
 * `conversations/fork.test.ts` 覆盖，此处不重复。
 */

import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationId, MessageId, WorkspaceId } from '@qywork/core'
import {
  appendMessage,
  ContentStore,
  createConversation,
  createRun,
  finishRun,
  listConversations,
  listMessages,
  listRuns,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { forkWithAttachments } from '../conversations/fork.ts'
import { attachmentsDirOf } from './attachments.ts'
import { handleConversationsApi } from './conversations.ts'
import type { ApiRequestDeps } from './types.ts'

const dirs: string[] = []
const homeBefore = process.env.QYWORK_HOME

afterEach(async () => {
  if (homeBefore === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = homeBefore
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'qywork-history-edit-'))
  dirs.push(home)
  process.env.QYWORK_HOME = home
  const store = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
  const cv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    title: '排查',
  })
  const events: { type: string }[] = []
  const busy = new Set<string>()
  /** 有子 agent 正在执行的会话。 */
  const delegating = new Set<string>()
  let collected = 0
  const deps = {
    store,
    workspaceId: ws.id,
    workspaceRoot: '/tmp/ws',
    runs: { isBusy: (id: string) => busy.has(id) },
    bus: { publish: (ev: { type: string }) => void events.push(ev) },
    collectGarbage: () => {
      collected++
      return { removed: 0 }
    },
    forkConversation: (id: ConversationId, title: string) =>
      forkWithAttachments(store, content, id, title, (owner) => delegating.has(owner)),
  } as unknown as ApiRequestDeps
  const post = (path: string, body: unknown = {}) => {
    const url = new URL(`http://x${path}`)
    return handleConversationsApi(
      url,
      new Request(url.href, { method: 'POST', body: JSON.stringify(body) }),
      deps,
    )
  }
  const close = () => {
    store.close()
    content.close()
  }
  return {
    store,
    ws,
    cv,
    events,
    busy,
    delegating,
    deps,
    post,
    close,
    collected: () => collected,
  }
}

async function turn(
  store: Store,
  cv: ConversationId,
  ws: WorkspaceId,
  text: string,
  attachment?: string,
) {
  await Bun.sleep(2)
  const message = appendMessage(store, {
    conversationId: cv,
    role: 'user',
    content: text,
    ...(attachment
      ? {
          attachments: [
            { type: 'file', path: attachment, name: 'a.txt', mime: 'text/plain', size: 6 },
          ],
        }
      : {}),
  })
  const run = createRun(store, {
    conversationId: cv,
    workspaceId: ws,
    provider: 'p',
    model: 'm',
    clientRequestId: crypto.randomUUID(),
    userMessageId: message.id,
    messageIdUpperBound: message.id,
    contextSnapshot: [],
  })
  finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
  return message.id
}

test('撤回：返回被撤回的正文，回收正文空间并广播会话更新', async () => {
  const { store, ws, cv, events, post, close, collected } = await setup()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const second = await turn(store, cv.id, ws.id, '第二问')
    const res = await post(`/api/conversations/${cv.id}/rewind`, { messageId: second })
    expect(res?.status).toBe(200)
    expect(await res?.json()).toEqual({ ok: true, message: { content: '第二问', attachments: [] } })
    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问'])
    expect(collected()).toBe(1)
    expect(events.map((e) => e.type)).toEqual(['conversation.updated'])
  } finally {
    close()
  }
})

/**
 * 原始失败形状：撤回先检查忙碌、再等待读取请求体，其间开始的一轮通过了检查，它正在写入的轮次与步骤随即被删除。
 */
test('读取请求体期间开始了一轮：撤回返回 409，不修改记录', async () => {
  const { store, ws, cv, busy, events, deps, close } = await setup()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const second = await turn(store, cv.id, ws.id, '第二问')
    const body = Promise.withResolvers<void>()
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await body.promise
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ messageId: second })))
        controller.close()
      },
    })
    const url = new URL(`http://x/api/conversations/${cv.id}/rewind`)
    const pending = handleConversationsApi(
      url,
      new Request(url.href, { method: 'POST', body: stream, duplex: 'half' } as RequestInit),
      deps,
    )
    // 请求体尚未到达时开始了一轮。
    busy.add(cv.id)
    body.resolve()
    expect((await pending)?.status).toBe(409)
    expect(listMessages(store, cv.id)).toHaveLength(2)
    expect(events).toEqual([])
  } finally {
    close()
  }
})

test('截至一条消息的分支：标题带「（分叉）」，只保留该消息及之前的轮次，引用的附件复制到新会话名下', async () => {
  const { store, ws, cv, events, post, close, collected } = await setup()
  try {
    await mkdir(attachmentsDirOf(cv.id), { recursive: true })
    const file = join(attachmentsDirOf(cv.id), 'a.txt')
    await writeFile(file, '附件', 'utf8')
    const first = await turn(store, cv.id, ws.id, '第一问', file)
    await turn(store, cv.id, ws.id, '第二问')

    const res = await post(`/api/conversations/${cv.id}/fork`, { messageId: first })
    expect(res?.status).toBe(200)
    const { conversation } = (await res?.json()) as { conversation: { id: string; title: string } }
    const fork = conversation.id as ConversationId
    expect(conversation.title).toBe('排查（分叉）')
    const copied = listMessages(store, fork)
    expect(copied.map((m) => m.content)).toEqual(['第一问'])
    expect(listRuns(store, fork)).toHaveLength(1)
    // 原会话不变。
    expect(listMessages(store, cv.id)).toHaveLength(2)
    expect(listRuns(store, cv.id)).toHaveLength(2)
    // 附件复制到新会话的附件目录，消息中的路径随之改写。
    const path = copied[0]?.attachments[0]?.path ?? ''
    expect(path).not.toBe(file)
    expect(path.startsWith(attachmentsDirOf(fork).replaceAll('\\', '/'))).toBe(true)
    expect(await readFile(path, 'utf8')).toBe('附件')
    // 分叉点之后的记录从副本中删除后回收正文空间。
    expect(collected()).toBe(1)
    expect(events.map((e) => e.type)).toEqual(['conversation.created'])
  } finally {
    close()
  }
})

test('截至最后一条消息的分支保留全部轮次，不执行撤回', async () => {
  const { store, ws, cv, post, close, collected } = await setup()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const second = await turn(store, cv.id, ws.id, '第二问')
    const res = await post(`/api/conversations/${cv.id}/fork`, { messageId: second })
    const { conversation } = (await res?.json()) as { conversation: { id: string } }
    expect(listMessages(store, conversation.id as ConversationId).map((m) => m.content)).toEqual([
      '第一问',
      '第二问',
    ])
    expect(collected()).toBe(0)
  } finally {
    close()
  }
})

test('会话执行期间、子会话、缺少或不存在的消息一律拒绝，不修改记录', async () => {
  const { store, ws, cv, events, busy, delegating, post, close } = await setup()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const child = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
      source: 'temp',
    })
    const before = listConversations(store, ws.id).length

    busy.add(cv.id)
    expect((await post(`/api/conversations/${cv.id}/rewind`, { messageId: first }))?.status).toBe(
      409,
    )
    busy.clear()
    // 有子 agent 正在执行时不创建分支。
    delegating.add(cv.id)
    expect((await post(`/api/conversations/${cv.id}/fork`, { messageId: first }))?.status).toBe(409)
    delegating.clear()

    expect((await post(`/api/conversations/${child.id}/fork`, { messageId: first }))?.status).toBe(
      422,
    )
    expect(
      (await post(`/api/conversations/${child.id}/rewind`, { messageId: first }))?.status,
    ).toBe(422)
    expect((await post(`/api/conversations/${cv.id}/rewind`))?.status).toBe(422)
    // 既没有标题也没有消息的分支请求没有可用的名称。
    expect((await post(`/api/conversations/${cv.id}/fork`))?.status).toBe(422)
    const missing = { messageId: 'ms_missing' as MessageId }
    expect((await post(`/api/conversations/${cv.id}/rewind`, missing))?.status).toBe(404)
    expect((await post(`/api/conversations/${cv.id}/fork`, missing))?.status).toBe(404)
    expect((await post('/api/conversations/cv_missing/fork', missing))?.status).toBe(404)

    expect(listMessages(store, cv.id)).toHaveLength(1)
    expect(listConversations(store, ws.id)).toHaveLength(before)
    expect(events).toEqual([])
  } finally {
    close()
  }
})
