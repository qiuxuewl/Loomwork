/**
 * git：分支标签的列出与切换分支；Git 面板的未提交改动、差异、提交、推送，以及当前分支的 PR 与创建 PR（经 gh）。
 *
 * 写入 git 的是切换、提交与推送，创建 PR 写入 GitHub。界面传入的分支名与路径都先在 git 给出的实际清单中核对
 * （`git.ts` 的 `switchTo`、`pickFiles`），再交给 git。
 *
 * 经远程访问到达的请求（`ApiDeps.caller` 为 `remote`）：查看差异与提交拒绝凭证文件，判定与文件接口相同
 * （`mentionsCredentialFile`，按路径与真实路径），否则设备可经差异读取、或经提交与推送取得项目中的 `.npmrc` 等文件的内容。
 * 提交、推送与创建 PR 不限于本机界面：它们不在本机留下之后会执行的内容，也不把凭证交给设备；
 * 设备经会话同样可以执行它们（`auto` 下 `git push` 不被拒绝，见 agent 的 `policy.ts`），只在面板一侧拒绝不构成边界。
 *
 * 会话修改了哪些文件不由此处回答，而由 step 账本提供（面板的 `ChangeRecord`）。
 */

import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { mentionsCredentialFile } from '@qywork/agent'
import { createPullRequest, ghRunner, pullRequestState } from '../gh/pull-request.ts'
import * as git from '../git.ts'
import { publishGitState } from '../http-util.ts'
import { type ApiHandler, type ApiRequestDeps, json } from './types.ts'

const NOT_REPO = { error: 'not_repo', message: '当前项目不是 git 仓库' }

/** 经远程访问到达时，`files` 中第一个凭证文件的路径；本机界面的请求与没有凭证文件时为 null。 */
async function remoteCredential(
  d: ApiRequestDeps,
  tree: git.WorkingTree,
  files: readonly git.ChangedFile[],
): Promise<string | null> {
  if (d.caller !== 'remote') return null
  for (const path of files.flatMap((f) => (f.from === undefined ? [f.path] : [f.path, f.from]))) {
    const abs = join(tree.top, path)
    if (
      mentionsCredentialFile(abs) ||
      mentionsCredentialFile(await realpath(abs).catch(() => abs))
    ) {
      return path
    }
  }
  return null
}

/** 面板显示的状态。`push` 为 null 时不显示推送按钮；`ahead` 为 0 时没有可推送的提交。 */
function statusView(tree: git.WorkingTree) {
  return {
    branch: tree.branch,
    push: git.pushArgs(tree) ? { ahead: tree.upstream === null ? null : tree.ahead } : null,
    files: tree.files.map(({ path, from, kind }) => ({
      path,
      kind,
      ...(from === undefined ? {} : { from }),
    })),
  }
}

export const handleGitApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname

  if (p === '/api/git/branches') {
    return json({ branches: await git.branches(d.workspaceRoot, d.config) })
  }

  if (p === '/api/git/switch' && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as { branch?: unknown } | null
    const name = typeof body?.branch === 'string' ? body.branch.trim() : ''
    if (!name) return json({ error: '缺少目标分支名' }, 422)

    /*
     * 运行中照常切换，不拦截。文件在模型读取之后发生变化，由文件工具裁决：
     * `edit_file` / `write_file` 写入前用读取时记录的哈希重新校验，不一致时以
     * `stale_write` 拒绝并要求重新 `read_file`（`packages/tools/src/files.ts`）。
     * 在此处再拦截一次会为同一件事增加第二个裁决者，且拦截的是用户明确要求的操作。
     * 用户在编辑器中修改同一个文件是相同的情形，该情形同样不拦截。
     */
    const r = await git.switchTo(d.workspaceRoot, name, d.config)
    if (!r.ok) return json({ error: r.message }, 409)
    // 立即广播新分支。等待 `.git/HEAD` 的监听触发时，分支标签会短暂显示旧名称。
    await publishGitState(d.workspaceRoot, d.workspaceId, d.bus, d.config)
    return json({ branch: name })
  }

  // 不是仓库或未安装 git 时 `status` 为 null，面板不显示内容。
  if (p === '/api/git/status') {
    const tree = await git.workingTree(d.workspaceRoot, d.config)
    return json({ status: tree && statusView(tree) })
  }

  if (p === '/api/git/diff') {
    const tree = await git.workingTree(d.workspaceRoot, d.config)
    if (!tree) return json(NOT_REPO, 409)
    const picked = git.pickFiles(tree, [url.searchParams.get('path') ?? ''])
    if ('missing' in picked) {
      return json({ error: 'stale', message: `${picked.missing} 没有未提交的改动` }, 409)
    }
    const denied = await remoteCredential(d, tree, picked.files)
    if (denied) {
      return json({ error: 'forbidden', message: `经远程访问不能查看凭证文件：${denied}` }, 403)
    }
    const r = await git.fileDiff(tree, picked.files[0] as git.ChangedFile, d.config)
    return r.ok
      ? json({ diff: r.diff, truncated: r.truncated })
      : json({ error: 'git', message: r.message }, 409)
  }

  if (p === '/api/git/commit' && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as {
      message?: unknown
      paths?: unknown
    } | null
    const message = typeof body?.message === 'string' ? body.message.trim() : ''
    const paths = Array.isArray(body?.paths)
      ? body.paths.filter((x): x is string => typeof x === 'string')
      : []
    if (!message) return json({ error: 'invalid', message: '缺少提交说明' }, 422)
    if (paths.length === 0) return json({ error: 'invalid', message: '没有选择要提交的文件' }, 422)
    const tree = await git.workingTree(d.workspaceRoot, d.config)
    if (!tree) return json(NOT_REPO, 409)
    const picked = git.pickFiles(tree, paths)
    if ('missing' in picked) {
      return json({ error: 'stale', message: `${picked.missing} 没有未提交的改动` }, 409)
    }
    const denied = await remoteCredential(d, tree, picked.files)
    if (denied) {
      return json({ error: 'forbidden', message: `经远程访问不能提交凭证文件：${denied}` }, 403)
    }
    const r = await git.commit(tree, message, picked.files, d.config)
    return r.ok ? json({ ok: true }) : json({ error: 'git', message: r.message }, 409)
  }

  if (p === '/api/git/push' && req.method === 'POST') {
    const tree = await git.workingTree(d.workspaceRoot, d.config)
    if (!tree) return json(NOT_REPO, 409)
    const r = await git.push(tree, d.config)
    return r.ok ? json({ ok: true }) : json({ error: 'git', message: r.message }, 409)
  }

  if (p === '/api/git/pr' && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as { title?: unknown; body?: unknown } | null
    const title = typeof body?.title === 'string' ? body.title.trim() : ''
    const text = typeof body?.body === 'string' ? body.body.trim() : ''
    if (!title && text) return json({ error: 'invalid', message: '填写正文时须填写标题' }, 422)
    const r = await createPullRequest(d.workspaceRoot, { title, body: text }, ghRunner(d.config))
    return r.ok ? json({ url: r.url }) : json({ error: 'gh', message: r.message }, 409)
  }

  if (p === '/api/git/pr') {
    return json(await pullRequestState(d.workspaceRoot, d.config))
  }

  return null
}
