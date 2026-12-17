/**
 * 覆盖 `git.ts`。
 *
 * 分支标签：detached HEAD 返回 null 而不是名为 HEAD 的分支，本机未安装 git 时的返回形状，
 * 以及 git 子进程使用与 `run_command` 相同的凭证剥离。
 * Git 面板：`workingTree` 的状态解析（路径相对仓库根目录、已暂存的重命名与删除、未跟踪的文件逐个列出）、
 * `fileDiff`（新文件显示全部内容、截断）、`commit` 只提交勾选的文件、`push` 推送到本地的裸仓库与被拒绝时的输出。
 * 其余行为由 git 自身保证，无需在此重复验证。
 */

import { describe, expect, mock, test } from 'bun:test'
import { chmodSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as agent from '@qywork/agent'
import type { QyConfig } from '@qywork/runtime'
import { setCommandRunner, startCommandRunner } from '@qywork/tools'
import {
  branches,
  commit,
  currentBranch,
  fileDiff,
  gitDir,
  MAX_DIFF_CHARS,
  pickFiles,
  push,
  pushArgs,
  switchTo,
  type WorkingTree,
  workingTree,
} from './git.ts'

// git 子进程的 PATH 取自 `currentEnv`，Windows 上它同时读取注册表中的 `Path`，只修改 `process.env.PATH` 时仍能找到 git。
// 本文件中 `currentEnv` 只取 `process.env`，未安装 git 的状态由 PATH 指向空目录构造。
mock.module('@qywork/agent', () => ({ ...agent, currentEnv: () => ({ ...process.env }) }))

const CONFIG: QyConfig = { providers: {} }

async function repoWithCommit(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qy-git-'))
  const run = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: dir })
  run('init', '-q', '-b', 'main', '.')
  run('config', 'user.email', 't@t')
  run('config', 'user.name', 't')
  await Bun.write(join(dir, 'a.txt'), 'x')
  run('add', '.')
  run('commit', '-qm', 'x')
  return dir
}

describe('当前分支名', () => {
  test('位于分支上时返回分支名', async () => {
    expect(await currentBranch(await repoWithCommit(), CONFIG)).toBe('main')
  })

  /**
   * detached HEAD。**必须是 null，不能是字符串 `HEAD`**：
   * `rev-parse --abbrev-ref HEAD` 在该状态下返回的正是后者，界面会把它当作
   * 名为 HEAD 的分支显示在输入框上方。
   */
  test('detached HEAD 返回 null', async () => {
    const dir = await repoWithCommit()
    const sha = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: dir }).stdout.toString().trim()
    Bun.spawnSync(['git', 'checkout', '-q', sha], { cwd: dir })
    expect(await currentBranch(dir, CONFIG)).toBeNull()
  })

  test('不是仓库时返回 null', async () => {
    expect(await currentBranch(await mkdtemp(join(tmpdir(), 'qy-nogit-')), CONFIG)).toBeNull()
  })
})

describe('本机未安装 git', () => {
  /**
   * **不能抛出，只能报告「不是仓库」。**
   *
   * 原始失败形状由实测触发：将 PATH 精简到只剩 System32 后启动一次服务，
   * `Bun.spawn(['git', …])` 同步抛出 ENOENT，而广播处是
   * `void publishGitState(...)`：浮动 promise 无人处理，因此启动时输出大量调用栈，
   * 此后每次广播都重复一次。
   *
   * 「git 能否运行」本就属于 `git()` 的返回类型（它有 `ok: false` 这一分支），
   * 因此在该处处理，而不是给广播处加 `.catch`：后者是在下游掩盖症状。
   *
   * 将 PATH 指向一个空目录以构造该状态。不要改为空字符串：PATH 为空时 Bun 在 POSIX 上按
   * 默认路径查找，仍能找到 git。仓库位于分支上，返回 null 只能是因为未找到 git。
   */
  test('git 不在 PATH 上时返回 null，而不是抛出', async () => {
    const dir = await repoWithCommit()
    const empty = await mkdtemp(join(tmpdir(), 'qy-nopath-'))
    const prev = process.env.PATH
    process.env.PATH = empty
    try {
      expect(await currentBranch(dir, CONFIG)).toBeNull()
    } finally {
      process.env.PATH = prev
    }
  })
})

/**
 * `git switch` 执行 `.git/hooks/post-checkout`，`.git/` 可由模型写入。钩子取得的环境与 `run_command` 相同：
 * 名称形似凭证的变量与值等于已配置 key 的变量都不出现，其余变量照常传入。
 */
test('切换分支时钩子取得剥离凭证后的环境', async () => {
  const dir = await repoWithCommit()
  Bun.spawnSync(['git', 'branch', 'dev'], { cwd: dir })
  const dump = join(dir, '.git', 'hook-env.txt')
  const hook = join(dir, '.git', 'hooks', 'post-checkout')
  await writeFile(hook, `#!/bin/sh\nenv > "${dump.replaceAll('\\', '/')}"\n`)
  chmodSync(hook, 0o755)
  const key = 'sk-configured-key-0123456789'
  const config: QyConfig = {
    providers: { p: { kind: 'openai_chat_completions', apiKey: key, models: {} } },
  }
  process.env.QY_GIT_TEST_TOKEN = 'named-secret-value'
  process.env.QY_GIT_TEST_COPY = key
  process.env.QY_GIT_TEST_PLAIN = 'plain-value'
  try {
    expect((await switchTo(dir, 'dev', config)).ok).toBe(true)
    const seen = await readFile(dump, 'utf8')
    expect(seen).toContain('plain-value')
    expect(seen).not.toContain('named-secret-value')
    expect(seen).not.toContain(key)
  } finally {
    delete process.env.QY_GIT_TEST_TOKEN
    delete process.env.QY_GIT_TEST_COPY
    delete process.env.QY_GIT_TEST_PLAIN
  }
})

test('经命令 runner 读取和切换分支，缺失 Git 时仍返回空状态', async () => {
  const dir = await repoWithCommit()
  const empty = await mkdtemp(join(tmpdir(), 'qy-runner-nopath-'))
  Bun.spawnSync(['git', 'branch', 'dev'], { cwd: dir })
  const runner = startCommandRunner([
    process.execPath,
    '-e',
    'import { runCommandRunner } from "@qywork/tools"; runCommandRunner()',
  ])
  const prev = process.env.PATH
  setCommandRunner(runner)
  try {
    expect(await currentBranch(dir, CONFIG)).toBe('main')
    expect(await gitDir(dir, CONFIG)).toBeTruthy()
    expect((await branches(dir, CONFIG)).map((b) => b.name)).toEqual(['dev', 'main'])
    expect((await switchTo(dir, 'dev', CONFIG)).ok).toBe(true)
    expect(await currentBranch(dir, CONFIG)).toBe('dev')
    process.env.PATH = empty
    expect(await currentBranch(dir, CONFIG)).toBeNull()
  } finally {
    process.env.PATH = prev
    setCommandRunner(null)
    runner.stop()
  }
})

/**
 * 切换被拒绝时的提示。**只检查形状，不检查措辞**：断言中出现的是文件名与「未提交」等关键字，
 * 换一种表述不应使测试失败。
 */
describe('无法切换时给出可读的提示', () => {
  async function dirtyBlocked(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'qy-git-sw-'))
    const run = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: dir })
    run('init', '-q', '-b', 'main', '.')
    run('config', 'user.email', 't@t')
    run('config', 'user.name', 't')
    await Bun.write(join(dir, 'a.txt'), 'main')
    run('add', '.')
    run('commit', '-qm', 'main')
    run('switch', '-qc', 'dev')
    await Bun.write(join(dir, 'a.txt'), 'dev')
    run('commit', '-qam', 'dev')
    run('switch', '-q', 'main')
    // 该文件既未提交，又恰好是两条分支之间存在差异的文件，git 必然拒绝切换。
    await Bun.write(join(dir, 'a.txt'), '我自己改的')
    const r = await switchTo(dir, 'dev', CONFIG)
    expect(r.ok).toBe(false)
    return r.message
  }

  test('指出具体文件，且不输出英文', async () => {
    const msg = await dirtyBlocked()
    expect(msg).toContain('a.txt')
    expect(msg).toContain('未提交')
    // 必须压缩为一行：原始输出是四行带缩进的英文。
    expect(msg).not.toContain('\n')
    expect(msg).not.toContain('overwritten')
  })

  test('不存在该分支时不运行 git', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qy-git-none-'))
    Bun.spawnSync(['git', 'init', '-q', '-b', 'main', '.'], { cwd: dir })
    const r = await switchTo(dir, '--output=pwned', CONFIG)
    expect(r.ok).toBe(false)
    expect(r.message).toContain('本地分支不存在')
  })
})

/** 同步执行 git，失败时抛出并附带输出：准备步骤失败时，后面的断言失败原因无从判断。 */
function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}：${r.stderr.toString()}`)
  return r.stdout.toString()
}

async function emptyRepo(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  sh(dir, 'init', '-q', '-b', 'main', '.')
  sh(dir, 'config', 'user.email', 't@t')
  sh(dir, 'config', 'user.name', 't')
  return dir
}

/** 只取界面关心的字段，按路径排序。 */
function listed(tree: WorkingTree | null) {
  return (tree?.files ?? []).map(({ path, kind, from }) => ({
    path,
    kind,
    ...(from === undefined ? {} : { from }),
  }))
}

async function treeOf(dir: string): Promise<WorkingTree> {
  const tree = await workingTree(dir, CONFIG)
  if (!tree) throw new Error(`不是仓库：${dir}`)
  return tree
}

describe('Git 面板：未提交的改动', () => {
  /** 一个仓库：已提交 a、b、c、「d e」四个文件，之后各种改动各一处。 */
  async function changedRepo(): Promise<string> {
    const dir = await emptyRepo('qy-git-st-')
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd e.txt'])
      await Bun.write(join(dir, name), name)
    await mkdir(join(dir, 'sub'))
    await Bun.write(join(dir, 'sub', 'keep.txt'), 'keep')
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-qm', 'init')
    await Bun.write(join(dir, 'a.txt'), 'a 改动')
    sh(dir, 'rm', '-q', 'b.txt')
    sh(dir, 'mv', 'c.txt', 'c2.txt')
    await rm(join(dir, 'd e.txt'))
    await mkdir(join(dir, 'sub', 'deep'))
    await Bun.write(join(dir, 'sub', 'deep', 'new.txt'), '第一行\n第二行\n')
    return dir
  }

  test('项目位于仓库子目录时同样列出整个仓库，路径相对仓库根目录；未跟踪的目录逐个列出文件', async () => {
    const dir = await changedRepo()
    const tree = await treeOf(join(dir, 'sub'))
    expect(listed(tree)).toEqual([
      { path: 'a.txt', kind: 'modified' },
      { path: 'b.txt', kind: 'deleted' },
      { path: 'c2.txt', kind: 'renamed', from: 'c.txt' },
      { path: 'd e.txt', kind: 'deleted' },
      { path: 'sub/deep/new.txt', kind: 'untracked' },
    ])
    expect(tree.branch).toBe('main')
    expect(tree.unborn).toBe(false)
    expect(tree.upstream).toBeNull()
    // 没有上游也没有 origin：界面不显示推送按钮。
    expect(pushArgs(tree)).toBeNull()
  })

  test('不是仓库时返回 null', async () => {
    expect(await workingTree(await mkdtemp(join(tmpdir(), 'qy-git-no-')), CONFIG)).toBeNull()
  })

  test('修改的文件显示删除与新增的行；未跟踪的文件显示全部内容；重命名显示两侧路径', async () => {
    const dir = await changedRepo()
    const tree = await treeOf(dir)
    const diffOf = async (path: string) => {
      const picked = pickFiles(tree, [path])
      if (!('files' in picked)) throw new Error(`清单中没有 ${path}`)
      const r = await fileDiff(tree, picked.files[0] as never, CONFIG)
      if (!r.ok) throw new Error(r.message)
      return r.diff
    }
    const modified = await diffOf('a.txt')
    expect(modified).toContain('-a.txt')
    expect(modified).toContain('+a 改动')
    const untracked = await diffOf('sub/deep/new.txt')
    expect(untracked).toContain('+第一行')
    expect(untracked).toContain('+第二行')
    const renamed = await diffOf('c2.txt')
    expect(renamed).toContain('rename from c.txt')
    expect(renamed).toContain('rename to c2.txt')
  })

  test('尚无提交的仓库中已暂存的文件显示全部内容', async () => {
    const dir = await emptyRepo('qy-git-unborn-')
    await Bun.write(join(dir, 'x.txt'), '唯一一行\n')
    sh(dir, 'add', 'x.txt')
    const tree = await treeOf(dir)
    expect(tree.unborn).toBe(true)
    expect(listed(tree)).toEqual([{ path: 'x.txt', kind: 'added' }])
    const r = await fileDiff(tree, tree.files[0] as never, CONFIG)
    expect(r.ok && r.diff).toContain('+唯一一行')
  })

  test('差异超过上限时截断并标明', async () => {
    const dir = await emptyRepo('qy-git-big-')
    await Bun.write(join(dir, 'big.txt'), `${'x'.repeat(99)}\n`.repeat(MAX_DIFF_CHARS / 50))
    const tree = await treeOf(dir)
    const r = await fileDiff(tree, tree.files[0] as never, CONFIG)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.truncated).toBe(true)
    expect(r.diff.length).toBe(MAX_DIFF_CHARS)
  })

  test('路径不在清单中时返回该路径，不交给 git', async () => {
    const tree = await treeOf(await changedRepo())
    expect(pickFiles(tree, ['a.txt', '--output=x'])).toEqual({ missing: '--output=x' })
  })
})

describe('Git 面板：提交', () => {
  test('只提交勾选的文件：已暂存的删除与重命名、未暂存的删除、未跟踪的文件一并提交，未勾选的已暂存内容保持暂存', async () => {
    const dir = await emptyRepo('qy-git-commit-')
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd e.txt'])
      await Bun.write(join(dir, name), name)
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-qm', 'init')
    await Bun.write(join(dir, 'a.txt'), 'a 改动')
    sh(dir, 'rm', '-q', 'b.txt')
    sh(dir, 'mv', 'c.txt', 'c2.txt')
    await rm(join(dir, 'd e.txt'))
    await Bun.write(join(dir, 'new.txt'), 'new')
    await Bun.write(join(dir, 'staged-other.txt'), 'other')
    sh(dir, 'add', 'staged-other.txt')

    const tree = await treeOf(dir)
    const picked = pickFiles(tree, ['a.txt', 'b.txt', 'c2.txt', 'd e.txt', 'new.txt'])
    if (!('files' in picked)) throw new Error('清单不完整')
    expect(await commit(tree, '勾选的五个文件', picked.files, CONFIG)).toEqual({ ok: true })

    expect(sh(dir, 'log', '-1', '--format=%s').trim()).toBe('勾选的五个文件')
    expect(
      sh(dir, 'show', '--name-status', '--format=', 'HEAD').trim().split(/\r?\n/).sort(),
    ).toEqual(['A\tnew.txt', 'D\tb.txt', 'D\td e.txt', 'M\ta.txt', 'R100\tc.txt\tc2.txt'].sort())
    expect(listed(await workingTree(dir, CONFIG))).toEqual([
      { path: 'staged-other.txt', kind: 'added' },
    ])
  })

  test('文件名中的通配符按字面匹配', async () => {
    const dir = await emptyRepo('qy-git-literal-')
    await Bun.write(join(dir, 'base.txt'), 'base')
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-qm', 'init')
    // Windows 的文件名不能含 `*`，以 `[ab].txt` 验证：按通配符解释时它匹配 a.txt 与 b.txt。
    for (const name of ['[ab].txt', 'a.txt', 'b.txt']) await Bun.write(join(dir, name), name)
    const tree = await treeOf(dir)
    const picked = pickFiles(tree, ['[ab].txt'])
    if (!('files' in picked)) throw new Error('清单不完整')
    expect(await commit(tree, '只提交一个', picked.files, CONFIG)).toEqual({ ok: true })
    expect(listed(await workingTree(dir, CONFIG)).map((f) => f.path)).toEqual(['a.txt', 'b.txt'])
  })

  /** 服务端运行时经命令 runner 启动 git，路径经 runner 转交的标准输入到达 git。 */
  test('经命令 runner 提交：路径经标准输入传入', async () => {
    const dir = await emptyRepo('qy-git-runner-commit-')
    await Bun.write(join(dir, 'a.txt'), 'a')
    await Bun.write(join(dir, 'b.txt'), 'b')
    const runner = startCommandRunner([
      process.execPath,
      '-e',
      'import { runCommandRunner } from "@qywork/tools"; runCommandRunner()',
    ])
    setCommandRunner(runner)
    try {
      const tree = await treeOf(dir)
      const picked = pickFiles(tree, ['a.txt'])
      if (!('files' in picked)) throw new Error('清单不完整')
      expect(await commit(tree, '经 runner', picked.files, CONFIG)).toEqual({ ok: true })
      expect(listed(await workingTree(dir, CONFIG))).toEqual([{ path: 'b.txt', kind: 'untracked' }])
    } finally {
      setCommandRunner(null)
      runner.stop()
    }
  })

  test('提交钩子拒绝时返回钩子的输出，不产生提交', async () => {
    const dir = await emptyRepo('qy-git-hook-')
    await Bun.write(join(dir, 'a.txt'), 'a')
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-qm', 'init')
    const hook = join(dir, '.git', 'hooks', 'pre-commit')
    await writeFile(hook, '#!/bin/sh\necho "lint 未通过：a.txt" >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    await Bun.write(join(dir, 'a.txt'), 'b')
    const tree = await treeOf(dir)
    const r = await commit(tree, '被钩子拒绝', tree.files, CONFIG)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.message).toContain('lint 未通过：a.txt')
    expect(sh(dir, 'log', '--format=%s').trim()).toBe('init')
  })
})

describe('Git 面板：推送', () => {
  async function withOrigin(): Promise<{ dir: string; bare: string }> {
    const bare = await mkdtemp(join(tmpdir(), 'qy-git-bare-'))
    sh(bare, 'init', '-q', '--bare', '-b', 'main', '.')
    const dir = await emptyRepo('qy-git-push-')
    await Bun.write(join(dir, 'a.txt'), 'a')
    sh(dir, 'add', '.')
    sh(dir, 'commit', '-qm', 'init')
    sh(dir, 'remote', 'add', 'origin', bare)
    return { dir, bare }
  }

  test('没有上游时推送到 origin 并设为上游；之后领先数随提交与推送变化', async () => {
    const { dir, bare } = await withOrigin()
    const first = await treeOf(dir)
    expect(pushArgs(first)).toEqual(['push', '-u', 'origin', 'main'])
    expect(await push(first, CONFIG)).toEqual({ ok: true })
    expect(sh(bare, 'rev-parse', 'main').trim()).toBe(sh(dir, 'rev-parse', 'HEAD').trim())

    const tracked = await treeOf(dir)
    expect(tracked.upstream).toBe('origin/main')
    expect(tracked.ahead).toBe(0)
    expect(pushArgs(tracked)).toEqual(['push'])

    await Bun.write(join(dir, 'a.txt'), 'b')
    sh(dir, 'commit', '-qam', 'second')
    const ahead = await treeOf(dir)
    expect(ahead.ahead).toBe(1)
    expect(await push(ahead, CONFIG)).toEqual({ ok: true })
    expect((await treeOf(dir)).ahead).toBe(0)
  })

  test('被远程仓库拒绝时原样返回 git 的输出', async () => {
    const { dir, bare } = await withOrigin()
    sh(dir, 'push', '-q', '-u', 'origin', 'main')
    // 另一个克隆先推送一个提交，本仓库的提交随之不是快进。
    const other = await mkdtemp(join(tmpdir(), 'qy-git-other-'))
    sh(other, 'clone', '-q', bare, '.')
    sh(other, 'config', 'user.email', 't@t')
    sh(other, 'config', 'user.name', 't')
    await Bun.write(join(other, 'a.txt'), 'other')
    sh(other, 'commit', '-qam', 'other')
    sh(other, 'push', '-q')
    await Bun.write(join(dir, 'a.txt'), 'mine')
    sh(dir, 'commit', '-qam', 'mine')

    const r = await push(await treeOf(dir), CONFIG)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.message).toContain('rejected')
  })
})
