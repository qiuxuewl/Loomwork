/**
 * 文件检查点的账本一侧。覆盖范围：`repos/file-checkpoints.ts`（含按注入输入分段与写入后的内容哈希）、迁移 97、`repos/history-edit.ts` 的 `rewindFiles` 与撤回时的删除、
 * `resources.ts` 的 `referencedContentHashes`（检查点引用的正文不被回收）、`fork/conversation.ts` 复制检查点。
 * 工作区文件的还原由 `server/src/checkpoints/restore.test.ts` 覆盖。
 */

import { expect, test } from 'bun:test'
import type { ConversationId, MessageId, RunId, StepId, WorkspaceId } from '@qywork/core'
import { ContentStore, contentHashOf } from '../content.ts'
import { Store } from '../db.ts'
import { forkConversation } from '../fork/conversation.ts'
import { referencedContentHashes } from '../resources.ts'
import { createConversation, deleteConversation } from './conversations.ts'
import { earliestCheckpoints, recordFileCheckpoint, recordFileWritten } from './file-checkpoints.ts'
import { rewindConversation, rewindFiles } from './history-edit.ts'
import { appendMessage, listMessages } from './messages.ts'
import { createRun, finishRun, listRuns } from './runs.ts'
import { appendStep } from './steps.ts'
import { upsertWorkspace } from './workspaces.ts'

function fresh() {
  const store = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  const ws = upsertWorkspace(store, '/tmp/ws', 'ws')
  const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
  const close = () => {
    store.close()
    content.close()
  }
  return { store, content, ws, cv, close }
}

async function clockPast(at: number): Promise<void> {
  while (Date.now() <= at) await Bun.sleep(1)
}

/** 一轮：一条用户消息与它发起的轮次，另有一个可作为派发来源的工具步骤。各轮之间时刻不同。 */
async function turn(
  store: Store,
  conversationId: ConversationId,
  workspaceId: WorkspaceId,
  text: string,
  dispatch?: { stepId: StepId; nodeId: string },
): Promise<{ message: MessageId; run: RunId; tool: StepId }> {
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
  const tool = appendStep(store, { runId: run.id, seq: 0, kind: 'tool_action', toolName: 'task' })
  finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
  return { message: message.id, run: run.id, tool: tool.id }
}

const bytes = (text: string) => new TextEncoder().encode(text)
/** 文件工具交给 `written` 的写入后摘要：内容的 SHA-256（十六进制）。 */
const sha256 = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex')
const text = (content: ContentStore, hash: string | null) =>
  hash === null ? null : new TextDecoder().decode(content.readAll(hash) ?? new Uint8Array())

test('同一轮只保留首次修改之前的内容，不存在的文件记为 null', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const t = await turn(store, cv.id, ws.id, '改')
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('原文'))
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('第一次修改之后'))
    recordFileCheckpoint(store, content, t.run, '/w/new.txt', null)
    const got = earliestCheckpoints(store, [t.run])
    expect(got.map((c) => [c.path, text(content, c.contentHash)])).toEqual([
      ['/w/a.txt', '原文'],
      ['/w/new.txt', null],
    ])
  } finally {
    close()
  }
})

/** 原始失败形状：撤回只删除消息与轮次，模型改过的文件停留在撤回之后的状态。 */
test('撤回范围：目标消息及之后各轮修改过的路径取最早的原内容，目标之前的轮次不计入', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    recordFileCheckpoint(store, content, first.run, '/w/a.txt', bytes('a0'))
    const second = await turn(store, cv.id, ws.id, '第二问')
    recordFileCheckpoint(store, content, second.run, '/w/a.txt', bytes('a1'))
    recordFileCheckpoint(store, content, second.run, '/w/b.txt', null)
    const third = await turn(store, cv.id, ws.id, '第三问')
    recordFileCheckpoint(store, content, third.run, '/w/a.txt', bytes('a2'))
    recordFileCheckpoint(store, content, third.run, '/w/b.txt', bytes('b1'))
    recordFileCheckpoint(store, content, third.run, '/w/c.txt', bytes('c0'))

    const plan = rewindFiles(store, cv.id, second.message)
    expect(plan?.map((c) => [c.path, text(content, c.contentHash)])).toEqual([
      ['/w/a.txt', 'a1'],
      ['/w/b.txt', null],
      ['/w/c.txt', 'c0'],
    ])
    expect(rewindFiles(store, cv.id, third.message)?.map((c) => c.path)).toEqual([
      '/w/a.txt',
      '/w/b.txt',
      '/w/c.txt',
    ])
    expect(rewindFiles(store, cv.id, 'ms_missing' as MessageId)).toBeNull()
  } finally {
    close()
  }
})

test('撤回范围包含被删除的步骤派发出的子会话轮次，最早按记录时刻而不是按轮次', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const sub = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
    })
    const child = await turn(store, sub.id, ws.id, '子任务', { stepId: first.tool, nodeId: 'n1' })
    // 子会话轮次创建在父轮之后，却先修改了文件；父轮随后再次修改同一文件。
    recordFileCheckpoint(store, content, child.run, '/w/shared.txt', bytes('原文'))
    await clockPast(Date.now())
    recordFileCheckpoint(store, content, first.run, '/w/shared.txt', bytes('子任务改过之后'))
    recordFileCheckpoint(store, content, child.run, '/w/child-only.txt', null)

    const plan = rewindFiles(store, cv.id, first.message)
    expect(plan?.map((c) => [c.path, text(content, c.contentHash)])).toEqual([
      ['/w/child-only.txt', null],
      ['/w/shared.txt', '原文'],
    ])
  } finally {
    close()
  }
})

test('撤回删除被撤回轮次的检查点，之前轮次的保留；回收只删除不再被引用的正文', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    recordFileCheckpoint(store, content, first.run, '/w/a.txt', bytes('保留'))
    const second = await turn(store, cv.id, ws.id, '第二问')
    recordFileCheckpoint(store, content, second.run, '/w/b.txt', bytes('撤回后回收'))
    const kept = earliestCheckpoints(store, [first.run])[0]!.contentHash!
    const dropped = earliestCheckpoints(store, [second.run])[0]!.contentHash!

    rewindConversation(store, cv.id, second.message)
    expect(listRuns(store, cv.id).map((r) => r.id)).toEqual([first.run])
    expect(earliestCheckpoints(store, [second.run])).toEqual([])
    expect(earliestCheckpoints(store, [first.run]).map((c) => c.path)).toEqual(['/w/a.txt'])

    content.collectGarbage(referencedContentHashes(store))
    expect(content.info(kept)).not.toBeNull()
    expect(content.info(dropped)).toBeNull()
  } finally {
    close()
  }
})

test('删除会话后检查点随之删除，回收删除其正文', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const t = await turn(store, cv.id, ws.id, '改')
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('只属于这条会话'))
    const hash = earliestCheckpoints(store, [t.run])[0]!.contentHash!
    content.collectGarbage(referencedContentHashes(store))
    expect(content.info(hash)).not.toBeNull()

    deleteConversation(store, cv.id)
    const rows = store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM file_checkpoints')
    expect(rows.get()?.n).toBe(0)
    content.collectGarbage(referencedContentHashes(store))
    expect(content.info(hash)).toBeNull()
  } finally {
    close()
  }
})

test('分叉复制检查点：副本撤回得到同样的还原内容，删除原会话后副本的正文仍保留', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const second = await turn(store, cv.id, ws.id, '第二问')
    recordFileCheckpoint(store, content, second.run, '/w/a.txt', bytes('a0'))
    recordFileCheckpoint(store, content, second.run, '/w/new.txt', null)

    const fork = forkConversation(store, cv.id, '分支')
    const forkSecond = listMessages(store, fork.id)[1]!.id
    const plan = rewindFiles(store, fork.id, forkSecond)
    expect(plan?.map((c) => [c.path, text(content, c.contentHash)])).toEqual([
      ['/w/a.txt', 'a0'],
      ['/w/new.txt', null],
    ])

    deleteConversation(store, cv.id)
    content.collectGarbage(referencedContentHashes(store))
    expect(
      rewindFiles(store, fork.id, forkSecond)?.map((c) => text(content, c.contentHash)),
    ).toEqual(['a0', null])
  } finally {
    close()
  }
})

/**
 * 原始失败形状（按轮记录时）：一轮中注入输入之前与之后各修改一次同一文件，撤回到注入点只能取得该轮开始时的内容，
 * 注入之前的修改被一并撤销。按段记录后取得的是注入那一刻的内容。
 */
test('按段记录：撤回到注入的输入时取该点之后各段最早的记录，撤回到消息时仍取整轮最早的记录', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const t = await turn(store, cv.id, ws.id, '做页面')
    const inject = (seq: number, payload: Record<string, unknown> = { kind: 'user' }) =>
      appendStep(store, {
        runId: t.run,
        seq,
        kind: 'user',
        content: '改',
        payload: payload as never,
      })
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('a0'))
    // 回执与执行事实不开新段。
    inject(1, { kind: 'user', origin: { kind: 'subagent', id: 'cv_x' } })
    inject(2, { kind: 'user', notice: true })
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('仍属第 0 段'))
    const first = inject(3)
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('a1'))
    recordFileCheckpoint(store, content, t.run, '/w/new.txt', null)
    const second = inject(6)
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('a2'))
    recordFileCheckpoint(store, content, t.run, '/w/b.txt', bytes('b0'))
    const next = await turn(store, cv.id, ws.id, '下一问')
    recordFileCheckpoint(store, content, next.run, '/w/c.txt', bytes('c0'))

    const plan = (id: string) =>
      rewindFiles(store, cv.id, id as StepId)?.map((c) => [c.path, text(content, c.contentHash)])
    expect(plan(first.id)).toEqual([
      ['/w/a.txt', 'a1'],
      ['/w/b.txt', 'b0'],
      ['/w/c.txt', 'c0'],
      ['/w/new.txt', null],
    ])
    expect(plan(second.id)).toEqual([
      ['/w/a.txt', 'a2'],
      ['/w/b.txt', 'b0'],
      ['/w/c.txt', 'c0'],
    ])
    expect(plan(t.message)).toEqual([
      ['/w/a.txt', 'a0'],
      ['/w/b.txt', 'b0'],
      ['/w/c.txt', 'c0'],
      ['/w/new.txt', null],
    ])

    // 撤回到第一条注入输入：该轮注入之前的记录保留，之后各段与之后的轮次一并删除。
    rewindConversation(store, cv.id, first.id as StepId)
    expect(
      earliestCheckpoints(store, [t.run]).map((c) => [c.path, text(content, c.contentHash)]),
    ).toEqual([['/w/a.txt', 'a0']])
  } finally {
    close()
  }
})

/**
 * 原始失败形状：检查点只记录写入之前的内容，还原时无法判断文件在模型写入之后是否又被修改，用户之后的修改被直接覆盖。
 */
test('写入之后记录写入后的内容哈希：同一段以最后一次写入为准，撤回范围内取写入时刻最晚的一条；没有成功写入时为 null', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const sub = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
    })
    const child = await turn(store, sub.id, ws.id, '子任务', { stepId: first.tool, nodeId: 'n1' })
    // 父轮先记录、子轮后记录，写入顺序相反：最后一次写入属于先记录的父轮。
    recordFileCheckpoint(store, content, first.run, '/w/a.txt', bytes('a0'))
    await clockPast(Date.now())
    recordFileCheckpoint(store, content, child.run, '/w/a.txt', bytes('a0'))
    recordFileWritten(store, child.run, '/w/a.txt', sha256('子轮写入'))
    await clockPast(Date.now())
    recordFileWritten(store, first.run, '/w/a.txt', sha256('父轮第一次写入'))
    await clockPast(Date.now())
    recordFileWritten(store, first.run, '/w/a.txt', sha256('父轮最后写入'))
    // 记录了原内容而写入失败：没有写入后的哈希。
    recordFileCheckpoint(store, content, first.run, '/w/failed.txt', bytes('f0'))
    // 没有检查点的路径不记录。
    recordFileWritten(store, first.run, '/w/unknown.txt', sha256('x'))

    const plan = rewindFiles(store, cv.id, first.message)
    expect(plan?.map((c) => [c.path, text(content, c.contentHash), c.afterHash])).toEqual([
      ['/w/a.txt', 'a0', contentHashOf(bytes('父轮最后写入'))],
      ['/w/failed.txt', 'f0', null],
    ])
    const rows = store.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM file_checkpoints')
    expect(rows.get()?.n).toBe(3)
  } finally {
    close()
  }
})

test('写入后的哈希按段记录：注入输入之后的写入只更新该段的记录', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const t = await turn(store, cv.id, ws.id, '做页面')
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('a0'))
    recordFileWritten(store, t.run, '/w/a.txt', sha256('a1'))
    const injected = appendStep(store, {
      runId: t.run,
      seq: 1,
      kind: 'user',
      content: '改',
      payload: { kind: 'user' } as never,
    })
    recordFileCheckpoint(store, content, t.run, '/w/a.txt', bytes('a1'))
    recordFileWritten(store, t.run, '/w/a.txt', sha256('a2'))

    const after = (id: string) =>
      rewindFiles(store, cv.id, id as StepId)?.map((c) => [
        text(content, c.contentHash),
        c.afterHash,
      ])
    expect(after(injected.id)).toEqual([['a1', contentHashOf(bytes('a2'))]])
    expect(after(t.message)).toEqual([['a0', contentHashOf(bytes('a2'))]])
    const segments = store.db
      .query<{ segment: number; after_hash: string | null }, []>(
        'SELECT segment, after_hash FROM file_checkpoints ORDER BY segment',
      )
      .all()
    expect(segments).toEqual([
      { segment: 0, after_hash: contentHashOf(bytes('a1')) },
      { segment: 1, after_hash: contentHashOf(bytes('a2')) },
    ])
  } finally {
    close()
  }
})

test('分叉复制写入后的内容哈希', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const second = await turn(store, cv.id, ws.id, '第二问')
    recordFileCheckpoint(store, content, second.run, '/w/a.txt', bytes('a0'))
    recordFileWritten(store, second.run, '/w/a.txt', sha256('a1'))
    const fork = forkConversation(store, cv.id, '分支')
    const forkSecond = listMessages(store, fork.id)[1]!.id
    expect(rewindFiles(store, fork.id, forkSecond)?.map((c) => c.afterHash)).toEqual([
      contentHashOf(bytes('a1')),
    ])
  } finally {
    close()
  }
})

/**
 * 原始失败形状：用户在两轮模型写入之间修改了文件，撤回到第一轮之前时只比较当前内容与最后一次写入，两者一致，
 * 用户在两轮之间写入的内容被原内容覆盖，响应报告全部还原成功。
 */
test('相邻两段之间的外部修改：后一段的原内容不是前一段写入后的内容时为 modified；前一段没有写入后记录时为 unknown', async () => {
  const { store, content, ws, cv, close } = fresh()
  try {
    const outside = async (befores: (string | null)[], afters: (string | null)[]) => {
      const t = await turn(store, cv.id, ws.id, '改')
      const path = `/w/${crypto.randomUUID()}.txt`
      for (const [i, before] of befores.entries()) {
        if (i > 0) {
          appendStep(store, {
            runId: t.run,
            seq: 10 + i,
            kind: 'user',
            content: '继续',
            payload: { kind: 'user' } as never,
          })
        }
        await clockPast(Date.now())
        recordFileCheckpoint(store, content, t.run, path, before === null ? null : bytes(before))
        const after = afters[i]
        if (after !== null && after !== undefined)
          recordFileWritten(store, t.run, path, sha256(after))
      }
      return earliestCheckpoints(store, [t.run]).find((c) => c.path === path)!.outsideWrites
    }
    // 首尾相接：每一段的原内容都是前一段写入后的内容。
    expect(await outside(['a0', 'a1', 'a2'], ['a1', 'a2', 'a3'])).toBe('none')
    // 第二段开始时文件已被改为 u：两段之间有外部修改。
    expect(await outside(['a0', 'u', 'u2'], ['a1', 'u2', 'a3'])).toBe('modified')
    // 第一段写入失败：文件仍是原内容，第二段的原内容与之相同。
    expect(await outside(['a0', 'a0'], [null, 'a1'])).toBe('none')
    // 第一段没有写入后记录（迁移 97 之前的记录）而第二段的原内容已不同：无法判定是谁修改的。
    expect(await outside(['a0', 'a1'], [null, 'a2'])).toBe('unknown')
    // 模型新建、之后被删除、再由模型新建：两段之间文件被删除，属于外部修改。
    expect(await outside([null, null], ['n1', 'n2'])).toBe('modified')
  } finally {
    close()
  }
})
