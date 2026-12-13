/**
 * 执行一条钩子命令：事件内容以 JSON 经标准输入传入，按退出码与标准输出给出结论，每次执行写一行日志。
 *
 * 启动与等待复用 `run_command` 的两个唯一入口（`spawnGuarded` / `collectProcess`），shell 的选择同为 `commandShell`，
 * 环境同为 `scrubbedEnv`：不另写一套启动逻辑，Windows 与 POSIX 上命令的执行方式与 `run_command` 相同。
 *
 * 不使用沙箱（`policy: null`）：命令由用户写入全局配置，不是模型生成；限制写入位置会使写入家目录日志等
 * 正当的钩子无法执行。模型在 `auto` 下不能写入全局配置（凭证文件判定与家目录写入判定），`full` 下本已不设边界。
 */

import {
  HOOK_TIMEOUT_DEFAULT,
  type HookEntry,
  type HookEvent,
  log,
  matcherProblem,
  TOOL_HOOK_EVENTS,
} from '@qywork/core'
import {
  collectProcess,
  commandShell,
  redactSecrets,
  scrubbedEnv,
  spawnGuarded,
} from '@qywork/tools'

/** 每条输出流读取的字符上限：钩子的输出交给模型或写入日志，超出部分不读取。 */
const OUTPUT_LIMIT_CHARS = 16 * 1024
/** 出错时日志与执行事实中保留的标准错误末尾字符数。 */
const STDERR_TAIL_CHARS = 500

/**
 * 一次执行的结论。`pass` 表示放行，`context` 是要交给模型的附加内容（只有 PostToolUse 与 UserPromptSubmit 接受）；
 * `block` 表示拒绝（退出码 2 或 `"decision": "block"`）；`error` 表示钩子出错，不阻断。
 */
export type HookResult =
  | { kind: 'pass'; context: string | null }
  | { kind: 'block'; reason: string }
  | { kind: 'error'; message: string }

/** 执行所需的环境：工作目录、凭证清单与中止信号。 */
export interface HookExecEnv {
  workspaceRoot: string
  /** 已知凭证明文（`collectSecrets`）：子进程环境按它剥离，输出按它屏蔽。 */
  secrets: { values: string[] }
  envAllowList?: string[]
  signal: AbortSignal
}

/** 只有这两个时机接受 `context`：其余时机没有可附加的位置。 */
const CONTEXT_EVENTS: readonly HookEvent[] = ['PostToolUse', 'UserPromptSubmit']

export async function runHook(
  entry: HookEntry,
  input: Record<string, unknown>,
  env: HookExecEnv,
): Promise<HookResult> {
  const started = Date.now()
  const result = await execute(entry, input, env)
  const fields = {
    event: entry.event,
    command: entry.command,
    ...(TOOL_HOOK_EVENTS.includes(entry.event) ? { tool: input.toolName } : {}),
    durationMs: Date.now() - started,
    result: result.kind,
    ...(result.kind === 'block' ? { reason: result.reason } : {}),
    ...(result.kind === 'error' ? { error: result.message } : {}),
  }
  if (result.kind === 'error') log.warn('hooks', `${entry.event} 钩子出错`, fields)
  else log.info('hooks', `${entry.event} 钩子已执行`, fields)
  return result
}

async function execute(
  entry: HookEntry,
  input: Record<string, unknown>,
  env: HookExecEnv,
): Promise<HookResult> {
  const error = (message: string): HookResult => ({ kind: 'error', message })
  if (entry.matcher) {
    const why = matcherProblem(entry.matcher)
    if (why) return error(`匹配规则不是合法的正则表达式：${why}`)
  }
  const shell = commandShell()
  if (!shell) return error('没有可用的 shell（bash / pwsh / powershell 均未找到）')
  const timeout = entry.timeout ?? HOOK_TIMEOUT_DEFAULT

  let spawned: Awaited<ReturnType<typeof spawnGuarded>>
  try {
    spawned = await spawnGuarded({
      shell,
      command: entry.command,
      cwd: env.workspaceRoot,
      env: scrubbedEnv(env),
      policy: null,
      input: true,
    })
  } catch (err) {
    return error(`无法启动：${err instanceof Error ? err.message : String(err)}`)
  }
  spawned.input?.write(new TextEncoder().encode(JSON.stringify(input)))
  spawned.input?.end()

  const got = await collectProcess(spawned.proc, {
    timeoutMs: timeout * 1000,
    signal: env.signal,
    maxChars: OUTPUT_LIMIT_CHARS,
  })
  if (got.timedOut) return error(`超过 ${timeout} 秒未结束，已终止`)
  if (env.signal.aborted) return error('本轮已停止，钩子已终止')
  // 钩子可以读取任意文件，输出中出现的凭证明文在交给模型与写入日志之前屏蔽。
  const stdout = redactSecrets(got.stdout, env.secrets).trim()
  const stderr = redactSecrets(got.stderr, env.secrets).trim()
  if (got.exitCode === 2) return { kind: 'block', reason: stderr || '钩子未给出原因' }
  if (got.exitCode !== 0) {
    const tail = stderr.length > STDERR_TAIL_CHARS ? `…${stderr.slice(-STDERR_TAIL_CHARS)}` : stderr
    return error(`退出码 ${got.exitCode}${tail ? `：${tail}` : ''}`)
  }
  return decisionOf(entry.event, stdout)
}

/**
 * 退出码 0 时按标准输出判定。不是以 `{` 开头的输出按普通输出处理，即放行：脚本打印的说明文字不应改变结论。
 * 以 `{` 开头而无法解析、或含不支持的字段时记为出错：写错的决定不应静默按放行处理。
 */
function decisionOf(event: HookEvent, stdout: string): HookResult {
  if (!stdout.startsWith('{')) return { kind: 'pass', context: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (err) {
    return {
      kind: 'error',
      message: `标准输出不是合法的 JSON：${err instanceof Error ? err.message : String(err)}`,
    }
  }
  const out = parsed as Record<string, unknown>
  const allowed = CONTEXT_EVENTS.includes(event)
    ? ['decision', 'reason', 'context']
    : ['decision', 'reason']
  const unknown = Object.keys(out).filter((key) => !allowed.includes(key))
  if (unknown.length) {
    return { kind: 'error', message: `${event} 的输出不支持字段 ${unknown.join('、')}` }
  }
  if (out.decision !== undefined && out.decision !== 'allow' && out.decision !== 'block') {
    return { kind: 'error', message: 'decision 必须是 allow 或 block' }
  }
  for (const key of ['reason', 'context'] as const) {
    if (out[key] !== undefined && typeof out[key] !== 'string') {
      return { kind: 'error', message: `${key} 必须是字符串` }
    }
  }
  if (out.decision === 'block') {
    return { kind: 'block', reason: (out.reason as string | undefined)?.trim() || '钩子未给出原因' }
  }
  const context = (out.context as string | undefined)?.trim()
  return { kind: 'pass', context: context || null }
}
