/**
 * 子 agent 的独立 git 工作树：派发时以项目仓库当前的 HEAD 为起点新建分支与工作树，每次执行结束后报告相对起点的改动。
 *
 * 工作树位于全局数据目录中按项目与子会话划分的目录（`worktrees/<项目 id>/<子会话 id>`），不放进项目目录：
 * 放在项目目录中时它出现在用户的 git 状态与文件树中。不自动合并、不自动删除：合并与清理由派发它的会话执行 git 命令完成。
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ConversationId, ConversationWorktree } from '@qywork/core'
import { configDir, type QyConfig } from '@qywork/runtime'
import { currentBranch, git } from '../git.ts'

/** 分支名的固定前缀，其后是子会话 id 去掉 `cv_` 的部分。 */
const BRANCH_PREFIX = 'subagent/'

/** 检出整个仓库的耗时随仓库大小增长，`git()` 缺省的 15 秒不够。 */
const ADD_TIMEOUT_MS = 120_000

/** 回执中最多列出的改动行与未跟踪文件数；超出的部分只给出数量，整段统计以 git 的汇总行为准。 */
const MAX_LISTED = 50

/** 路径按原文输出：缺省时 git 把非 ASCII 字符写为八进制转义，中文文件名在回执中无法辨认。 */
const RAW_PATHS = ['-c', 'core.quotepath=false']

export function worktreeBranch(id: ConversationId): string {
  return `${BRANCH_PREFIX}${id.replace(/^cv_/, '')}`
}

export function worktreeDir(workspaceId: string, id: ConversationId): string {
  return join(configDir(), 'worktrees', workspaceId, id)
}

/**
 * 在 `projectRoot` 所在的 git 仓库中以 HEAD 为起点新建分支 `worktreeBranch(id)` 与工作树 `worktreeDir(workspaceId, id)`。
 *
 * 项目目录不在 git 仓库中、仓库还没有提交、git 拒绝创建时返回原因，不退回项目目录：退回时多个子 agent 仍写入同一份文件。
 * 项目位于仓库的子目录中时，返回的 `root` 是工作树中的同一子目录；该子目录在 HEAD 中没有被跟踪的文件时新建。
 */
export async function createWorktree(input: {
  projectRoot: string
  workspaceId: string
  id: ConversationId
  config: QyConfig
}): Promise<ConversationWorktree | { error: string }> {
  const { projectRoot, config } = input
  const prefix = await git(projectRoot, ['rev-parse', '--show-prefix'], config)
  if (!prefix.ok) {
    return {
      error: `项目目录 ${projectRoot} 不在 git 仓库中，无法在独立工作树中执行：${prefix.err.trim()}`,
    }
  }
  const head = await git(projectRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], config)
  if (!head.ok) return { error: '项目的 git 仓库还没有任何提交，无法以 HEAD 为起点创建工作树' }
  const base = head.out.trim()
  const dir = worktreeDir(input.workspaceId, input.id)
  const added = await git(
    projectRoot,
    ['worktree', 'add', '-b', worktreeBranch(input.id), dir, base],
    config,
    { timeoutMs: ADD_TIMEOUT_MS },
  )
  if (!added.ok) return { error: `无法创建工作树：${added.err.trim()}` }
  const root = join(dir, prefix.out.trim())
  await mkdir(root, { recursive: true })
  return { root, base }
}

/**
 * 回执中的工作树一段：目录、分支、起点，以及相对起点的改动（`git diff --stat <起点>`，含已提交与未提交的改动）
 * 与根目录中未跟踪的文件。`git diff` 不列出未跟踪的文件，不另行列出时子 agent 新建的文件不出现在回执中。
 * 未跟踪的文件不含根目录中的 `.tmp`：它是本应用的会话临时目录与 Python 环境，工作区观察器同样排除它。
 */
export async function worktreeReport(
  tree: ConversationWorktree,
  config: QyConfig,
): Promise<string> {
  const [branch, stat, others] = await Promise.all([
    currentBranch(tree.root, config),
    git(tree.root, [...RAW_PATHS, 'diff', '--stat=200', tree.base], config),
    git(
      tree.root,
      [
        ...RAW_PATHS,
        'ls-files',
        '--others',
        '--exclude-standard',
        '--full-name',
        '--',
        ':(exclude).tmp',
      ],
      config,
    ),
  ])
  const head = `工作树 ${tree.root}，分支 ${branch ?? '无（HEAD 不在分支上）'}，起点 ${tree.base.slice(0, 12)}。改动未合并到项目目录。`
  if (!stat.ok || !others.ok) {
    return `${head}\n改动统计无法取得：${(stat.ok ? others.err : stat.err).trim()}`
  }
  const lines = stat.out.split('\n').filter((line) => line.trim())
  const summary = lines.pop()
  const untracked = others.out.split('\n').filter(Boolean)
  if (!summary && untracked.length === 0) return `${head}\n相对起点没有改动。`
  const parts = [head]
  if (summary) {
    parts.push('相对起点的改动（含未提交的改动）：', ...listed(lines, (n) => ` 另有 ${n} 个文件`))
    parts.push(summary)
  }
  if (untracked.length) {
    parts.push(
      `未跟踪的文件（${untracked.length} 个）：`,
      ...listed(untracked, (n) => `另有 ${n} 个`),
    )
  }
  return parts.join('\n')
}

function listed(items: string[], more: (n: number) => string): string[] {
  return items.length > MAX_LISTED
    ? [...items.slice(0, MAX_LISTED), more(items.length - MAX_LISTED)]
    : items
}
