/**
 * Git 面板的状态与操作。权威是仓库本身（服务端 `api/git.ts`）：本层只保存最近一次读取的结果与界面上的输入，
 * 每次提交、推送、创建 PR 之后重新读取，不在本地推算改动后的清单。
 */

import { createStore } from 'solid-js/store'
import { client, explainApiError } from '../../lib/store/index.ts'

export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'

export interface GitFile {
  /** 相对仓库根目录的路径。 */
  path: string
  /** 重命名前的路径，只有 `renamed` 有。 */
  from?: string
  kind: ChangeKind
}

export interface GitStatus {
  /** 当前分支；detached HEAD 时为 null。 */
  branch: string | null
  /** 为 null 时没有可推送的远程仓库，不显示推送按钮；`ahead` 为 0 时没有可推送的提交，为 null 时尚无上游。 */
  push: { ahead: number | null } | null
  files: GitFile[]
}

export type CheckState = 'pass' | 'fail' | 'pending' | 'skipped' | 'cancelled'

export interface PullRequest {
  number: number
  title: string
  url: string
  state: 'open' | 'closed' | 'merged'
  checks: { name: string; state: CheckState; url: string | null }[]
}

/** 服务端 `gh/pull-request.ts` 的 `PullRequestState`。`available: false` 时不显示 PR 一栏。 */
export type PullRequestState =
  | { available: false }
  | { available: true; pr: PullRequest | null; canCreate: boolean }
  | { available: true; error: string }

/** 展开的差异。读取完成前为 null。 */
export type DiffView =
  | { path: string; text: string; truncated: boolean }
  | { path: string; error: string }

interface GitPanelState {
  /** 首次读取完成前为 undefined；不是仓库或未安装 git 时为 null，面板不显示内容。 */
  status: GitStatus | null | undefined
  /** 读取状态失败的原因。 */
  loadError: string | null
  /** 取消勾选的文件。其余文件均为勾选：新出现的文件默认勾选，与「提交全部改动」一致。 */
  unchecked: string[]
  /** 展开差异的文件。 */
  open: string | null
  diff: DiffView | null
  message: string
  /** 进行中的写入。写入期间其余写入按钮不可用：并发的两次写入争用同一个仓库的 index.lock。 */
  busy: 'commit' | 'push' | 'pr' | null
  /** 提交或推送失败时 git 的输出，显示在这两个按钮下方。 */
  actionError: string | null
  /** 读取失败或尚未读取时为 null，不显示 PR 一栏。 */
  pr: PullRequestState | null
  prTitle: string
  prBody: string
  /** 创建 PR 失败时 gh 的输出，显示在创建按钮下方。 */
  prError: string | null
}

/** 差异的一行与它的类别。文件头（`diff`、`index`、`---`、`+++` 等）在第一个 `@@` 之前，不按首字符判定。 */
export interface DiffLine {
  text: string
  kind: 'add' | 'del' | 'hunk' | 'meta' | 'context'
}

export function diffLines(text: string): DiffLine[] {
  let inHunk = false
  return text
    .replace(/\r?\n$/, '')
    .split('\n')
    .map((raw): DiffLine => {
      const line = raw.replace(/\r$/, '')
      if (line.startsWith('diff ')) inHunk = false
      if (line.startsWith('@@')) {
        inHunk = true
        return { text: line, kind: 'hunk' }
      }
      if (!inHunk) return { text: line, kind: 'meta' }
      if (line.startsWith('+')) return { text: line, kind: 'add' }
      if (line.startsWith('-')) return { text: line, kind: 'del' }
      return { text: line, kind: 'context' }
    })
}

const JSON_POST = { method: 'POST', headers: { 'content-type': 'application/json' } } as const

export type GitPanel = ReturnType<typeof createGitPanel>

export function createGitPanel() {
  const [state, setState] = createStore<GitPanelState>({
    status: undefined,
    loadError: null,
    unchecked: [],
    open: null,
    diff: null,
    message: '',
    busy: null,
    actionError: null,
    pr: null,
    prTitle: '',
    prBody: '',
    prError: null,
  })
  // 每次读取一个序号，只采用最后一次发出的读取结果：两次读取的应答顺序不确定。
  let statusSeq = 0
  let prSeq = 0

  const files = () => state.status?.files ?? []
  const checked = () => files().filter((f) => !state.unchecked.includes(f.path))

  const loadStatus = async () => {
    const seq = ++statusSeq
    try {
      const r = await client.api<{ status: GitStatus | null }>('/api/git/status')
      if (seq !== statusSeq) return
      const paths = new Set(r.status?.files.map((f) => f.path))
      setState({
        status: r.status,
        loadError: null,
        unchecked: state.unchecked.filter((p) => paths.has(p)),
        ...(state.open !== null && !paths.has(state.open) ? { open: null, diff: null } : {}),
      })
    } catch (e) {
      if (seq === statusSeq) setState('loadError', explainApiError(e, '无法读取 git 状态'))
    }
  }

  const loadPr = async () => {
    const seq = ++prSeq
    try {
      const r = await client.api<PullRequestState>('/api/git/pr')
      if (seq === prSeq) setState('pr', r)
    } catch {
      // 读取失败与 gh 不可用同样不显示该栏；服务未响应时状态一栏已显示原因。
      if (seq === prSeq) setState('pr', null)
    }
  }

  /** 一次写入：期间 `busy` 为 `kind`，失败时把原因交给 `fail`，结束后重新读取 `reload` 中的各项。 */
  const write = async (
    kind: NonNullable<GitPanelState['busy']>,
    request: () => Promise<unknown>,
    fail: (message: string) => void,
    reload: (() => Promise<void>)[],
  ): Promise<boolean> => {
    setState('busy', kind)
    try {
      await request()
      return true
    } catch (e) {
      fail(explainApiError(e, '请求失败'))
      return false
    } finally {
      setState('busy', null)
      await Promise.all(reload.map((load) => load()))
    }
  }

  return {
    state,
    files,
    checked,
    canCommit: () => state.busy === null && state.message.trim() !== '' && checked().length > 0,
    canPush: () =>
      state.busy === null && state.status?.push != null && state.status.push.ahead !== 0,
    /** 标题为空时由 gh 按提交填写；只填正文而不填标题不可提交（服务端同样拒绝）。 */
    canCreatePr: () =>
      state.busy === null && (state.prTitle.trim() !== '' || state.prBody.trim() === ''),

    refresh: () => Promise.all([loadStatus(), loadPr()]),

    toggle(path: string) {
      setState('unchecked', (cur) =>
        cur.includes(path) ? cur.filter((p) => p !== path) : [...cur, path],
      )
    },
    /** 全部勾选时全部取消，否则全部勾选。 */
    toggleAll() {
      setState('unchecked', checked().length === files().length ? files().map((f) => f.path) : [])
    },

    async toggleDiff(path: string) {
      if (state.open === path) {
        setState({ open: null, diff: null })
        return
      }
      setState({ open: path, diff: null })
      let view: DiffView
      try {
        const r = await client.api<{ diff: string; truncated: boolean }>(
          `/api/git/diff?path=${encodeURIComponent(path)}`,
        )
        view = { path, text: r.diff, truncated: r.truncated }
      } catch (e) {
        view = { path, error: explainApiError(e, '无法读取差异') }
      }
      if (state.open === path) setState('diff', view)
    },

    setMessage: (text: string) => setState('message', text),
    setPrTitle: (text: string) => setState('prTitle', text),
    setPrBody: (text: string) => setState('prBody', text),

    async commit() {
      setState('actionError', null)
      const done = await write(
        'commit',
        () =>
          client.api('/api/git/commit', {
            ...JSON_POST,
            body: JSON.stringify({
              message: state.message,
              paths: checked().map((f) => f.path),
            }),
            // 提交钩子可能运行数分钟，超时由服务端负责。
            timeoutMs: null,
          }),
        (message) => setState('actionError', message),
        [loadStatus],
      )
      if (done) setState({ message: '', unchecked: [], open: null, diff: null })
    },

    async push() {
      setState('actionError', null)
      await write(
        'push',
        () => client.api('/api/git/push', { ...JSON_POST, body: '{}', timeoutMs: null }),
        (message) => setState('actionError', message),
        [loadStatus, loadPr],
      )
    },

    async createPr() {
      setState('prError', null)
      const done = await write(
        'pr',
        () =>
          client.api('/api/git/pr', {
            ...JSON_POST,
            body: JSON.stringify({ title: state.prTitle, body: state.prBody }),
            timeoutMs: null,
          }),
        (message) => setState('prError', message),
        [loadPr],
      )
      if (done) setState({ prTitle: '', prBody: '' })
    },
  }
}
