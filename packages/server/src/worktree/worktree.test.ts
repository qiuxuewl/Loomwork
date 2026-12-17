/**
 * 子 agent 在独立 git 工作树中执行。使用假 provider 与真实的 git 运行真实链路，不产生费用，不访问网络。
 *
 * 覆盖范围：`worktree/worktree.ts`（建立工作树、项目位于仓库子目录、回执中的改动统计），
 * `delegate.ts` 中 `isolation: 'worktree'` 的派发（图上的并行节点、单次派发、续接、外部 CLI、非 git 目录的拒绝、
 * 交接的拒绝），`delegate-handoff.ts` 按根目录判定同一工作区，store 的 `workspaceOf` 与 `listConversationChangesPage`
 * 按子会话的根目录返回目录与路径，以及 `auto` 下子会话写入位于全局数据目录中的工作树
 * （文件工具与命令一侧使用同一个位置判定 `placePath`，根目录先于受保护目录）。
 *
 * 全局数据目录是测试预载设置的隔离目录（`QYWORK_HOME`），工作树建立在其中；仓库建立在测试临时目录中。
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { decideCommand } from '@qywork/agent'
import {
  type ConversationId,
  type EventEnvelope,
  type FollowUp,
  newConversationId,
  parseWorkflowCall,
  type RunId,
  type StepId,
  type WorkflowCall,
} from '@qywork/core'
import { configDir, type QyConfig } from '@qywork/runtime'
import {
  appendMessage,
  appendStep,
  ContentStore,
  contentPathFor,
  createConversation,
  createRun,
  getConversation,
  listChildConversations,
  listConversationChangesPage,
  Store,
  settleToolStep,
  upsertWorkspace,
  workspaceOf,
} from '@qywork/store'
import { EventBus } from '../bus.ts'
import { makeDelegate } from '../delegate.ts'
import { RunManager } from '../runs.ts'
import { SubagentRegistry } from '../subagents.ts'
import { createWorktree, worktreeBranch, worktreeReport } from './worktree.ts'

const SSE_HEADERS = { 'content-type': 'text/event-stream' }
const USAGE = { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 0 } }

function sse(events: { type: string; [k: string]: unknown }[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}

/** 一轮纯文本回复：子 agent 输出该句后结束。 */
function textTurn(text: string): Response {
  const body = sse([
    { type: 'response.created', response: { id: 'resp_text' } },
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: { id: 'resp_text', status: 'completed', usage: USAGE },
    },
  ])
  return new Response(body, { headers: SSE_HEADERS })
}

/** 一轮工具调用：以 write_file 在子会话的根目录中新建一个文件。 */
function writeTurn(path: string, content: string): Response {
  const body = sse([
    { type: 'response.created', response: { id: 'resp_write' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_w', call_id: 'call_w', name: 'write_file' },
    },
    {
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_w',
      delta: JSON.stringify({ path, mode: 'create', content }),
    },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
    {
      type: 'response.completed',
      response: { id: 'resp_write', status: 'completed', usage: USAGE },
    },
  ])
  return new Response(body, { headers: SSE_HEADERS })
}

/** 按请求正文应答；没有匹配项时返回 401，该子 agent 以失败结束。 */
let router: (body: string) => Response = () => new Response('未设置应答', { status: 401 })

const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    return router(await req.text())
  },
})

/** 读取文本并统一换行：Windows 上 git 检出时按 `core.autocrlf` 换为 CRLF。 */
const text = async (path: string) => (await readFile(path, 'utf8')).replaceAll('\r\n', '\n')

const run = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(['git', ...args], { cwd })
  return r.stdout.toString().trim()
}

let repo = ''
let plain = ''
let dbDir = ''
let store: Store
let content: ContentStore
let bus: EventBus
let runs: RunManager
let subagents: SubagentRegistry
let config: QyConfig
let workspaceId = ''
let plainWorkspaceId = ''
let receipts: FollowUp[] = []
let events: EventEnvelope[] = []

beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'qy-wt-repo-'))
  run(repo, 'init', '-q', '-b', 'main', '.')
  run(repo, 'config', 'user.email', 't@t')
  run(repo, 'config', 'user.name', 't')
  await writeFile(join(repo, 'shared.txt'), '起点\n')
  run(repo, 'add', '.')
  run(repo, 'commit', '-qm', 'base')
  plain = await mkdtemp(join(tmpdir(), 'qy-wt-plain-'))
  dbDir = await mkdtemp(join(tmpdir(), 'qy-wt-db-'))
  const dbPath = join(dbDir, 'worktree.sqlite3')
  store = new Store({ path: dbPath })
  content = new ContentStore(contentPathFor(dbPath))
  bus = new EventBus()
  subagents = new SubagentRegistry()
  runs = new RunManager(store, bus, subagents)
  config = {
    active: { provider: 'fake', model: 'deepseek-v4-flash' },
    providers: {
      fake: {
        kind: 'openai_responses',
        apiKey: 'sk-fake',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { 'deepseek-v4-flash': {} },
      },
    },
    mode: 'auto',
  } as unknown as QyConfig
  workspaceId = upsertWorkspace(store, repo, 'wt-repo').id
  plainWorkspaceId = upsertWorkspace(store, plain, 'wt-plain').id
  bus.subscribe({
    id: 'test',
    origin: 'cli',
    conversations: null,
    send: (frame) => events.push(frame),
  })
})

afterAll(async () => {
  await provider.stop(true)
  store?.close()
  content?.close()
  await rm(join(configDir(), 'worktrees'), { recursive: true, force: true })
  for (const path of [repo, plain, dbDir]) {
    if (path && dirname(path) === tmpdir()) await rm(path, { recursive: true, force: true })
  }
})

/** 外部 CLI 只在完全访问下可派发，其余用例使用自动审批：子会话按顶层会话的模式运行。 */
function parent(ws: string, mode: 'auto' | 'full' = 'auto'): ConversationId {
  receipts = []
  events = []
  return createConversation(store, {
    workspaceId: ws as never,
    provider: 'fake',
    model: 'deepseek-v4-flash',
    title: '派发',
    mode,
  }).id
}

function delegate(conversationId: ConversationId, root = repo) {
  return makeDelegate({
    deps: { store, content, config, bus, runs, subagents },
    workspaceRoot: root,
    conversationId,
    deliver: (followUp) => receipts.push(followUp),
  })
}

/** 父会话中一条有用户消息的轮与其工具卡片：变更页按它归轮，图的记录按它的参数折叠。 */
function parentTurn(cid: ConversationId, text: string, toolName: string, args = {}) {
  const user = appendMessage(store, { conversationId: cid, role: 'user', content: text })
  const runId = createRun(store, {
    conversationId: cid,
    workspaceId: getConversation(store, cid)!.workspaceId,
    provider: 'p',
    model: 'deepseek-v4-flash',
    clientRequestId: `wt-${cid}-${crypto.randomUUID()}`,
    userMessageId: user.id,
    messageIdUpperBound: user.id,
    contextSnapshot: [],
  }).id as RunId
  const step = appendStep(store, {
    runId,
    seq: 1,
    kind: 'tool_action',
    toolName,
    status: 'running',
    payload: { kind: 'tool_call', args },
  })
  return { runId, stepId: step.id as StepId }
}

async function until(check: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

/** `dir` 是否为 `root` 本身或位于其中。 */
const inside = (root: string, dir: string) => {
  const rel = relative(root, dir)
  return rel === '' || (!rel.startsWith('..') && !/^[A-Za-z]:/.test(rel))
}

describe('图上并行的工作树节点', () => {
  /**
   * 原始失败形状：并行的子 agent 在同一个项目目录中写入同名文件，后写的覆盖先写的。
   * 每个节点的子会话在自己的工作树中执行：两份内容各自保留，项目目录与其 git 状态不变。
   */
  test('两个节点写入同名文件，内容互不覆盖，项目目录不变；检查点回执附分支与改动', async () => {
    const cid = parent(workspaceId)
    const args = {
      goal: '并行修改同一个文件',
      nodes: [
        { id: 'a', name: '甲', task: '写入甲', isolation: 'worktree' },
        { id: 'b', name: '乙', task: '写入乙', isolation: 'worktree' },
        { id: 'cp', kind: 'checkpoint', needs: ['a', 'b'] },
      ],
    }
    router = (body) => {
      const who = body.includes('写入甲') ? '甲' : body.includes('写入乙') ? '乙' : null
      if (!who) return new Response('未知任务', { status: 401 })
      return body.includes('function_call_output')
        ? textTurn(`${who}已写入`)
        : writeTurn('same.txt', `${who}\n`)
    }
    const parsed = parseWorkflowCall(args)
    if (!parsed.ok) throw new Error(parsed.error)
    const call: WorkflowCall = parsed.call
    const at = parentTurn(cid, '并行修改', 'workflow', args)
    const result = await delegate(cid).runGraph({ call, ...at })
    expect(result.ok).toBe(true)
    settleToolStep(store, at.stepId, 'success', {
      kind: 'tool_result',
      args,
      outcome: {
        status: 'success',
        executed: true,
        message: '已开始运行',
        data: result.transition as unknown as Record<string, unknown>,
      },
    })
    await until(() => receipts.some((r) => r.content.includes('检查点')), '检查点回执')

    const children = listChildConversations(store, cid)
    expect(children.map((c) => c.title).sort()).toEqual(['乙', '甲'])
    for (const child of children) {
      const tree = child.worktree
      if (!tree) throw new Error(`${child.title} 没有工作树`)
      // 工作树位于全局数据目录中，不在项目目录中；`auto` 下子会话向其中写入成功。
      expect(inside(configDir(), tree.root)).toBe(true)
      expect(inside(repo, tree.root)).toBe(false)
      expect(workspaceOf(store, child.id)?.rootPath).toBe(tree.root)
      expect(await readFile(join(tree.root, 'same.txt'), 'utf8')).toBe(`${child.title}\n`)
      expect(run(tree.root, 'branch', '--show-current')).toBe(worktreeBranch(child.id))
      expect(tree.base).toBe(run(repo, 'rev-parse', 'HEAD'))
    }
    expect(existsSync(join(repo, 'same.txt'))).toBe(false)
    expect(run(repo, 'status', '--porcelain')).toBe('')
    expect(run(repo, 'branch', '--show-current')).toBe('main')

    const receipt = receipts.find((r) => r.content.includes('检查点'))!.content
    for (const child of children) {
      expect(receipt).toContain(`工作树 ${child.worktree!.root}，分支 ${worktreeBranch(child.id)}`)
    }
    expect(receipt.match(/未跟踪的文件（1 个）：\nsame\.txt/g)).toHaveLength(2)

    // 变更页按写入方的根目录给出路径：两份同名文件是两个不同的路径，不与项目中的文件混同。
    const page = listConversationChangesPage(store, cid, { limit: 10 })
    const written = page.turns[0]!.steps.map((s) => [s.via?.name, s.fileChanges[0]?.path]).sort()
    expect(written).toEqual(
      children.map((c) => [c.title, join(c.worktree!.root, 'same.txt')]).sort() as [
        string,
        string,
      ][],
    )
    expect(page.totals.paths).toHaveLength(2)
  }, 60_000)
})

describe('单次派发与续接', () => {
  test('续接时仍在同一工作树中执行；每次回执都统计相对起点的全部改动', async () => {
    const cid = parent(workspaceId)
    const at = parentTurn(cid, '派一个', 'subagent')
    let turn = 0
    router = () => {
      turn += 1
      if (turn === 1) return writeTurn('first.txt', '一\n')
      if (turn === 2) return textTurn('第一次完成')
      if (turn === 3) return writeTurn('second.txt', '二\n')
      return textTurn('第二次完成')
    }
    const first = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '写手', isolation: 'worktree' },
      task: '写第一个文件',
      ...at,
    })
    expect(first).toMatchObject({ ok: true, created: true })
    const id = first.subagentId as ConversationId
    await until(() => receipts.length === 1, '第一次回执')
    const tree = getConversation(store, id)!.worktree!
    expect(receipts[0]!.content).toContain('第一次完成')
    expect(receipts[0]!.content).toContain(`工作树 ${tree.root}，分支 ${worktreeBranch(id)}`)
    expect(receipts[0]!.content).toContain('first.txt')

    const again = await delegate(cid).dispatch({
      target: { subagent: id },
      task: '再写一个文件',
      ...at,
    })
    expect(again).toMatchObject({ ok: true, created: false })
    await until(() => receipts.length === 2, '第二次回执')
    expect(getConversation(store, id)!.worktree).toEqual(tree)
    expect(await readFile(join(tree.root, 'second.txt'), 'utf8')).toBe('二\n')
    expect(existsSync(join(repo, 'first.txt'))).toBe(false)
    expect(existsSync(join(repo, 'second.txt'))).toBe(false)
    expect(receipts[1]!.content).toContain('未跟踪的文件（2 个）：\nfirst.txt\nsecond.txt')

    // 命令一侧与文件工具使用同一个位置判定：以工作树为根时，其中的写入放行，尽管它位于全局数据目录中。
    expect(decideCommand('echo x > out.txt', { workspaceRoot: tree.root }).kind).toBe('allow')
    // 工作树被删除后不改到项目目录中续接。
    run(repo, 'worktree', 'remove', '--force', tree.root)
    const gone = await delegate(cid).dispatch({ target: { subagent: id }, task: '继续', ...at })
    expect(gone.ok).toBe(false)
    expect(gone.error).toContain('已不存在')
  }, 60_000)

  test('项目目录不在 git 仓库中时拒绝派发，不建立子会话，不退回项目目录', async () => {
    const cid = parent(plainWorkspaceId)
    router = () => textTurn('不应执行')
    const res = await delegate(cid, plain).dispatch({
      target: { kind: 'temp', name: '甲', isolation: 'worktree' },
      task: '写入',
      ...parentTurn(cid, '派一个', 'subagent'),
    })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('不在 git 仓库中')
    expect(listChildConversations(store, cid)).toHaveLength(0)
    expect(existsSync(join(configDir(), 'worktrees', plainWorkspaceId))).toBe(false)
  }, 30_000)

  test('交接不能交给在工作树中执行的子 agent：核对在建立工作树之前', async () => {
    const cid = parent(workspaceId)
    router = () => textTurn('不应执行')
    const res = await delegate(cid).dispatch({
      target: { kind: 'temp', name: '续作', isolation: 'worktree' },
      task: '继续实现',
      handoff: { mode: 'continuation', conclusions: ['接口已核对'] },
      ...parentTurn(cid, '交接', 'subagent'),
    })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('独立工作树')
    expect(listChildConversations(store, cid)).toHaveLength(0)
  }, 30_000)
})

describe('外部 CLI', () => {
  /** 外部 CLI 以工作树为当前目录启动；观察器按工作树记录它的写入，变更页按工作树给出路径。 */
  test('外部 CLI 在工作树中启动，写入不进入项目目录', async () => {
    const bin = await mkdtemp(join(tmpdir(), 'qy-wt-cli-'))
    await writeFile(join(bin, 'package.json'), JSON.stringify({ type: 'commonjs' }))
    await mkdir(join(bin, 'node_modules', 'fake-cli'), { recursive: true })
    const code = `require('node:fs').writeFileSync('cli.txt', 'cli\\n');
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
console.log(JSON.stringify({ type: 'turn.completed' }));`
    await writeFile(join(bin, 'node_modules', 'fake-cli', 'index.js'), code)
    await writeFile(join(bin, 'codex'), `#!/usr/bin/env node\n${code}\n`, { mode: 0o755 })
    await writeFile(
      join(bin, 'codex.cmd'),
      [
        '@ECHO off',
        'SET dp0=%~dp0',
        'SET "_prog=node"',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake-cli\\index.js" %*',
        '',
      ].join('\r\n'),
    )
    const env = { PATH: process.env.PATH, OPENAI_API_KEY: process.env.OPENAI_API_KEY }
    process.env.PATH = [bin, env.PATH].filter(Boolean).join(delimiter)
    process.env.OPENAI_API_KEY = 'sk-test'
    try {
      const cid = parent(workspaceId, 'full')
      const at = parentTurn(cid, '派给 CLI', 'subagent')
      const res = await delegate(cid).dispatch({
        target: { kind: 'cli', cli: 'codex', name: 'codex 节点', isolation: 'worktree' },
        task: '写一个文件',
        ...at,
      })
      expect(res).toMatchObject({ ok: true, kind: 'cli' })
      await until(() => receipts.length === 1, 'CLI 回执')
      const tree = getConversation(store, res.subagentId as ConversationId)!.worktree!
      expect(await readFile(join(tree.root, 'cli.txt'), 'utf8')).toBe('cli\n')
      expect(existsSync(join(repo, 'cli.txt'))).toBe(false)
      expect(receipts[0]!.content).toContain(
        `分支 ${worktreeBranch(res.subagentId as ConversationId)}`,
      )
      expect(receipts[0]!.content).toContain('cli.txt')
      const page = listConversationChangesPage(store, cid, { limit: 10 })
      expect(page.totals.paths).toEqual([join(tree.root, 'cli.txt')])
    } finally {
      process.env.PATH = env.PATH
      if (env.OPENAI_API_KEY === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = env.OPENAI_API_KEY
    }
  }, 60_000)
})

describe('工作树与改动统计', () => {
  test('项目位于仓库子目录时以工作树中的同一子目录为根；统计含已修改的跟踪文件与未跟踪的文件', async () => {
    await mkdir(join(repo, 'pkg'), { recursive: true })
    await writeFile(join(repo, 'pkg', 'mod.txt'), '模块\n')
    run(repo, 'add', '.')
    run(repo, 'commit', '-qm', 'pkg')
    const id = newConversationId()
    const tree = await createWorktree({
      projectRoot: join(repo, 'pkg'),
      workspaceId,
      id,
      config,
    })
    if ('error' in tree) throw new Error(tree.error)
    expect(relative(dirname(tree.root), tree.root)).toBe('pkg')
    expect(await text(join(tree.root, 'mod.txt'))).toBe('模块\n')
    expect(await worktreeReport(tree, config)).toContain('相对起点没有改动')

    await writeFile(join(tree.root, 'mod.txt'), '模块\n修改\n')
    await writeFile(join(tree.root, '新文件.txt'), '新\n')
    const report = await worktreeReport(tree, config)
    expect(report).toContain(
      `工作树 ${tree.root}，分支 ${worktreeBranch(id)}，起点 ${tree.base.slice(0, 12)}`,
    )
    expect(report).toMatch(/pkg\/mod\.txt \| 1 \+/)
    expect(report).toContain('1 file changed, 1 insertion(+)')
    // 中文文件名按原文列出，不是 git 缺省的八进制转义。
    expect(report).toContain('未跟踪的文件（1 个）：\npkg/新文件.txt')
  }, 30_000)

  test('仓库还没有提交时拒绝创建', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'qy-wt-empty-'))
    run(empty, 'init', '-q', '.')
    const got = await createWorktree({
      projectRoot: empty,
      workspaceId,
      id: newConversationId(),
      config,
    })
    expect(got).toEqual({ error: '项目的 git 仓库还没有任何提交，无法以 HEAD 为起点创建工作树' })
  }, 30_000)
})
