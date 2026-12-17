/**
 * 撤回接口，与截至一条用户消息的分支。
 *
 * 覆盖范围：`api/conversations.ts` 的 `POST /api/conversations/<id>/rewind`，以及 `/fork` 带 `messageId` 的形状：
 * 前置条件（会话存在、不是子会话、没有运行中的轮次或子 agent）、广播的事件、分支截断的位置与附件的复制；
 * `GET .../rewind` 的可还原文件数与 `restoreFiles` 的还原（检查点经真实的文件工具记录）：之后被修改的文件跳过，
 * 有文件无法写入时整次撤回返回 409；撤回停止被删除的轮次启动的后台命令（`command-tasks/table.ts` 的 `stopFrom`），
 * 删除被撤回删除的子会话的临时目录与附件目录。
 * 账本一侧的删除由 `store/src/repos/history-edit.test.ts` 覆盖，整棵会话树的复制由 `store/src/fork/` 与
 * `conversations/fork.test.ts` 覆盖，此处不重复。
 */

import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBatchBudget, Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import type { ConversationId, MessageId, RunId, WorkspaceId } from '@qywork/core'
import {
  appendMessage,
  appendStep,
  ContentStore,
  createConversation,
  createRun,
  finishRun,
  getConversation,
  listConversations,
  listMessages,
  listRuns,
  recordFileCheckpoint,
  recordFileWritten,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import {
  commandShell,
  conversationTempDir,
  FileCheckpointPort,
  registerBuiltinTools,
} from '@qywork/tools'
import { CommandTaskTable } from '../command-tasks/table.ts'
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

async function setup(root = '/tmp/ws') {
  const home = await mkdtemp(join(tmpdir(), 'qywork-history-edit-'))
  dirs.push(home)
  process.env.QYWORK_HOME = home
  const store = new Store({ path: ':memory:' })
  const content = new ContentStore(':memory:')
  const ws = upsertWorkspace(store, root, 'ws')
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
    workspaceRoot: root,
    runs: { isBusy: (id: string) => busy.has(id), currentRunId: () => null },
    bus: { publish: (ev: { type: string }) => void events.push(ev), currentSeq: 0 },
    collectGarbage: () => {
      collected++
      return { removed: 0 }
    },
    forkConversation: (id: ConversationId, title: string) =>
      forkWithAttachments(store, content, id, title, (owner) => delegating.has(owner)),
    readContent: (hash: string) => content.readAll(hash),
    pendingPermission: () => null,
    commands: new CommandTaskTable(() => {}, store),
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
    content,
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

/** 本轮的工具上下文：文件检查点按本轮记录，装配与 runtime 的 `makeToolContext` 相同。 */
function toolContext(store: Store, content: ContentStore, root: string, runId: RunId): ToolContext {
  return {
    workspaceRoot: root,
    conversationId: 'cv_tools',
    runId,
    model: 'm',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
    sink: null,
    port: new Ports([
      provide(FileCheckpointPort, {
        capture: (path, before) => recordFileCheckpoint(store, content, runId, path, before),
        written: (path, after) => recordFileWritten(store, runId, path, after),
      }),
    ]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  } as unknown as ToolContext
}

/**
 * 原始失败形状：撤回只删除消息与轮次，模型在这些轮次中新建与修改的文件停留在撤回之后的状态，用户须逐个手动恢复。
 */
test('撤回并还原：文件工具新建与修改的文件回到撤回前，多轮修改取最早的原内容，命令修改的文件不还原', async () => {
  if (!commandShell()) throw new Error('本机未找到 bash、pwsh 或 powershell，无法执行本测试')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-files-')))
  dirs.push(root)
  const { store, content, ws, cv, deps, post, close, collected } = await setup(root)
  const registry = new ToolRegistry()
  registerBuiltinTools(registry)
  const lastRun = () => listRuns(store, cv.id).at(-1)!.id
  const get = async (messageId: string) => {
    const url = new URL(`http://x/api/conversations/${cv.id}/rewind?messageId=${messageId}`)
    const res = await handleConversationsApi(url, new Request(url.href), deps)
    return (await res?.json()) as { files: number }
  }
  try {
    await writeFile(join(root, 'a.txt'), 'a0')
    await writeFile(join(root, 'by-command.txt'), 'c0')
    await turn(store, cv.id, ws.id, '第一问')

    const second = await turn(store, cv.id, ws.id, '第二问')
    const c2 = toolContext(store, content, root, lastRun())
    await registry.execute('read_file', { path: 'a.txt' }, c2)
    const edit = { path: 'a.txt', edits: [{ old_string: 'a0', new_string: 'a1' }] }
    expect((await registry.execute('edit_file', edit, c2)).status).toBe('success')
    expect(
      (await registry.execute('write_file', { path: 'new.txt', content: 'n' }, c2)).status,
    ).toBe('success')
    const command = {
      command: 'bun touch.ts',
      files: [
        { path: 'touch.ts', content: "require('node:fs').writeFileSync('by-command.txt', 'c1')\n" },
      ],
    }
    expect((await registry.execute('run_command', command, c2)).status).toBe('success')

    await turn(store, cv.id, ws.id, '第三问')
    const c3 = toolContext(store, content, root, lastRun())
    await registry.execute('read_file', { path: 'a.txt' }, c3)
    const overwrite = { path: 'a.txt', mode: 'overwrite', content: 'a2' }
    expect((await registry.execute('write_file', overwrite, c3)).status).toBe('success')

    // a.txt、new.txt 与 run_command 的 files 写入的 touch.ts；命令写入的 by-command.txt 不计入。
    expect(await get(second)).toEqual({ files: 3 })
    const res = await post(`/api/conversations/${cv.id}/rewind`, {
      messageId: second,
      restoreFiles: true,
    })
    expect(res?.status).toBe(200)
    expect(((await res?.json()) as { files: unknown }).files).toEqual({ restored: 3, failed: [] })
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('a0')
    expect(existsSync(join(root, 'new.txt'))).toBe(false)
    expect(existsSync(join(root, 'touch.ts'))).toBe(false)
    expect(await readFile(join(root, 'by-command.txt'), 'utf8')).toBe('c1')
    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['第一问'])
    expect(collected()).toBe(1)
  } finally {
    close()
  }
})

test('撤回不带 restoreFiles 时不改动文件，响应中没有还原结果；没有可还原的文件时预览为 0', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-files-')))
  dirs.push(root)
  const { store, content, ws, cv, deps, post, close } = await setup(root)
  const get = async (messageId: string) => {
    const url = new URL(`http://x/api/conversations/${cv.id}/rewind?messageId=${messageId}`)
    return handleConversationsApi(url, new Request(url.href), deps)
  }
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    expect(await (await get(first))?.json()).toEqual({ files: 0 })
    expect((await get('ms_missing'))?.status).toBe(404)
    const run = listRuns(store, cv.id).at(-1)!.id
    const registry = new ToolRegistry()
    registerBuiltinTools(registry)
    const ctx = toolContext(store, content, root, run)
    await registry.execute('write_file', { path: 'kept.txt', content: '保留' }, ctx)
    expect(await (await get(first))?.json()).toEqual({ files: 1 })

    const res = await post(`/api/conversations/${cv.id}/rewind`, { messageId: first })
    expect(await res?.json()).toEqual({ ok: true, message: { content: '第一问', attachments: [] } })
    expect(await readFile(join(root, 'kept.txt'), 'utf8')).toBe('保留')
  } finally {
    close()
  }
})

/**
 * 工作区经目录联接（Windows）或符号链接（POSIX）打开时，文件工具记录的是解析后的真实路径。
 * 还原的链接检查只拒绝记录之后被换成链接的目录，不得把经链接打开的工作区整体判为「路径已指向其他位置」。
 */
async function rewindThroughRoot(open: (real: string, base: string) => Promise<string>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-linked-')))
  dirs.push(base)
  const real = join(base, 'A Long Workspace Directory')
  await mkdir(real)
  await writeFile(join(real, 'a.txt'), 'a0')
  const root = await open(real, base)
  const { store, content, ws, cv, post, close } = await setup(root)
  try {
    const first = await turn(store, cv.id, ws.id, '第一问')
    const registry = new ToolRegistry()
    registerBuiltinTools(registry)
    const ctx = toolContext(store, content, root, listRuns(store, cv.id).at(-1)!.id)
    await registry.execute('read_file', { path: 'a.txt' }, ctx)
    const edit = { path: 'a.txt', edits: [{ old_string: 'a0', new_string: 'a1' }] }
    expect((await registry.execute('edit_file', edit, ctx)).status).toBe('success')
    const created = { path: 'sub/new.txt', content: 'n' }
    expect((await registry.execute('write_file', created, ctx)).status).toBe('success')

    const res = await post(`/api/conversations/${cv.id}/rewind`, {
      messageId: first,
      restoreFiles: true,
    })
    expect(((await res?.json()) as { files: unknown }).files).toEqual({ restored: 2, failed: [] })
    expect(await readFile(join(real, 'a.txt'), 'utf8')).toBe('a0')
    expect(existsSync(join(real, 'sub', 'new.txt'))).toBe(false)
  } finally {
    close()
  }
}

test('工作区经目录联接或符号链接打开：文件工具写入后撤回并还原，全部路径还原成功', async () => {
  await rewindThroughRoot(async (real, base) => {
    const link = join(base, 'linked')
    await symlink(real, link, 'junction')
    return link
  })
})

test('工作区以 8.3 短路径打开（Windows）：文件工具写入后撤回并还原，全部路径还原成功', async () => {
  if (process.platform !== 'win32') return
  await rewindThroughRoot(async (real) => {
    // 以该目录为当前目录取「.」的短路径：参数中带引号的路径经命令行转义后 cmd 无法识别。
    const short = Bun.spawnSync(['cmd', '/c', 'for %I in (.) do @echo %~sI'], { cwd: real })
      .stdout.toString()
      .trim()
    // 卷上关闭了短文件名时短路径与原路径相同，本用例即退化为上一条的普通路径情形。
    return short || real
  })
})

/**
 * 原始失败形状：运行中注入的输入（「调整方向」等）在会话流中是用户气泡，id 是步骤 id；撤回接口只接受消息 id，返回 404，
 * 该行无法撤回并编辑。修改后按该步骤截断该轮；文件还原到注入那一刻：注入之前的修改保留，之后的修改撤销。
 */
test('撤回到运行中注入的输入：接受该步骤 id，文件还原到注入那一刻，刷新后的历史中撤回点之后没有内容', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-injected-')))
  dirs.push(root)
  const { store, content, ws, cv, deps, post, close } = await setup(root)
  const get = async (path: string) => {
    const url = new URL(`http://x${path}`)
    return handleConversationsApi(url, new Request(url.href), deps)
  }
  try {
    await writeFile(join(root, 'a.txt'), 'a0')
    await writeFile(join(root, 'b.txt'), 'b0')
    const first = await turn(store, cv.id, ws.id, '做一个页面')
    const run = listRuns(store, cv.id).at(-1)!.id
    const registry = new ToolRegistry()
    registerBuiltinTools(registry)
    const ctx = toolContext(store, content, root, run)
    const edit = async (path: string, from: string, to: string) => {
      await registry.execute('read_file', { path }, ctx)
      const edits = [{ old_string: from, new_string: to }]
      expect((await registry.execute('edit_file', { path, edits }, ctx)).status).toBe('success')
    }
    appendStep(store, { runId: run, seq: 0, kind: 'text', content: '先改 a' })
    await edit('a.txt', 'a0', 'a1')
    const injected = appendStep(store, {
      runId: run,
      seq: 1,
      kind: 'user',
      content: '改成蓝色',
      payload: { kind: 'user' },
    })
    const tool = appendStep(store, { runId: run, seq: 2, kind: 'text', content: '已改成蓝色' })
    await edit('a.txt', 'a1', 'a2')
    await edit('b.txt', 'b0', 'b1')
    const created = { path: 'new.txt', content: 'n' }
    expect((await registry.execute('write_file', created, ctx)).status).toBe('success')

    const rewind = `/api/conversations/${cv.id}/rewind`
    expect((await get(`${rewind}?messageId=${tool.id}`))?.status).toBe(404)
    expect((await post(rewind, { messageId: tool.id, restoreFiles: true }))?.status).toBe(404)
    expect(await (await get(`${rewind}?messageId=${injected.id}`))?.json()).toEqual({ files: 3 })

    const res = await post(rewind, { messageId: injected.id, restoreFiles: true })
    expect(res?.status).toBe(200)
    expect(await res?.json()).toEqual({
      ok: true,
      message: { content: '改成蓝色', attachments: [] },
      files: { restored: 3, failed: [] },
    })
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('a1')
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('b0')
    expect(existsSync(join(root, 'new.txt'))).toBe(false)

    const history = (await (await get(`/api/conversations/${cv.id}/history`))?.json()) as {
      messages: { content: string }[]
      steps: { runId: string; content: string | null }[]
    }
    expect(history.messages.map((m) => m.content)).toEqual(['做一个页面'])
    expect(history.steps.filter((s) => s.runId === run).map((s) => s.content)).toEqual(['先改 a'])
    expect(first).toBe(listMessages(store, cv.id)[0]!.id)
  } finally {
    close()
  }
})

/**
 * 原始失败形状：模型写入之后用户、其他会话又修改了文件，撤回并还原时这些修改被原内容覆盖，模型新建、之后被写入内容的文件
 * 被删除（不进回收站），响应仍报告 `{ restored: N, failed: [] }`。
 */
test('撤回并还原：模型写入之后被用户或其他会话修改的文件不覆盖，模型新建之后被写入内容的文件不删除，逐个报告', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-diverged-')))
  dirs.push(root)
  const { store, content, ws, cv, post, close } = await setup(root)
  const registry = new ToolRegistry()
  registerBuiltinTools(registry)
  const edit = async (ctx: ToolContext, path: string, from: string, to: string) => {
    await registry.execute('read_file', { path }, ctx)
    const edits = [{ old_string: from, new_string: to }]
    expect((await registry.execute('edit_file', { path, edits }, ctx)).status).toBe('success')
  }
  try {
    await writeFile(join(root, 'report.md'), '初稿')
    await writeFile(join(root, 'app.ts'), 'v0')
    await writeFile(join(root, 'plain.txt'), 'p0')
    const first = await turn(store, cv.id, ws.id, '润色并新建笔记')
    const ctx = toolContext(store, content, root, listRuns(store, cv.id).at(-1)!.id)
    await edit(ctx, 'report.md', '初稿', '润色稿')
    await edit(ctx, 'app.ts', 'v0', 'vA')
    await edit(ctx, 'plain.txt', 'p0', 'p1')
    const created = { path: 'notes.md', content: '# 笔记' }
    expect((await registry.execute('write_file', created, ctx)).status).toBe('success')

    // 用户之后在编辑器中继续修改，另一条会话又修改了 app.ts。
    await writeFile(join(root, 'report.md'), '润色稿\n\n用户之后写入的内容')
    await writeFile(join(root, 'notes.md'), '# 笔记\n\n用户之后记下的纪要')
    const other = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' })
    await turn(store, other.id, ws.id, '另一条会话')
    await edit(
      toolContext(store, content, root, listRuns(store, other.id).at(-1)!.id),
      'app.ts',
      'vA',
      'vAB',
    )

    const res = await post(`/api/conversations/${cv.id}/rewind`, {
      messageId: first,
      restoreFiles: true,
    })
    expect(res?.status).toBe(200)
    expect(((await res?.json()) as { files: unknown }).files).toEqual({
      restored: 1,
      failed: [
        { path: 'app.ts', reason: '之后已被修改' },
        { path: 'notes.md', reason: '之后已被修改' },
        { path: 'report.md', reason: '之后已被修改' },
      ],
    })
    expect(await readFile(join(root, 'report.md'), 'utf8')).toBe('润色稿\n\n用户之后写入的内容')
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('# 笔记\n\n用户之后记下的纪要')
    expect(await readFile(join(root, 'app.ts'), 'utf8')).toBe('vAB')
    expect(await readFile(join(root, 'plain.txt'), 'utf8')).toBe('p0')
    expect(listMessages(store, cv.id)).toEqual([])
  } finally {
    close()
  }
})

/**
 * 原始失败形状：一个文件无法写入（被占用、只读）时撤回照常执行，检查点随轮次删除、原内容被回收，该文件的原内容永久丢失，无法重试。
 */
test('撤回并还原：有文件无法写入时返回 409 并列出路径，记录、检查点与文件都不改动', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-locked-')))
  dirs.push(root)
  const { store, content, ws, cv, post, close, collected } = await setup(root)
  const registry = new ToolRegistry()
  registerBuiltinTools(registry)
  try {
    await writeFile(join(root, 'data.csv'), '原始数据')
    await writeFile(join(root, 'other.txt'), 'o0')
    const first = await turn(store, cv.id, ws.id, '清洗数据')
    const ctx = toolContext(store, content, root, listRuns(store, cv.id).at(-1)!.id)
    for (const [path, from, to] of [
      ['data.csv', '原始数据', '清洗后'],
      ['other.txt', 'o0', 'o1'],
    ] as const) {
      await registry.execute('read_file', { path }, ctx)
      const edits = [{ old_string: from, new_string: to }]
      expect((await registry.execute('edit_file', { path, edits }, ctx)).status).toBe('success')
    }
    chmodSync(join(root, 'data.csv'), 0o444)
    try {
      const res = await post(`/api/conversations/${cv.id}/rewind`, {
        messageId: first,
        restoreFiles: true,
      })
      expect(res?.status).toBe(409)
      const body = (await res?.json()) as { message: string; blocked: unknown }
      expect(body.blocked).toEqual([{ path: 'data.csv', reason: '没有写入权限' }])
      expect(body.message).toContain('data.csv（没有写入权限）')
    } finally {
      chmodSync(join(root, 'data.csv'), 0o644)
    }
    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['清洗数据'])
    expect(await readFile(join(root, 'other.txt'), 'utf8')).toBe('o1')
    expect(await readFile(join(root, 'data.csv'), 'utf8')).toBe('清洗后')
    expect(collected()).toBe(0)

    // 解除占用之后重试，全部还原。
    const retry = await post(`/api/conversations/${cv.id}/rewind`, {
      messageId: first,
      restoreFiles: true,
    })
    expect(((await retry?.json()) as { files: unknown }).files).toEqual({ restored: 2, failed: [] })
    expect(await readFile(join(root, 'data.csv'), 'utf8')).toBe('原始数据')
  } finally {
    close()
  }
})

/**
 * 原始失败形状：用户在两轮模型写入之间手写了内容，第二轮在其上继续修改；撤回到第一轮之前时当前内容即最后一次写入，
 * report.md 变回「初稿」，用户手写的内容丢失，响应为 { restored: 1, failed: [] }。
 */
test('撤回并还原：用户在两轮模型写入之间修改过的文件不覆盖，报告「之后已被修改」', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-between-')))
  dirs.push(root)
  const { store, content, ws, cv, post, close } = await setup(root)
  const registry = new ToolRegistry()
  registerBuiltinTools(registry)
  const edit = async (from: string, to: string) => {
    const ctx = toolContext(store, content, root, listRuns(store, cv.id).at(-1)!.id)
    await registry.execute('read_file', { path: 'report.md' }, ctx)
    const edits = [{ old_string: from, new_string: to }]
    expect((await registry.execute('edit_file', { path: 'report.md', edits }, ctx)).status).toBe(
      'success',
    )
  }
  try {
    await writeFile(join(root, 'report.md'), '初稿')
    const first = await turn(store, cv.id, ws.id, '帮我润色 report.md')
    await edit('初稿', '润色稿')
    await writeFile(join(root, 'report.md'), '润色稿\n\n用户手写的内容')
    await turn(store, cv.id, ws.id, '在末尾加一节总结')
    await edit('用户手写的内容', '用户手写的内容\n\n## 总结')

    const res = await post(`/api/conversations/${cv.id}/rewind`, {
      messageId: first,
      restoreFiles: true,
    })
    expect(res?.status).toBe(200)
    expect(((await res?.json()) as { files: unknown }).files).toEqual({
      restored: 0,
      failed: [{ path: 'report.md', reason: '之后已被修改' }],
    })
    expect(await readFile(join(root, 'report.md'), 'utf8')).toBe(
      '润色稿\n\n用户手写的内容\n\n## 总结',
    )
  } finally {
    close()
  }
})

/**
 * 原始失败形状：模型改过 sub/a.md，之后 sub 被删除并换成同名文件；写回在 mkdir 时失败（EEXIST），撤回照常执行，
 * 检查点随轮次删除、原内容随之回收。
 */
test('撤回并还原：需要重建的文件的上级路径现在是文件时返回 409，记录、检查点与原内容都保留', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-parent-file-')))
  dirs.push(root)
  const { store, content, ws, cv, post, close, collected } = await setup(root)
  const registry = new ToolRegistry()
  registerBuiltinTools(registry)
  try {
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'sub', 'a.md'), '原文')
    const first = await turn(store, cv.id, ws.id, '改 sub/a.md')
    const ctx = toolContext(store, content, root, listRuns(store, cv.id).at(-1)!.id)
    await registry.execute('read_file', { path: 'sub/a.md' }, ctx)
    const edits = [{ old_string: '原文', new_string: '改后' }]
    expect((await registry.execute('edit_file', { path: 'sub/a.md', edits }, ctx)).status).toBe(
      'success',
    )
    await rm(join(root, 'sub'), { recursive: true })
    await writeFile(join(root, 'sub'), '同名文件')

    const res = await post(`/api/conversations/${cv.id}/rewind`, {
      messageId: first,
      restoreFiles: true,
    })
    expect(res?.status).toBe(409)
    expect(((await res?.json()) as { blocked: unknown }).blocked).toEqual([
      { path: 'sub/a.md', reason: '上级路径不是目录' },
    ])
    expect(listMessages(store, cv.id).map((m) => m.content)).toEqual(['改 sub/a.md'])
    const kept = store.db
      .query<{ h: string }, []>('SELECT content_hash AS h FROM file_checkpoints')
      .get()
    expect(kept && new TextDecoder().decode(content.readAll(kept.h) ?? undefined)).toBe('原文')
    expect(collected()).toBe(0)
  } finally {
    close()
  }
})

/** 一条转入后台的任务的替身：`stop` 之后 `settled` 以没有回执兑现，与真实命令被停止时相同。 */
function backgroundTask(runId: string, stepId: string) {
  const end = Promise.withResolvers<{ receipt: string | null; fileChanges: [] }>()
  const state = { stopped: false }
  return {
    state,
    task: {
      command: `任务 ${stepId}`,
      stepId,
      runId,
      output: () => ({ stdout: '', stderr: '', dropped: { stdout: 0, stderr: 0 } }) as never,
      input: null,
      stop: () => {
        state.stopped = true
        end.resolve({ receipt: null, fileChanges: [] })
      },
      settled: end.promise,
    },
  }
}

/**
 * 原始失败形状：撤回不停止被撤回轮次启动的后台命令：命令结束时回执在撤回后的会话中发起一轮，模型的历史中没有该任务，
 * 命令在还原之后仍可继续写入文件；撤回删除的子会话的临时目录与附件目录留在磁盘上。
 */
test('撤回停止被删除的轮次与被截断的步骤启动的后台命令，不投递回执；之前轮次的命令继续运行；被删除的子会话的临时目录与附件目录一并删除', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-commands-')))
  dirs.push(root)
  const { store, ws, cv, deps, post, close } = await setup(root)
  const table = deps.commands
  const delivered: string[] = []
  const deliver = (f: { content: string }) => void delivered.push(f.content)
  try {
    await turn(store, cv.id, ws.id, '第一问')
    const keptRun = listRuns(store, cv.id).at(-1)!.id
    const keptStep = appendStep(store, { runId: keptRun, seq: 0, kind: 'tool_action' })
    const second = await turn(store, cv.id, ws.id, '第二问')
    const droppedRun = listRuns(store, cv.id).at(-1)!.id
    const dispatch = appendStep(store, { runId: droppedRun, seq: 0, kind: 'tool_action' })
    const child = createConversation(store, {
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      parentConversationId: cv.id,
      title: '子任务',
    })
    const childMessage = appendMessage(store, {
      conversationId: child.id,
      role: 'user',
      content: '子任务',
    })
    const childRun = createRun(store, {
      conversationId: child.id,
      workspaceId: ws.id,
      provider: 'p',
      model: 'm',
      clientRequestId: crypto.randomUUID(),
      userMessageId: childMessage.id,
      messageIdUpperBound: childMessage.id,
      contextSnapshot: [],
      dispatch: { stepId: dispatch.id, nodeId: 'n1' },
    })
    finishRun(store, childRun.id, { status: 'done', stopReason: 'completed' })
    const childStep = appendStep(store, { runId: childRun.id, seq: 0, kind: 'tool_action' })

    const kept = backgroundTask(keptRun, keptStep.id)
    const dropped = backgroundTask(droppedRun, dispatch.id)
    const inChild = backgroundTask(childRun.id, childStep.id)
    table.adopt(cv.id, kept.task, deliver)
    table.adopt(cv.id, dropped.task, deliver)
    table.adopt(child.id, inChild.task, deliver)
    await mkdir(conversationTempDir(root, child.id), { recursive: true })
    await mkdir(attachmentsDirOf(child.id), { recursive: true })
    await writeFile(join(attachmentsDirOf(child.id), 'a.png'), 'x')

    const res = await post(`/api/conversations/${cv.id}/rewind`, { messageId: second })
    expect(res?.status).toBe(200)
    expect([kept.state.stopped, dropped.state.stopped, inChild.state.stopped]).toEqual([
      false,
      true,
      true,
    ])
    expect(table.listOf(cv.id).map((c) => c.command)).toEqual([kept.task.command])
    expect(table.listOf(child.id)).toEqual([])
    expect(delivered).toEqual([])
    expect(getConversation(store, child.id)).toBeNull()
    expect(existsSync(conversationTempDir(root, child.id))).toBe(false)
    expect(existsSync(attachmentsDirOf(child.id))).toBe(false)
    kept.task.stop()
  } finally {
    close()
  }
})

test('撤回到注入的输入：停止该轮在注入点之后的步骤启动的后台命令，注入点之前启动的继续运行', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qywork-rewind-cut-commands-')))
  dirs.push(root)
  const { store, ws, cv, deps, post, close } = await setup(root)
  const table = deps.commands
  try {
    await turn(store, cv.id, ws.id, '做一个页面')
    const run = listRuns(store, cv.id).at(-1)!.id
    const before = appendStep(store, { runId: run, seq: 0, kind: 'tool_action' })
    const injected = appendStep(store, {
      runId: run,
      seq: 1,
      kind: 'user',
      content: '改成蓝色',
      payload: { kind: 'user' },
    })
    const after = appendStep(store, { runId: run, seq: 2, kind: 'tool_action' })
    const early = backgroundTask(run, before.id)
    const late = backgroundTask(run, after.id)
    table.adopt(cv.id, early.task, () => {})
    table.adopt(cv.id, late.task, () => {})

    const res = await post(`/api/conversations/${cv.id}/rewind`, { messageId: injected.id })
    expect(res?.status).toBe(200)
    expect([early.state.stopped, late.state.stopped]).toEqual([false, true])
    early.task.stop()
  } finally {
    close()
  }
})
