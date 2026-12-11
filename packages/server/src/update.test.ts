/** 覆盖 server.ts 的本机更新鉴权与更新设置的读取，以及 runs/commands 的更新、服务停止与任务互斥。 */
import { expect, spyOn, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationId } from '@qywork/core'
import { until } from '@qywork/core/until.test-helper'
import type { QyConfig } from '@qywork/runtime'
import { listRuns, Store } from '@qywork/store'
import { CanvasDocs } from './canvas/docs.ts'
import { CommandTaskTable } from './command-tasks/table.ts'
import { handleCommand } from './commands.ts'
import type { CommandDeps } from './deps.ts'
import { serve } from './server.ts'

test('配对令牌不能取得更新占位；宿主占位后新指令被明确拒绝，取消后恢复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'update-api-'))
  const previousHome = process.env.QYWORK_HOME
  process.env.QYWORK_HOME = root
  const store = new Store({ path: join(root, 'data.sqlite3') })
  let completeScan!: () => void
  const scanning = new Promise<void>((resolve) => {
    completeScan = resolve
  })
  const list = CanvasDocs.prototype.list
  const scan = spyOn(CanvasDocs.prototype, 'list').mockImplementation(async function (
    this: CanvasDocs,
    root,
  ) {
    await scanning
    return list.call(this, root)
  })
  const handle = serve({
    store,
    config: { providers: {}, mode: 'auto' },
    workspaceRoot: root,
    port: 0,
    host: '127.0.0.1',
    token: 'pairing-token',
    updateHostKey: 'owner-key',
  })
  const base = `http://127.0.0.1:${handle.port}/internal/app-update`
  const request = (body: string, key = 'owner-key') =>
    fetch(base, {
      method: 'POST',
      headers: { 'x-qywork-update-key': key, Authorization: 'Bearer pairing-token' },
      body,
    })
  const claimUpdate = async () =>
    (await request('{"action":"claim"}')).json() as Promise<{ claimed: boolean; busy: number }>
  try {
    expect((await request('{"action":"claim"}', 'pairing-token')).status).toBe(401)
    expect((await request('null')).status).toBe(400)
    expect((await request('{')).status).toBe(400)
    handle.runs.reserve('busy' as never, new AbortController())
    expect(await (await request('{"action":"claim"}')).json()).toEqual({ claimed: false, busy: 2 })
    // 外壳退出前读取的忙碌数与占位时报告的相同，读取不占位。
    expect(await (await request('{"action":"busy"}')).json()).toEqual({ busy: 2 })
    expect((await request('{"action":"busy"}', 'pairing-token')).status).toBe(401)
    completeScan()
    let claim = await claimUpdate()
    const deadline = performance.now() + 2000
    while (claim.busy === 2 && performance.now() < deadline) {
      expect(claim.claimed).toBe(false)
      await Bun.sleep(5)
      claim = await claimUpdate()
    }
    expect(claim).toEqual({ claimed: false, busy: 1 })
    handle.runs.release('busy' as never)
    expect(await (await request('{"action":"claim"}')).json()).toEqual({ claimed: true, busy: 0 })
    const frames: string[] = []
    const deps = {
      runs: handle.runs,
      ws: { data: { authed: true }, send: (value: string) => frames.push(value) },
    } as unknown as CommandDeps
    await handleCommand(
      {
        type: 'message.send',
        conversationId: 'new' as never,
        content: 'hello',
        clientRequestId: 'update-request',
      },
      deps,
    )
    expect(JSON.parse(frames[0]!)).toMatchObject({
      type: 'command.rejected',
      reason: 'conflict',
      clientRequestId: 'update-request',
    })
    expect(handle.runs.reserve('new' as never, new AbortController())).toBe(false)
    await request('{"action":"cancel"}')
    expect(handle.runs.reserve('new' as never, new AbortController())).toBe(true)
    handle.runs.release('new' as never)
  } finally {
    completeScan()
    await handle.stop()
    scan.mockRestore()
    store.close()
    if (previousHome === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = previousHome
    // 临时目录由 run-tests 在测试进程退出后清理，避免与未退出的 Git 查询争用目录。
  }
})

/** 原始失败形状：占位只判定会话与画布生成，后台命令运行时外壳仍取得占位，安装更新随即终止这些命令。 */
test('后台命令运行时拒绝更新占位，命令结束后占位成功', async () => {
  const root = await mkdtemp(join(tmpdir(), 'update-commands-'))
  const previousHome = process.env.QYWORK_HOME
  process.env.QYWORK_HOME = root
  const store = new Store({ path: join(root, 'data.sqlite3') })
  // 以后台命令的数量模拟一条常驻的命令，判定读取的是服务中真实的任务表实例。
  const descriptor = Object.getOwnPropertyDescriptor(CommandTaskTable.prototype, 'runningCount')!
  let running = 1
  Object.defineProperty(CommandTaskTable.prototype, 'runningCount', {
    configurable: true,
    get: () => running,
  })
  const handle = serve({
    store,
    config: { providers: {}, mode: 'auto' },
    workspaceRoot: root,
    port: 0,
    host: '127.0.0.1',
    updateHostKey: 'owner-key',
  })
  const request = async (action: string) =>
    (
      await fetch(`http://127.0.0.1:${handle.port}/internal/app-update`, {
        method: 'POST',
        headers: { 'x-qywork-update-key': 'owner-key' },
        body: JSON.stringify({ action }),
      })
    ).json() as Promise<{ claimed?: boolean; busy: number }>
  try {
    // 启动时画布接续扫描同样计入忙碌，等到只剩这条命令。
    await until(async () => (await request('busy')).busy === 1, '只剩后台命令计入忙碌')
    expect(await request('claim')).toEqual({ claimed: false, busy: 1 })
    expect(handle.runs.updating).toBe(false)
    running = 0
    expect(await request('claim')).toEqual({ claimed: true, busy: 0 })
  } finally {
    Object.defineProperty(CommandTaskTable.prototype, 'runningCount', descriptor)
    await handle.stop()
    store.close()
    if (previousHome === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = previousHome
  }
})

/**
 * 原始失败形状：`stop()` 中断现有轮次之后等待它们收尾，其间连接仍在服务，此时到达的消息照常开始一轮，
 * `idle()` 等待它执行完毕，调用方随后关闭的账本仍在被它写入。
 */
test('服务停止期间新到达的消息被明确拒绝，不开始新的一轮', async () => {
  const root = await mkdtemp(join(tmpdir(), 'update-stopping-'))
  const previousHome = process.env.QYWORK_HOME
  process.env.QYWORK_HOME = root
  const store = new Store({ path: join(root, 'data.sqlite3') })
  const handle = serve({
    store,
    config: { providers: {}, mode: 'auto' },
    workspaceRoot: root,
    port: 0,
    host: '127.0.0.1',
    token: 'pairing-token',
  })
  const base = `http://127.0.0.1:${handle.port}`
  const created = (await (
    await fetch(`${base}/api/conversations`, {
      method: 'POST',
      headers: { authorization: 'Bearer pairing-token', 'content-type': 'application/json' },
      body: '{}',
    })
  ).json()) as { conversation: { id: ConversationId } }
  const conversationId = created.conversation.id
  const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/stream?origin=desktop`)
  const frames: { type?: string; reason?: string; message?: string; clientRequestId?: string }[] =
    []
  ws.addEventListener('message', (e) => frames.push(JSON.parse(String(e.data))))
  await new Promise<void>((resolve) => ws.addEventListener('open', () => resolve(), { once: true }))
  ws.send(JSON.stringify({ type: 'hello', token: 'pairing-token', origin: 'desktop' }))
  await until(() => frames.some((f) => f.type === 'hello.ok'), '握手完成')
  // 一项未释放的占用使 `stop()` 停在等待收尾处。
  handle.runs.reserve('held' as ConversationId, new AbortController())
  const stopped = handle.stop()
  let stopError: unknown = null
  stopped.catch((err: unknown) => {
    stopError = err
  })
  try {
    ws.send(
      JSON.stringify({
        type: 'message.send',
        clientRequestId: 'during-stop',
        conversationId,
        content: '停止期间发送',
      }),
    )
    await until(
      () => frames.some((f) => f.clientRequestId === 'during-stop'),
      '停止期间的消息得到回执',
    )
    expect(frames.find((f) => f.clientRequestId === 'during-stop')).toMatchObject({
      type: 'command.rejected',
      reason: 'conflict',
      message: '服务正在停止',
    })
    expect(handle.runs.reserve(conversationId, new AbortController())).toBe(false)
    expect(listRuns(store, conversationId)).toEqual([])
  } finally {
    handle.runs.release('held' as ConversationId)
    await stopped
    expect(stopError).toBe(null)
    ws.close()
    store.close()
    if (previousHome === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = previousHome
  }
})

/**
 * 外壳的自动更新只经此动作取得设置。原始失败形状：外壳自行解析 `config.json`，配置字段改名并附带迁移后，
 * 外壳一侧无法取得设置，自动更新静默停用。
 */
test('更新设置取自已加载的配置：缺省时均开启，显式关闭与运行中的修改原样返回', async () => {
  const root = await mkdtemp(join(tmpdir(), 'update-prefs-'))
  const previousHome = process.env.QYWORK_HOME
  process.env.QYWORK_HOME = root
  const store = new Store({ path: join(root, 'data.sqlite3') })
  const config: QyConfig = { providers: {}, mode: 'auto' }
  const handle = serve({
    store,
    config,
    workspaceRoot: root,
    port: 0,
    host: '127.0.0.1',
    token: 'pairing-token',
    updateHostKey: 'owner-key',
  })
  const preferences = async (key = 'owner-key') => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/internal/app-update`, {
      method: 'POST',
      headers: { 'x-qywork-update-key': key },
      body: '{"action":"preferences"}',
    })
    return { status: res.status, body: res.status === 200 ? await res.json() : null }
  }
  try {
    expect(await preferences('pairing-token')).toEqual({ status: 401, body: null })
    expect(await preferences()).toEqual({
      status: 200,
      body: { autoCheck: true, autoDownload: true },
    })
    // 设置页保存时原地改写同一个配置对象，外壳的下一轮查询即取得新值。
    config.updates = { autoCheck: false, autoDownload: false }
    expect(await preferences()).toEqual({
      status: 200,
      body: { autoCheck: false, autoDownload: false },
    })
  } finally {
    await handle.stop()
    store.close()
    if (previousHome === undefined) delete process.env.QYWORK_HOME
    else process.env.QYWORK_HOME = previousHome
  }
})
