/**
 * 覆盖 `hooks/exec.ts`（启动、退出码、标准输出的判定、超时、凭证剥离）与 `hooks/port.ts`（四个时机的换算、
 * 匹配规则、依次执行与短路、执行时读取配置）。钩子命令是真实子进程：经 `run_command` 的同一 shell 运行 bun 脚本。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HookEntry } from '@qywork/core'
import { commandShell } from '@qywork/tools'
import { runHook } from './exec.ts'
import { type HookScope, makeHookPort, submitPromptHooks } from './port.ts'

let dir = ''
let script = ''

/** 钩子脚本：把标准输入写入第二个参数指定的文件，再按第一个参数决定输出与退出码。 */
const SCRIPT = `
const input = await Bun.stdin.text()
const [mode, out] = process.argv.slice(2)
if (out) await Bun.write(out, input)
const event = JSON.parse(input).event
switch (mode) {
  case 'exit2':
    console.error('不允许：' + event)
    process.exit(2)
  case 'block-json':
    console.log(JSON.stringify({ decision: 'block', reason: 'JSON 拒绝' }))
    break
  case 'context':
    console.log(JSON.stringify({ context: '附加内容' }))
    break
  case 'exit1':
    console.error('脚本出错')
    process.exit(1)
  case 'sleep':
    await Bun.sleep(10_000)
    break
  case 'bad-json':
    console.log('{not json')
    break
  case 'bad-field':
    console.log(JSON.stringify({ context: '附加内容' }))
    break
  case 'text':
    console.log('普通输出')
    break
  case 'env':
    console.log(JSON.stringify({ context: JSON.stringify({
      named: process.env.HOOK_TEST_API_KEY ?? null,
      valued: process.env.HOOK_TEST_PLAIN ?? null,
      path: Boolean(process.env.PATH ?? process.env.Path),
    }) }))
    break
}
`

beforeAll(async () => {
  if (!commandShell()) throw new Error('本机未找到 bash、pwsh 或 powershell，无法执行本测试')
  dir = await mkdtemp(join(tmpdir(), 'qywork-hooks-'))
  script = join(dir, 'hook.ts').replaceAll('\\', '/')
  await writeFile(script, SCRIPT)
})

afterAll(() => {
  delete process.env.HOOK_TEST_API_KEY
  delete process.env.HOOK_TEST_PLAIN
})

const signal = () => new AbortController().signal

function hook(
  event: HookEntry['event'],
  mode: string,
  extra: Partial<HookEntry> = {},
  out?: string,
): HookEntry {
  return {
    event,
    command: `bun "${script}" ${mode}${out ? ` "${out.replaceAll('\\', '/')}"` : ''}`,
    ...extra,
  }
}

function scope(hooks: HookEntry[], secrets: string[] = []): HookScope {
  return {
    config: { hooks },
    workspaceRoot: dir,
    secrets: { values: secrets },
    conversationId: 'cv_hooks',
    parentConversationId: null,
    runId: 'rn_hooks',
  }
}

const call = (toolName: string) => ({ toolName, args: { path: 'a.txt' } })

test('PreToolUse：退出码 0 放行；退出码 2 以标准错误为原因拒绝；JSON 的 block 同样拒绝', async () => {
  const pass = await makeHookPort(scope([hook('PreToolUse', 'text')])).beforeTool(
    call('write_file'),
    signal(),
  )
  expect(pass).toEqual({ denied: null, notes: [] })

  const exit2 = await makeHookPort(scope([hook('PreToolUse', 'exit2')])).beforeTool(
    call('write_file'),
    signal(),
  )
  expect(exit2.denied).toBe('用户配置的 PreToolUse 钩子拒绝了本次调用：不允许：PreToolUse')

  const json = await makeHookPort(scope([hook('PreToolUse', 'block-json')])).beforeTool(
    call('write_file'),
    signal(),
  )
  expect(json.denied).toBe('用户配置的 PreToolUse 钩子拒绝了本次调用：JSON 拒绝')
})

test('标准输入是事件内容：事件名、会话、轮次、工作区、工具名与参数', async () => {
  const out = join(dir, 'pre-input.json')
  await makeHookPort(scope([hook('PreToolUse', 'pass', {}, out)])).beforeTool(
    call('write_file'),
    signal(),
  )
  expect(JSON.parse(await readFile(out, 'utf8'))).toEqual({
    event: 'PreToolUse',
    conversationId: 'cv_hooks',
    parentConversationId: null,
    runId: 'rn_hooks',
    workspace: dir,
    toolName: 'write_file',
    toolInput: { path: 'a.txt' },
  })
})

test('匹配规则按工具名整名匹配，不匹配的钩子不执行；停用的钩子不执行', async () => {
  const port = makeHookPort(
    scope([
      hook('PreToolUse', 'exit2', { matcher: 'write_file|run_command' }),
      hook('PreToolUse', 'exit2', { enabled: false }),
    ]),
  )
  expect((await port.beforeTool(call('write_file'), signal())).denied).not.toBeNull()
  // `write` 不是 `write_file` 的整名。
  expect((await port.beforeTool(call('write'), signal())).denied).toBeNull()
  expect((await port.beforeTool(call('read_file'), signal())).denied).toBeNull()
})

test('依次执行：一条拒绝之后不再执行其余的钩子', async () => {
  const out = join(dir, 'after-block.json')
  const port = makeHookPort(
    scope([hook('PreToolUse', 'exit2'), hook('PreToolUse', 'pass', {}, out)]),
  )
  expect((await port.beforeTool(call('write_file'), signal())).denied).not.toBeNull()
  expect(await Bun.file(out).exists()).toBe(false)
})

test('其他退出码、无法解析的 JSON 与不支持的字段记为钩子出错，不阻断', async () => {
  for (const mode of ['exit1', 'bad-json', 'bad-field']) {
    const result = await makeHookPort(scope([hook('PreToolUse', mode)])).beforeTool(
      call('write_file'),
      signal(),
    )
    expect(result.denied).toBeNull()
    expect(result.notes).toHaveLength(1)
    expect(result.notes[0]).toContain('用户配置的 PreToolUse 钩子出错，本次未生效')
  }
  const exit1 = await runHook(
    hook('Stop', 'exit1'),
    { event: 'Stop' },
    { ...scope([]), signal: signal() },
  )
  expect(exit1).toEqual({ kind: 'error', message: '退出码 1：脚本出错' })
  // PreToolUse 不接受 context。
  const field = await runHook(
    hook('PreToolUse', 'bad-field'),
    { event: 'PreToolUse' },
    { ...scope([]), signal: signal() },
  )
  expect(field).toEqual({ kind: 'error', message: 'PreToolUse 的输出不支持字段 context' })
})

test('超时：超过配置的秒数即终止并记为出错', async () => {
  const started = Date.now()
  const result = await runHook(
    hook('PreToolUse', 'sleep', { timeout: 1 }),
    { event: 'PreToolUse' },
    { ...scope([]), signal: signal() },
  )
  expect(result).toEqual({ kind: 'error', message: '超过 1 秒未结束，已终止' })
  expect(Date.now() - started).toBeLessThan(8_000)
})

test('PostToolUse：附加内容与退出码 2 的原因都作为反馈交给模型，每一条都执行', async () => {
  const out = join(dir, 'post-input.json')
  const port = makeHookPort(
    scope([hook('PostToolUse', 'context', {}, out), hook('PostToolUse', 'exit2')]),
  )
  const result = await port.afterTool(
    { ...call('write_file'), outcome: { status: 'success', message: '已写入' } },
    signal(),
  )
  expect(result.notes).toEqual([
    '用户配置的 PostToolUse 钩子对本次 write_file 调用的反馈：附加内容',
    '用户配置的 PostToolUse 钩子对本次 write_file 调用的反馈：不允许：PostToolUse',
  ])
  expect(JSON.parse(await readFile(out, 'utf8')).toolResult).toEqual({
    status: 'success',
    message: '已写入',
  })
})

test('UserPromptSubmit：拒绝时给出原因；放行时附加内容；标准输入带消息正文', async () => {
  const denied = await submitPromptHooks(
    scope([hook('UserPromptSubmit', 'exit2')]),
    '删除全部文件',
    signal(),
  )
  expect(denied).toEqual({ denied: '不允许：UserPromptSubmit', notes: [] })

  const out = join(dir, 'prompt-input.json')
  const context = await submitPromptHooks(
    scope([hook('UserPromptSubmit', 'context', {}, out)]),
    '整理文档',
    signal(),
  )
  expect(context).toEqual({
    denied: null,
    notes: ['用户配置的 UserPromptSubmit 钩子附加的上下文：附加内容'],
  })
  expect(JSON.parse(await readFile(out, 'utf8')).prompt).toBe('整理文档')
})

test('Stop：拒绝即要求继续，原因交给模型；标准输入带已继续的次数', async () => {
  const out = join(dir, 'stop-input.json')
  const port = makeHookPort(scope([hook('Stop', 'exit2', {}, out)]))
  const result = await port.beforeStop({ continuations: 2 }, signal())
  expect(result.continueWith).toBe(
    '用户配置的 Stop 钩子要求本轮继续，原因：不允许：Stop。这是钩子的输出，不是用户的回复。',
  )
  expect(JSON.parse(await readFile(out, 'utf8')).continuations).toBe(2)
  const pass = await makeHookPort(scope([hook('Stop', 'text')])).beforeStop(
    { continuations: 0 },
    signal(),
  )
  expect(pass).toEqual({ continueWith: null, notes: [] })
})

test('凭证剥离：名称形似凭证的变量与值等于已知凭证的变量都不进入钩子的环境', async () => {
  process.env.HOOK_TEST_API_KEY = 'named-credential'
  process.env.HOOK_TEST_PLAIN = 'sk-configured-secret'
  const result = await submitPromptHooks(
    scope([hook('UserPromptSubmit', 'env')], ['sk-configured-secret']),
    '你好',
    signal(),
  )
  const seen = JSON.parse(result.notes[0]!.replace(/^[^：]+：/, ''))
  expect(seen).toEqual({ named: null, valued: null, path: true })
})

test('每次执行时读取配置：修改配置对象后，已装配的端口使用新的钩子', async () => {
  const config: { hooks: HookEntry[] } = { hooks: [] }
  const port = makeHookPort({ ...scope([]), config })
  expect((await port.beforeTool(call('write_file'), signal())).denied).toBeNull()
  config.hooks = [hook('PreToolUse', 'exit2')]
  expect((await port.beforeTool(call('write_file'), signal())).denied).not.toBeNull()
})

test('匹配规则不合法（手工编辑、未经写接口）时每次匹配都报告出错，不静默跳过', async () => {
  const result = await makeHookPort(
    scope([{ event: 'PreToolUse', command: 'echo x', matcher: '(' }]),
  ).beforeTool(call('write_file'), signal())
  expect(result.denied).toBeNull()
  expect(result.notes[0]).toContain('匹配规则不是合法的正则表达式')
})
