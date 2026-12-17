/**
 * 服务端对 git 的调用：输入框上方的分支标签（当前分支、本地分支、切换分支）与 Git 面板
 * （未提交的改动、单个文件的差异、提交、推送）。
 *
 * 分支标签只读取分支名：它随 `.git/HEAD` 的变化与每次切换项目刷新，不承担 `git status` 的开销。
 * Git 面板的数据只在面板打开或用户刷新时读取，权威是仓库本身，本进程不保存副本。
 * 「该会话修改了哪些文件」不由此处回答，而由 step 账本回答（`apps/web` 的 `ChangeRecord`）：
 * 工作区相对 HEAD 的差异中混有编辑器中的修改与其他会话的修改。
 *
 * 直接以子进程调用 `git`，不使用 isomorphic-git：git 本身才是权威实现，
 * 任何 JS 重新实现在 worktree、submodule、稀疏检出、LFS、hooks 上都会存在差异。
 *
 * 加 `--no-optional-locks`：读取状态时不能占用 index.lock，否则用户在终端中执行 `git commit` 会随机失败。
 */

import { collectSecrets, type QyConfig } from '@qywork/runtime'
import { collectProcess, scrubbedEnv, spawnGuarded } from '@qywork/tools'

/**
 * 本进程启动 git 所用的环境：与 `run_command` 相同的凭证剥离。`git switch` 执行仓库中的钩子，
 * `.git/` 可由模型写入；不剥离时钩子能读取 `run_command` 无法读取的凭证。
 * 工作区观察器的 git（`openChangeWindow` 的 `env`）同样使用这份环境。
 */
export function gitEnv(config: QyConfig): Record<string, string> {
  return scrubbedEnv({
    secrets: collectSecrets(config),
    ...(config.envAllowList ? { envAllowList: config.envAllowList } : {}),
  })
}

/** `runProgram` 的选项。 */
export interface RunOptions {
  /** 超时（毫秒），到期时终止整个进程树。缺省 15 秒。 */
  timeoutMs?: number
  /** 标准输出的字符上限，达到时停止读取，进程随之以非零退出码结束。 */
  maxChars?: number
  /** 写入标准输入的内容，写完即关闭输入。缺省不开启标准输入。 */
  input?: string
}

export interface RunResult {
  /** 退出码；程序未能启动（本机未安装）时为 null。 */
  code: number | null
  out: string
  err: string
}

/**
 * 启动 git 或 gh 并等待退出。`env` 由调用方给出，必须以 `gitEnv` 为基础：两者执行的钩子与配置项可由模型写入。
 * gh 经同一处启动（`gh/pull-request.ts`）。
 */
export async function runProgram(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  opts: RunOptions = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 15_000
  // Windows 创建进程本身可能阻塞数秒。复用 serve 在监听端口前创建的 runner，
  // 避免 Git 探测阻塞就绪回执与 HTTP；同时避免 Git 子进程继承服务端监听句柄。
  let spawned: Awaited<ReturnType<typeof spawnGuarded>>
  try {
    spawned = await spawnGuarded({
      argv,
      cwd,
      policy: null,
      env,
      ...(opts.input === undefined ? {} : { input: true }),
    })
  } catch (e) {
    /*
     * **本机未安装该程序。**
     *
     * 创建进程时未找到可执行文件会抛出错误（runner 会转交该错误），而广播分支名的几处都是
     * `void publishGitState(...)` 形式的浮动 promise：不捕获时，在没有 git 的机器上
     * 每次广播都产生一个未捕获的拒绝，启动时即输出大量调用栈。实测（把 PATH 裁剪到只剩
     * System32 后启动一次服务）得到的正是这一形状。
     *
     * 在这里处理而不是在调用方加 `.catch`：后者是在下游掩盖症状，而「程序能否运行」
     * 本就属于该函数的返回类型（`code: null`），调用方已经处理。
     * 因此「未安装 git」与「不是仓库」经由同一条路径：分支标签与 Git 面板入口不显示，其余功能正常。
     * 未安装 git 的说明由 `api/host.ts` 的环境清单负责；gh 不在该清单中，未安装时 Git 面板不显示 PR 一栏。
     */
    return { code: null, out: '', err: e instanceof Error ? e.message : String(e) }
  }
  if (opts.input !== undefined) {
    spawned.input?.write(new TextEncoder().encode(opts.input))
    spawned.input?.end()
  }
  // 等待与收尾经由同一处统一处理：完成判据是进程退出而不是管道 EOF，超时时**终止整个进程树**。
  // `switch` 执行的钩子与开启 `core.fsmonitor` 后留下的常驻守护进程都可能继承管道。
  const got = await collectProcess(spawned.proc, {
    timeoutMs,
    ...(opts.maxChars === undefined ? {} : { maxChars: opts.maxChars }),
  })
  const err = got.timedOut
    ? `${got.stderr.trim()}\n执行超过 ${timeoutMs / 1000} 秒，已终止`.trim()
    : got.stderr
  return { code: got.exitCode, out: got.stdout, err }
}

/** 以本进程的 git 环境（`gitEnv`）执行一条 git 命令。子 agent 的工作树（`worktree/worktree.ts`）同样经此执行。 */
export async function git(
  cwd: string,
  args: string[],
  config: QyConfig,
  opts: RunOptions = {},
): Promise<RunResult & { ok: boolean }> {
  const r = await runProgram(
    ['git', '--no-optional-locks', ...args],
    cwd,
    { ...gitEnv(config), GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    opts,
  )
  return { ...r, ok: r.code === 0 }
}

/**
 * 当前分支名。不是仓库、未安装 git、detached HEAD 时都返回 null。
 *
 * 使用 `--show-current` 而不是 `rev-parse --abbrev-ref HEAD`：后者在 detached 时
 * 返回字符串 `HEAD`，会被当作名为 HEAD 的分支显示。
 * **detached 返回 null 是有意设计**：该状态下没有分支名可显示，而在输入框上方显示
 * 「(detached)」并不能让用户执行任何操作。
 */
export async function currentBranch(cwd: string, config: QyConfig): Promise<string | null> {
  const r = await git(cwd, ['branch', '--show-current'], config)
  if (!r.ok) return null
  const name = r.out.trim()
  return name || null
}

/**
 * 该工作树自身的 git 目录（绝对路径），`HEAD` 位于其中。不是仓库、未安装 git 时都返回 null。
 *
 * 不要拼接 `<root>/.git`：链接工作树与子模块中的 `.git` 是一个内容为 `gitdir: …` 的文件，
 * 项目位于仓库子目录时 `<root>/.git` 不存在。
 */
export async function gitDir(cwd: string, config: QyConfig): Promise<string | null> {
  const r = await git(cwd, ['rev-parse', '--absolute-git-dir'], config)
  if (!r.ok) return null
  return r.out.trim() || null
}

/** 本地分支。**只有名称与是否为当前分支**：界面上不需要其他字段。 */
export interface Branch {
  name: string
  current: boolean
}

/** 本地分支清单，不含远程分支：切换到远程分支需要先创建本地跟踪分支，不属于本函数的范围。 */
export async function branches(cwd: string, config: QyConfig): Promise<Branch[]> {
  const r = await git(
    cwd,
    ['for-each-ref', '--format=%(HEAD)%09%(refname:short)', 'refs/heads'],
    config,
  )
  if (!r.ok) return []
  const out: Branch[] = []
  for (const line of r.out.split('\n')) {
    const [head, name] = line.split('\t')
    if (!name) continue
    out.push({ name, current: head === '*' })
  }
  return out
}

/**
 * 切换到另一条本地分支。
 *
 * **先在清单中核对名称再执行。** `name` 来自 HTTP，最终作为独立的 argv 传给 git；
 * 这不是 shell 注入（`git()` 接收的是数组），但 git 会把以 `-` 开头的值解析为选项，
 * 例如 `--output=<path>` 能让 git 向任意路径写入文件。按清单核对比按字符集
 * 校验更严格：只能切换到当前实际存在的本地分支。
 *
 * 使用 `switch` 而不是 `checkout`：后者的参数既可以是分支也可以是路径，
 * 一个恰好与分支同名的文件会使它还原文件而不是切换分支。
 *
 * **失败时必须带回「哪些文件阻止了切换」**（`refusal`）：那是用户唯一能处理的地方，
 * 压缩为一句「切换失败」等于删除线索。
 */
export async function switchTo(
  cwd: string,
  name: string,
  config: QyConfig,
): Promise<{ ok: boolean; message: string }> {
  if (!(await branches(cwd, config)).some((b) => b.name === name)) {
    return { ok: false, message: `本地分支不存在：${name}` }
  }
  const r = await git(cwd, ['switch', name], config)
  return r.ok ? { ok: true, message: '' } : { ok: false, message: refusal(r.err) }
}

/**
 * 把 git 拒绝切换时的输出转换为一句中文。
 *
 * **能够识别是因为 `git()` 固定了 `LC_ALL=C`**，输出始终是这两种英文形状；去掉该环境变量后，
 * 此处的输入全部按原样返回：结果不会出错，只是不再转换。
 *
 * **无法识别时原样返回英文。** 自行构造一句「切换失败」等于删除用户唯一的线索：
 * git 在这里报告的是「哪些文件阻止了切换」，那正是用户需要处理的地方。
 */
function refusal(stderr: string): string {
  const raw = stderr.trim()
  // 被列出的文件是带缩进的行；git 使用制表符缩进。
  const files = raw
    .split('\n')
    .filter((l) => l.startsWith('\t'))
    .map((l) => l.trim())
  if (files.length === 0) return raw || '切换失败'
  const list =
    files.length > 3
      ? `${files.slice(0, 3).join('、')} 等 ${files.length} 个文件`
      : files.join('、')

  if (raw.includes('local changes to the following files')) {
    return `${list} 有未提交的改动，请先提交再切换`
  }
  if (raw.includes('untracked working tree files')) {
    return `${list} 未被跟踪，请先移除再切换`
  }
  return raw
}

/** 未提交改动的类别。`renamed` 只来自已暂存的重命名：未暂存的移动是一个删除加一个未跟踪的文件。 */
export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'

/** 一个有未提交改动的文件。 */
export interface ChangedFile {
  /** 相对仓库根目录的路径，`/` 分隔。项目位于仓库子目录时同样相对仓库根目录：`git status` 列出整个仓库。 */
  path: string
  /** 重命名前的路径，只有 `renamed` 有。 */
  from?: string
  kind: ChangeKind
  /**
   * 工作区中有未暂存的内容，提交前须 `git add`。已暂存的删除与重命名的原路径不能 `git add`：
   * 路径在工作区与暂存区中都已不存在，git 以「路径不匹配任何文件」失败。
   */
  unstaged: boolean
}

/** 一次 `git status` 的结果。差异、提交与推送都按它核对入参，不采用界面传入的状态。 */
export interface WorkingTree {
  /** 仓库根目录。路径都相对于它，接受路径的命令在此目录中执行。 */
  top: string
  /** 当前分支；detached HEAD 时为 null。 */
  branch: string | null
  /** HEAD 尚无提交（新建的仓库）。 */
  unborn: boolean
  /** 上游分支（`origin/main` 的形式）；未设置时为 null。 */
  upstream: string | null
  /** 领先上游的提交数；没有上游、或上游在远程仓库中已不存在时为 null。 */
  ahead: number | null
  /** 有名为 origin 的远程仓库：没有上游时推送到它。 */
  origin: boolean
  files: ChangedFile[]
}

/** 单个文件差异的字符上限。新增的大文件会以全部内容进入一次响应，超过上限时截断。 */
export const MAX_DIFF_CHARS = 200_000

/** 提交的超时：提交钩子（格式化、lint、测试）可能运行数分钟。 */
const COMMIT_TIMEOUT_MS = 10 * 60_000
/** 推送的超时：耗时随传输量与网络增长，pre-push 钩子同样计入。 */
const PUSH_TIMEOUT_MS = 30 * 60_000

/**
 * 工作区的未提交改动、当前分支与上游。不是仓库、未安装 git 时返回 null。
 *
 * 未跟踪的文件逐个列出（`--untracked-files=all`），不折叠为目录：差异与勾选提交都以文件为单位。
 */
export async function workingTree(cwd: string, config: QyConfig): Promise<WorkingTree | null> {
  const top = await git(cwd, ['rev-parse', '--show-toplevel'], config)
  if (!top.ok) return null
  const root = top.out.trim()
  const [status, remotes] = await Promise.all([
    git(root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all'], config, {
      timeoutMs: 60_000,
    }),
    git(root, ['remote'], config),
  ])
  if (!status.ok) return null
  return {
    top: root,
    origin: remotes.out.split(/\r?\n/).includes('origin'),
    ...parseStatus(status.out),
  }
}

/**
 * 解析 `git status --porcelain=v2 -z --branch`。各类记录的字段数固定，路径是其后的全部内容（可含空格，`-z` 下不加引号）；
 * 重命名记录的原路径是下一条以 NUL 分隔的记录。
 */
function parseStatus(out: string): Omit<WorkingTree, 'top' | 'origin'> {
  const tree: Omit<WorkingTree, 'top' | 'origin'> = {
    branch: null,
    unborn: false,
    upstream: null,
    ahead: null,
    files: [],
  }
  const records = out.split('\0')
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i] ?? ''
    const fields = record.split(' ')
    const xy = fields[1] ?? '..'
    if (record.startsWith('# branch.oid ')) tree.unborn = fields[2] === '(initial)'
    else if (record.startsWith('# branch.head ')) {
      tree.branch = fields[2] === '(detached)' ? null : (fields[2] ?? null)
    } else if (record.startsWith('# branch.upstream ')) tree.upstream = fields[2] ?? null
    else if (record.startsWith('# branch.ab ')) tree.ahead = Number((fields[2] ?? '+0').slice(1))
    else if (fields[0] === '1') {
      tree.files.push({
        path: fields.slice(8).join(' '),
        kind: ordinaryKind(xy),
        unstaged: xy[1] !== '.',
      })
    } else if (fields[0] === '2') {
      i += 1
      tree.files.push({
        path: fields.slice(9).join(' '),
        from: records[i] ?? '',
        kind: 'renamed',
        unstaged: xy[1] !== '.',
      })
    } else if (fields[0] === 'u') {
      tree.files.push({ path: fields.slice(10).join(' '), kind: 'conflicted', unstaged: true })
    } else if (fields[0] === '?') {
      tree.files.push({ path: record.slice(2), kind: 'untracked', unstaged: true })
    }
  }
  return tree
}

/** 普通改动记录的类别，按暂存区（X）与工作区（Y）两列的状态码判定。 */
function ordinaryKind(xy: string): ChangeKind {
  if (xy[0] === 'A' && xy[1] !== 'D') return 'added'
  if (xy.includes('D')) return 'deleted'
  return 'modified'
}

/** 推送的参数：有上游时 `git push`，没有上游而有 origin 时推送当前分支并设为上游。无法推送时为 null。 */
export function pushArgs(tree: WorkingTree): string[] | null {
  if (tree.branch === null) return null
  if (tree.upstream !== null) return ['push']
  return tree.origin ? ['push', '-u', 'origin', tree.branch] : null
}

/** 失败时交给界面的文字：git 的输出原样返回。提交钩子与「没有可提交的内容」写在标准输出中。 */
function failure(r: RunResult): string {
  return (
    [r.err, r.out]
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n') || `git 以退出码 ${r.code} 结束`
  )
}

export type GitOutcome = { ok: true } | { ok: false; message: string }

/**
 * 按路径取出 `tree` 中的文件。任一路径没有未提交的改动时返回该路径：界面的清单已过期。
 *
 * 路径来自 HTTP，必须先在清单中核对再交给 git，理由同 `switchTo`。
 */
export function pickFiles(
  tree: WorkingTree,
  paths: readonly string[],
): { files: ChangedFile[] } | { missing: string } {
  const byPath = new Map(tree.files.map((f) => [f.path, f]))
  const files: ChangedFile[] = []
  for (const path of paths) {
    const file = byPath.get(path)
    if (!file) return { missing: path }
    files.push(file)
  }
  return { files }
}

/**
 * 单个文件相对 HEAD 的差异，含已暂存与未暂存的改动。未跟踪的文件与尚无提交的仓库中的文件与空文件比较，
 * 显示全部内容（`--no-index`，以退出码 1 表示两侧不同）。
 *
 * `--no-ext-diff`：界面按统一差异格式逐行着色，配置的外部差异程序输出其他格式。
 */
export async function fileDiff(
  tree: WorkingTree,
  file: ChangedFile,
  config: QyConfig,
): Promise<{ ok: true; diff: string; truncated: boolean } | { ok: false; message: string }> {
  const whole = file.kind === 'untracked' || tree.unborn
  const args = whole
    ? ['diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', file.path]
    : [
        '--literal-pathspecs',
        'diff',
        '--no-color',
        '--no-ext-diff',
        '-M',
        'HEAD',
        '--',
        file.path,
        ...(file.from === undefined ? [] : [file.from]),
      ]
  const r = await git(tree.top, args, config, { timeoutMs: 60_000, maxChars: MAX_DIFF_CHARS })
  // 达到上限时读取被取消，git 随之以非零退出码结束，先按截断处理。
  if (r.out.length >= MAX_DIFF_CHARS) {
    return { ok: true, diff: r.out.slice(0, MAX_DIFF_CHARS), truncated: true }
  }
  if (r.code === 0 || (whole && r.code === 1)) return { ok: true, diff: r.out, truncated: false }
  return { ok: false, message: failure(r) }
}

/**
 * 提交 `files`，且只提交它们：其他已暂存的内容保持暂存、不进入本次提交（`--only`）。
 * 先 `git add` 其中有未暂存内容的文件，再以同一组路径提交；重命名的原路径一并列出，否则提交中只有新路径。
 *
 * 路径经标准输入以 NUL 分隔传入（`--pathspec-from-file`），不放在命令行上：Windows 的命令行长度上限约 32K 字符，
 * 勾选数千个未跟踪的文件时会超过。`--literal-pathspecs`：文件名中的 `*`、`:` 按字面匹配，不作为通配符或 pathspec 前缀。
 * 合并进行中时 git 拒绝按路径提交，原样返回该错误。
 */
export async function commit(
  tree: WorkingTree,
  message: string,
  files: readonly ChangedFile[],
  config: QyConfig,
): Promise<GitOutcome> {
  const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul']
  const unstaged = files.filter((f) => f.unstaged).map((f) => f.path)
  if (unstaged.length > 0) {
    const r = await git(tree.top, ['--literal-pathspecs', 'add', ...fromStdin], config, {
      timeoutMs: 60_000,
      input: unstaged.join('\0'),
    })
    if (!r.ok) return { ok: false, message: failure(r) }
  }
  const paths = files.flatMap((f) => (f.from === undefined ? [f.path] : [f.path, f.from]))
  const r = await git(
    tree.top,
    ['--literal-pathspecs', 'commit', '--only', '-m', message, ...fromStdin],
    config,
    { timeoutMs: COMMIT_TIMEOUT_MS, input: paths.join('\0') },
  )
  return r.ok ? { ok: true } : { ok: false, message: failure(r) }
}

/** 推送当前分支（`pushArgs`）。失败时原样返回 git 的输出：被拒绝的原因与需要的操作都写在其中。 */
export async function push(tree: WorkingTree, config: QyConfig): Promise<GitOutcome> {
  const args = pushArgs(tree)
  if (!args) return { ok: false, message: '当前分支没有可推送的远程仓库' }
  const r = await git(tree.top, args, config, { timeoutMs: PUSH_TIMEOUT_MS })
  return r.ok ? { ok: true } : { ok: false, message: failure(r) }
}

/** origin 的默认分支（`refs/remotes/origin/HEAD` 指向的分支）；克隆以外的方式建立的仓库通常没有记录，返回 null。 */
export async function originDefaultBranch(cwd: string, config: QyConfig): Promise<string | null> {
  const r = await git(
    cwd,
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    config,
  )
  const ref = r.ok ? r.out.trim() : ''
  return ref.startsWith('origin/') ? ref.slice('origin/'.length) : null
}
