/**
 * 会话历史的整体修改。覆盖范围：`repos/history-edit.ts` 的 `rewindConversation`：撤回到消息（整轮），与撤回到运行中注入的用户输入（截断该轮），
 * 返回被删除的子会话；`rewindRuns`：撤回将删除的轮次与被截断的步骤。
 */

import { expect, test } from 'bun:test'
import type { ConversationId, MessageId, RunId, StepId, WorkspaceId } from '@qywork/core'
import { Store } from '../db.ts'
import { registerResource } from '../resources.ts'
import { createConversation, getConversation, listChildConversations } from './conversations.ts'
import { fileReadHash, recordFileRead } from './file-reads.ts'
import { rewindConversation, rewindRuns } from './history-edit.ts'
import { appendMessage, listMessages } from './messages.ts'
import { listProviderRequests, openProviderRequest } from './provider-requests.ts'
import { appendRunMedia, createRun, finishRun, getRun, listRuns, updateRunUsage } from './runs.ts'
import { appendStep, listSteps } from './steps.ts'
import { upsertWorkspace } from './workspaces.ts'

function fresh() {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
  const cv = createConversation(store, {
    workspaceId: ws.id,
    provider: 'p',
    model: 'm',
    title: '原会话',
  })
  return { store, ws, cv }
}

/** 等待 `Date.now()` 越过 `at`：存储层以 `Date.now()` 取时刻，同一毫秒内的两次写入无法区分先后。 */
async function clockPast(at: number): Promise<void> {
  while (Date.now() <= at) await Bun.sleep(1)
}

interface Turn {
  message: MessageId
  run: RunId
  reply: StepId
  tool: StepId
}

/** 一轮完整的对话：一条用户消息、它发起的轮次、一段回复与一次工具调用。各轮之间时刻不同。 */
async function turn(
  store: Store,
  conversationId: ConversationId,
  workspaceId: WorkspaceId,
  text: string,
  dispatch?: { stepId: StepId; nodeId: string },
): Promise<Turn> {
  await clockPast(Date.now())
  const message = appendMessage(store, { conversationId, role: 'user', content: text })
  const run = createRun(store, {
    conversationId,
    workspaceId,
    provider: 'p',
    model: 'm',
    clientRequestId: crypto.randomUUID(),
    userMessageId: message.id,
    messageIdUpperBound: message.id,
    contextSnapshot: [],
    ...(dispatch ? { dispatch } : {}),
  })
  const reply = appendStep(store, { runId: run.id, seq: 0, kind: 'text', content: `回复：${text}` })
  const tool = appendStep(store, {
    runId: run.id,
    seq: 1,
    kind: 'tool_action',
    toolName: 'read_file',
    payload: { kind: 'tool_call', args: { path: `${text}.md` } } as never,
  })
  finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
  return { message: message.id, run: run.id, reply: reply.id, tool: tool.id }
}

const count = (store: Store, sql: string, ...params: string[]): number =>
  store.db.query<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM ${sql}`).get(...params)?.n ?? 0

/** 原始失败形状：一轮出错或走偏之后只能新开会话，已有的历史无法截断。 */
test('撤回：删除该消息与其后的消息、轮次和步骤，返回被撤回的正文与附件；此前的内容不变', async () => {
  const { store, ws, cv } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    recordFileRead(store, cv.id, 'a.md', 'hash-a')
    const second = await turn(store, cv.id, ws.id, '第二问')
    recordFileRead(store, cv.id, 'b.md', 'hash-b')
    await turn(store, cv.id, ws.id, '第三问')

    const taken = rewindConversation(store, cv.id, second.message)
    expect(taken).toEqual({
      input: { content: '第二问', attachments: [] },
      removedConversations: [],
    })

    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问'])
    expect(listRuns(store, cv.id).map((r) => r.id)).toEqual([first.run])
    expect(listSteps(store, first.run).map((s) => s.id)).toEqual([first.reply, first.tool])
    expect(count(store, 'steps WHERE run_id = ?', second.run)).toBe(0)
    // 撤回点之后读取的文件需要重新读取，之前的读取记录保留。
    expect(fileReadHash(store, cv.id, 'a.md')).toBe('hash-a')
    expect(fileReadHash(store, cv.id, 'b.md')).toBeNull()
    // 撤回后可以继续发送，新消息排在保留的消息之后。
    await turn(store, cv.id, ws.id, '改问')
    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问', '改问'])
  } finally {
    store.close()
  }
})

test('撤回：消息不属于该会话时返回 null，不修改任何记录', async () => {
  const { store, ws, cv } = fresh()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const other = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    const foreign = await turn(store, other.id, ws.id, '另一条会话')
    expect(rewindConversation(store, cv.id, foreign.message)).toBeNull()
    expect(rewindConversation(store, cv.id, 'ms_missing' as MessageId)).toBeNull()
    expect(listMessages(store, cv.id)).toHaveLength(1)
    expect(listMessages(store, other.id)).toHaveLength(1)
  } finally {
    store.close()
  }
})

test('撤回：被删除的步骤派发出的子会话一并删除，撤回点之前派发的子会话保留', async () => {
  const { store, ws, cv } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const kept = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
      title: '先派发的',
    })
    await turn(store, kept.id, ws.id, '子任务一', { stepId: first.tool, nodeId: 'n1' })
    const second = await turn(store, cv.id, ws.id, '第二问')
    const dropped = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
      title: '后派发的',
    })
    const droppedRun = await turn(store, dropped.id, ws.id, '子任务二', {
      stepId: second.tool,
      nodeId: 'n1',
    })
    // 先派发的子会话在撤回点之后又被续接了一轮：只删除这一轮，子会话保留。
    const resumed = await turn(store, kept.id, ws.id, '续接', { stepId: second.tool, nodeId: 'n2' })

    const grandchild = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: dropped.id,
      title: '后派发的子会话再派发的',
    })
    const removedRuns = rewindRuns(store, cv.id, second.message)

    // 撤回返回被删除的子会话，含随之级联删除的后代：调用方据此清理它们的临时目录与附件目录。
    expect(rewindConversation(store, cv.id, second.message)?.removedConversations.sort()).toEqual(
      [dropped.id, grandchild.id].sort(),
    )
    expect(removedRuns?.cutSteps).toEqual([])
    expect(removedRuns?.runs.sort()).toEqual([second.run, droppedRun.run, resumed.run].sort())
    expect(listChildConversations(store, cv.id).map((c) => c.title)).toEqual(['先派发的'])
    expect(getConversation(store, dropped.id)).toBeNull()
    expect(listMessages(store, kept.id).map((m) => m.content)).toEqual(['子任务一'])
    expect(listRuns(store, kept.id)).toHaveLength(1)
  } finally {
    store.close()
  }
})

test('撤回：压缩投影引用了被删除的记录时清空，只引用保留的记录时不变', async () => {
  const { store, ws, cv } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const second = await turn(store, cv.id, ws.id, '第二问')
    const third = await turn(store, cv.id, ws.id, '第三问')
    const manifest = (through: string) =>
      store.db
        .query('UPDATE conversations SET compaction_manifest = ? WHERE id = ?')
        .run(
          JSON.stringify({ revision: 1, summaries: [{ through: { messageId: through } }] }),
          cv.id,
        )

    manifest(first.message)
    rewindConversation(store, cv.id, third.message)
    expect(getConversation(store, cv.id)?.compactionManifest).not.toBeNull()

    manifest(second.message)
    rewindConversation(store, cv.id, second.message)
    expect(getConversation(store, cv.id)?.compactionManifest).toBeNull()
  } finally {
    store.close()
  }
})

/**
 * 一轮中途注入一条用户输入：注入之前有回复与一次派发，之后有回复、一次派发、请求、资源、评估与读取记录，
 * 用量与生成花费各有注入前后的一笔；该轮以出错结束，之后另有一轮。
 */
async function injectedTurn(
  store: Store,
  conversationId: ConversationId,
  workspaceId: WorkspaceId,
) {
  const first = await turn(store, conversationId, workspaceId, '第一问')
  await clockPast(Date.now())
  const message = appendMessage(store, { conversationId, role: 'user', content: '做一个页面' })
  const run = createRun(store, {
    conversationId,
    workspaceId,
    provider: 'p',
    model: 'm',
    clientRequestId: crypto.randomUUID(),
    userMessageId: message.id,
    messageIdUpperBound: message.id,
    contextSnapshot: [],
  })
  const request = (turnIndex: number) =>
    openProviderRequest(store, {
      runId: run.id,
      turnIndex,
      retryIndex: 0,
      model: 'm',
      measuredInputTokens: 1,
      sentCategories: {} as never,
      omittedCategories: {} as never,
      payloadHash: `h${turnIndex}`,
    }).id
  const usageTurn = (turnIndex: number, at: number) => ({
    turnIndex,
    input: 100,
    output: 10,
    cached: turnIndex === 0 ? null : 40,
    cacheWrite: null,
    reasoning: 1,
    source: 'provider' as const,
    usageStatus: 'ok' as const,
    costUsd: 0.25,
    at,
  })
  const spend = (at: number) => ({
    kind: 'image' as never,
    provider: 'p',
    model: 'img',
    output: 'image' as never,
    quantity: 1,
    cost: 0.5,
    currency: 'USD' as const,
    at,
  })
  const before = request(0)
  appendStep(store, { runId: run.id, seq: 0, kind: 'text', content: '先搭框架' })
  const dispatchBefore = appendStep(store, {
    runId: run.id,
    seq: 1,
    kind: 'tool_action',
    toolName: 'task',
  })
  const beforeAt = Date.now()
  appendRunMedia(store, run.id, spend(beforeAt))
  recordFileRead(store, conversationId, 'before.md', 'h-before')
  await clockPast(Date.now())
  const injected = appendStep(store, {
    runId: run.id,
    seq: 2,
    kind: 'user',
    content: '改成蓝色',
    payload: {
      kind: 'user',
      attachments: [{ type: 'file', path: 'a.png', name: 'a.png', mime: 'image/png', size: 1 }],
    },
  })
  await clockPast(injected.createdAt)
  const after = request(1)
  appendStep(store, { runId: run.id, seq: 3, kind: 'text', content: '已改成蓝色' })
  const dispatchAfter = appendStep(store, {
    runId: run.id,
    seq: 4,
    kind: 'tool_action',
    toolName: 'task',
  })
  registerResource(store, {
    runId: run.id,
    toolName: 'run_command',
    sourceType: 'stdout',
    status: 'complete',
  })
  store.db
    .query(
      `INSERT INTO goal_checks (id, goal_id, conversation_id, run_id, verdict, reason, provider, model, created_at)
       VALUES ('gc_after', 'gl', ?, ?, 'not_met', '', 'p', 'm', ?)`,
    )
    .run(conversationId, run.id, Date.now())
  const afterAt = Date.now()
  appendRunMedia(store, run.id, spend(afterAt))
  recordFileRead(store, conversationId, 'after.md', 'h-after')
  updateRunUsage(store, run.id, {
    inputTokens: 200,
    outputTokens: 20,
    cachedTokens: 40,
    cacheWriteTokens: null,
    reasoningTokens: 2,
    cost: 0.5,
    currency: 'USD',
    turns: [usageTurn(0, beforeAt), usageTurn(1, afterAt)],
  })
  finishRun(store, run.id, {
    status: 'failed',
    stopReason: 'provider_error',
    errorMessage: '服务出错',
  })
  const child = (title: string) =>
    createConversation(store, {
      workspaceId,
      provider: 'p',
      model: 'm',
      parentConversationId: conversationId,
      title,
    })
  const kept = await turn(store, child('注入前派发').id, workspaceId, '子任务一', {
    stepId: dispatchBefore.id,
    nodeId: 'n1',
  })
  const droppedChild = child('注入后派发')
  await turn(store, droppedChild.id, workspaceId, '子任务二', {
    stepId: dispatchAfter.id,
    nodeId: 'n1',
  })
  const later = await turn(store, conversationId, workspaceId, '第三问')
  return {
    first,
    message: message.id,
    run: run.id,
    injected,
    before,
    after,
    kept,
    droppedChild,
    later,
    beforeAt,
  }
}

/**
 * 原始失败形状：运行中注入的输入在会话流中显示为用户气泡，但撤回只接受消息 id，该行无法撤回并编辑。
 */
test('撤回到运行中注入的输入：该轮截断于该输入，其后的记录与之后的轮次删除，轮次行按保留部分重写', async () => {
  const { store, ws, cv } = fresh()
  try {
    const t = await injectedTurn(store, cv.id, ws.id)

    // 截断的一轮不整轮删除：它在注入点及之后的步骤列入 `cutSteps`，之后的轮次与注入后派发的子会话轮次整轮删除。
    const scope = rewindRuns(store, cv.id, t.injected.id)
    expect(scope?.cutSteps).toEqual(
      listSteps(store, t.run)
        .filter((s) => s.seq >= t.injected.seq)
        .map((s) => s.id),
    )
    expect(scope?.runs).toContain(t.later.run)
    expect(scope?.runs).not.toContain(t.run)
    expect(scope?.runs).not.toContain(t.kept.run)
    expect(scope?.runs).toEqual(
      expect.arrayContaining(listRuns(store, t.droppedChild.id).map((r) => r.id)),
    )

    expect(rewindConversation(store, cv.id, t.injected.id)).toEqual({
      input: {
        content: '改成蓝色',
        attachments: [{ type: 'file', path: 'a.png', name: 'a.png', mime: 'image/png', size: 1 }],
      },
      removedConversations: [t.droppedChild.id],
    })

    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问', '做一个页面'])
    expect(listRuns(store, cv.id).map((r) => r.id)).toEqual([t.first.run, t.run])
    expect(listSteps(store, t.run).map((s) => s.seq)).toEqual([0, 1])
    expect(listProviderRequests(store, t.run).map((r) => r.id)).toEqual([t.before])
    expect(count(store, 'intermediate_resources WHERE run_id = ?', t.run)).toBe(0)
    expect(count(store, 'goal_checks WHERE run_id = ?', t.run)).toBe(0)
    // 注入之前派发的子会话轮次保留，之后派发的子会话整条删除。
    expect(count(store, 'runs WHERE id = ?', t.kept.run)).toBe(1)
    expect(getConversation(store, t.droppedChild.id)).toBeNull()
    expect(fileReadHash(store, cv.id, 'before.md')).toBe('h-before')
    expect(fileReadHash(store, cv.id, 'after.md')).toBeNull()

    const run = getRun(store, t.run)!
    expect(run).toMatchObject({
      status: 'interrupted',
      stopReason: 'user_interrupt',
      errorMessage: null,
      errorCode: null,
      stepCount: 2,
      finishedAt: t.injected.createdAt,
    })
    expect(run.usage).toMatchObject({
      inputTokens: 100,
      outputTokens: 10,
      cachedTokens: null,
      reasoningTokens: 1,
      cost: 0.25,
      turns: [{ turnIndex: 0, at: t.beforeAt }],
      media: [{ at: t.beforeAt }],
    })
  } finally {
    store.close()
  }
})

test('撤回点只接受本会话的消息与注入的用户输入：工具步骤、回执、执行事实与其他会话的步骤返回 null，不修改记录', async () => {
  const { store, ws, cv } = fresh()
  try {
    const t = await injectedTurn(store, cv.id, ws.id)
    const land = (seq: number, payload: Record<string, unknown>) =>
      appendStep(store, {
        runId: t.run,
        seq,
        kind: 'user',
        content: '回执',
        payload: payload as never,
      }).id
    const receipt = land(10, { kind: 'user', origin: { kind: 'subagent', id: 'cv_x' } })
    const notice = land(11, { kind: 'user', notice: true })
    const other = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    for (const id of [t.first.tool, t.first.reply, receipt, notice]) {
      expect(rewindConversation(store, cv.id, id as StepId)).toBeNull()
    }
    expect(rewindConversation(store, other.id, t.injected.id)).toBeNull()
    expect(listSteps(store, t.run)).toHaveLength(7)
    expect(listRuns(store, cv.id)).toHaveLength(3)
  } finally {
    store.close()
  }
})
