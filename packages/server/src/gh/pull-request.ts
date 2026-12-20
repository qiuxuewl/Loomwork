/**
 * 当前分支的 PR 与检查状态、创建 PR：经本机的 GitHub CLI（gh）。只在 Git 面板打开或用户刷新时读取，不轮询。
 *
 * gh 以 `gitEnv` 的环境启动：它为确定仓库与分支执行 git，钩子与配置项可由模型写入。剥离后的环境保留家目录、
 * `APPDATA`、`XDG_CONFIG_HOME` 与 `GH_CONFIG_DIR`，gh 可读取 `gh auth login` 保存在系统凭据管理器或配置目录的
 * `hosts.yml` 中的登录信息；`GH_TOKEN`、`GITHUB_TOKEN` 的名称形似凭证而被剥离，只经这两个变量登录时
 * `gh auth status` 失败，PR 一栏不显示，把变量名加入配置的 `envAllowList` 后可用。
 */

import type { QyConfig } from '@qywork/runtime'
import {
  currentBranch,
  git,
  gitEnv,
  originDefaultBranch,
  type RunResult,
  runProgram,
} from '../git.ts'

/** 以给定参数执行 gh。测试注入替代实现，不访问 GitHub。 */
export type GhRun = (args: string[], cwd: string) => Promise<RunResult>

/** 本机的 gh。关闭交互询问与更新检查：没有终端可以回答，更新检查多一次网络请求。 */
export function ghRunner(config: QyConfig): GhRun {
  const env = {
    ...gitEnv(config),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
    GIT_TERMINAL_PROMPT: '0',
  }
  return (args, cwd) => runProgram(['gh', ...args], cwd, env, { timeoutMs: 60_000 })
}

/** 检查的结果，分档与 `gh pr checks` 相同。 */
export type CheckState = 'pass' | 'fail' | 'pending' | 'skipped' | 'cancelled'

export interface PullRequestCheck {
  name: string
  state: CheckState
  /** 检查详情页；状态上报未提供地址时为 null。 */
  url: string | null
}

export interface PullRequest {
  number: number
  title: string
  url: string
  state: 'open' | 'closed' | 'merged'
  checks: PullRequestCheck[]
}

/**
 * PR 一栏的数据。`available: false`：仓库没有远程、未安装 gh 或未登录（`gh auth status` 退出码不为 0），界面不显示该栏。
 * `canCreate`：当前分支没有 PR，且不是 origin 的默认分支（默认分支上 `gh pr create` 必然失败）。
 */
export type PullRequestState =
  | { available: false }
  | { available: true; pr: PullRequest | null; canCreate: boolean }
  | { available: true; error: string }

/**
 * gh 对「当前分支没有 PR」的报告。gh 不提供本地化的输出，也没有区分该情况的退出码，只能按文字识别；
 * 无法识别时按其他错误原样显示，不会误报为没有 PR。
 */
const NO_PULL_REQUEST = /no pull requests found/i

const CHECK_STATES: Readonly<Record<string, CheckState>> = {
  SUCCESS: 'pass',
  NEUTRAL: 'skipped',
  SKIPPED: 'skipped',
  FAILURE: 'fail',
  ERROR: 'fail',
  TIMED_OUT: 'fail',
  ACTION_REQUIRED: 'fail',
  STARTUP_FAILURE: 'fail',
  CANCELLED: 'cancelled',
}

/**
 * `statusCheckRollup` 中的一项。GitHub Actions 等检查（`CheckRun`）完成前取 `status`、完成后取 `conclusion`；
 * 提交状态上报（`StatusContext`）取 `state`。表中没有的取值（排队、运行中、等待）都是 `pending`。
 */
function checkOf(item: Record<string, unknown>): PullRequestCheck {
  const text = (v: unknown) => (typeof v === 'string' ? v : '')
  const status = item.__typename === 'StatusContext'
  const raw = status
    ? text(item.state)
    : item.status === 'COMPLETED'
      ? text(item.conclusion)
      : text(item.status)
  const url = text(status ? item.targetUrl : item.detailsUrl)
  return {
    name: text(status ? item.context : item.name),
    state: CHECK_STATES[raw] ?? 'pending',
    url: url || null,
  }
}

function pullRequestOf(json: string): PullRequest {
  const raw: unknown = JSON.parse(json)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('unexpected gh pr view payload')
  }
  const obj = raw as Record<string, unknown>
  const state = String(obj.state).toLowerCase()
  return {
    number: Number(obj.number),
    title: String(obj.title ?? ''),
    url: String(obj.url ?? ''),
    state: state === 'merged' || state === 'closed' ? state : 'open',
    checks: Array.isArray(obj.statusCheckRollup)
      ? obj.statusCheckRollup
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
          .map(checkOf)
      : [],
  }
}

/** 当前分支的 PR 与检查状态（`gh pr view`），见 `PullRequestState`。 */
export async function pullRequestState(
  cwd: string,
  config: QyConfig,
  run: GhRun = ghRunner(config),
): Promise<PullRequestState> {
  // 没有远程的仓库不可能有 PR：不判定时 gh 以「no git remotes found」失败，界面显示一条错误而不是隐藏该栏。
  const remotes = await git(cwd, ['remote'], config)
  if (!remotes.ok || remotes.out.trim() === '') return { available: false }
  if ((await run(['auth', 'status'], cwd)).code !== 0) return { available: false }
  const view = await run(['pr', 'view', '--json', 'number,url,state,title,statusCheckRollup'], cwd)
  if (view.code === 0) {
    try {
      return { available: true, pr: pullRequestOf(view.out), canCreate: false }
    } catch {
      return { available: true, error: 'gh 返回的 PR 信息无法解析' }
    }
  }
  if (!NO_PULL_REQUEST.test(view.err)) {
    return { available: true, error: view.err.trim() || `gh 以退出码 ${view.code} 结束` }
  }
  const [branch, base] = await Promise.all([
    currentBranch(cwd, config),
    originDefaultBranch(cwd, config),
  ])
  return { available: true, pr: null, canCreate: branch !== null && branch !== base }
}

/**
 * 为当前分支创建 PR，返回其地址。标题为空时由 gh 按提交生成标题与正文（`--fill`）；
 * 给出标题时正文可为空（非交互方式下 gh 要求同时给出两者）。失败时原样返回 gh 的输出。
 */
export async function createPullRequest(
  cwd: string,
  input: { title: string; body: string },
  run: GhRun,
): Promise<{ ok: true; url: string } | { ok: false; message: string }> {
  const args = input.title
    ? ['pr', 'create', '--title', input.title, '--body', input.body]
    : ['pr', 'create', '--fill']
  const r = await run(args, cwd)
  const url = r.out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .findLast((l) => /^https?:\/\//.test(l))
  if (r.code === 0 && url) return { ok: true, url }
  return {
    ok: false,
    message:
      [r.err, r.out]
        .map((s) => s.trim())
        .filter(Boolean)
        .join('\n') || `gh 以退出码 ${r.code} 结束`,
  }
}
