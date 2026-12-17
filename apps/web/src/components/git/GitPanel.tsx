import { createEffect, For, Match, on, Show, Switch } from 'solid-js'
import { IconBranch, IconRefresh } from '../Icons.tsx'
import {
  type ChangeKind,
  type CheckState,
  type GitPanel as Controller,
  createGitPanel,
  diffLines,
  type PullRequest,
} from './controller.ts'

const KIND_LABEL: Record<ChangeKind, string> = {
  modified: '已修改',
  added: '新建',
  deleted: '已删除',
  renamed: '重命名',
  untracked: '未跟踪',
  conflicted: '冲突',
}

const PR_STATE_LABEL: Record<PullRequest['state'], string> = {
  open: '已开启',
  closed: '已关闭',
  merged: '已合并',
}

const CHECK_LABEL: Record<CheckState, string> = {
  pass: '通过',
  fail: '失败',
  pending: '进行中',
  skipped: '已跳过',
  cancelled: '已取消',
}

/**
 * Git 面板页：未提交的改动与差异、提交、推送，以及当前分支的 PR 与检查。
 *
 * 每次显示时重新读取（`visible` 变为 true），另有刷新按钮；不轮询。页签保持挂载，只按 `visible` 显示，
 * 只在首次挂载时读取会在切换回来时显示过期的清单。不是仓库时整页留空，入口由看板按分支标签的条件显示。
 */
export default function GitPanel(props: { visible: boolean }) {
  const g = createGitPanel()
  createEffect(
    on(
      () => props.visible,
      (visible) => {
        if (visible) void g.refresh()
      },
    ),
  )

  return (
    <div class="git-panel">
      <Show when={g.state.loadError}>
        {(error) => (
          <div class="git-error" role="alert">
            {error()}
          </div>
        )}
      </Show>
      <Show when={g.state.status}>
        {(status) => (
          <>
            <div class="git-head">
              <IconBranch size={13} />
              <span class="git-branch truncate">{status().branch}</span>
              <button
                class="icon-btn"
                type="button"
                aria-label="刷新"
                data-tip="刷新"
                disabled={g.state.busy !== null}
                onClick={() => void g.refresh()}
              >
                <IconRefresh size={14} />
              </button>
            </div>
            <ChangeList g={g} />
            <CommitBar g={g} />
            <PullRequestSection g={g} />
          </>
        )}
      </Show>
    </div>
  )
}

/** 未提交的改动。勾选决定提交哪些文件；点击文件名展开它相对 HEAD 的差异。没有改动时留空。 */
function ChangeList(props: { g: Controller }) {
  const g = props.g
  return (
    <Show when={g.files().length > 0}>
      <section class="git-section">
        <label class="git-section-head">
          <input
            type="checkbox"
            checked={g.checked().length === g.files().length}
            ref={(el) => {
              createEffect(() => {
                el.indeterminate = g.checked().length > 0 && g.checked().length < g.files().length
              })
            }}
            onChange={() => g.toggleAll()}
          />
          <span>{g.files().length} 个文件</span>
        </label>
        <ul class="git-files">
          <For each={g.files()}>
            {(f) => (
              <li>
                <div class="git-file" classList={{ open: g.state.open === f.path }}>
                  <input
                    type="checkbox"
                    aria-label={f.path}
                    checked={!g.state.unchecked.includes(f.path)}
                    onChange={() => g.toggle(f.path)}
                  />
                  <button
                    class="git-file-name"
                    type="button"
                    aria-expanded={g.state.open === f.path}
                    onClick={() => void g.toggleDiff(f.path)}
                  >
                    <span class="truncate">{f.path}</span>
                  </button>
                  <span class="git-kind" classList={{ conflicted: f.kind === 'conflicted' }}>
                    {KIND_LABEL[f.kind]}
                  </span>
                </div>
                <Show when={g.state.open === f.path && g.state.diff}>
                  {(diff) => {
                    const d = diff()
                    return 'error' in d ? (
                      <div class="git-error" role="alert">
                        {d.error}
                      </div>
                    ) : (
                      <pre class="git-diff">
                        <For each={diffLines(d.text)}>
                          {(line) => <span class={line.kind}>{line.text}</span>}
                        </For>
                        <Show when={d.truncated}>
                          <span class="meta">…（已截断）</span>
                        </Show>
                      </pre>
                    )
                  }}
                </Show>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  )
}

/** 提交说明、提交与推送。两者的失败显示在按钮下方，即 git 的原始输出。 */
function CommitBar(props: { g: Controller }) {
  const g = props.g
  return (
    <section class="git-section">
      <textarea
        class="git-message"
        rows={3}
        placeholder="提交说明"
        value={g.state.message}
        onInput={(e) => g.setMessage(e.currentTarget.value)}
      />
      <div class="git-actions">
        <button
          class="btn-primary sm"
          type="button"
          disabled={!g.canCommit()}
          onClick={() => void g.commit()}
        >
          提交
        </button>
        <Show when={g.state.status?.push}>
          <button
            class="btn-ghost sm"
            type="button"
            disabled={!g.canPush()}
            onClick={() => void g.push()}
          >
            推送
          </button>
        </Show>
      </div>
      <Show when={g.state.actionError}>
        {(error) => (
          <div class="git-error" role="alert">
            {error()}
          </div>
        )}
      </Show>
    </section>
  )
}

/**
 * 当前分支的 PR 与检查，或创建 PR。未安装 gh、未登录或读取失败时整栏不显示；
 * 当前分支没有 PR 且不能创建（位于默认分支上）时同样不显示。
 */
function PullRequestSection(props: { g: Controller }) {
  const g = props.g
  const error = () => {
    const s = g.state.pr
    return s?.available && 'error' in s ? s.error : null
  }
  const current = () => {
    const s = g.state.pr
    return s?.available && 'pr' in s ? s.pr : null
  }
  const canCreate = () => {
    const s = g.state.pr
    return s?.available === true && 'canCreate' in s && s.pr === null && s.canCreate
  }
  return (
    <Show when={error() !== null || current() !== null || canCreate()}>
      <section class="git-section git-pr">
        <div class="git-section-head">PR</div>
        <Switch>
          <Match when={error()}>
            {(e) => (
              <div class="git-error" role="alert">
                {e()}
              </div>
            )}
          </Match>
          <Match when={current()}>
            {(p) => (
              <>
                {/* 链接由根节点的 `openLink` 交给面板中的浏览器打开。 */}
                <div class="git-pr-title">
                  <a class="truncate" href={p().url}>
                    #{p().number} {p().title}
                  </a>
                  <span class="git-pr-state">{PR_STATE_LABEL[p().state]}</span>
                </div>
                <ul class="git-checks">
                  <For each={p().checks}>
                    {(c) => (
                      <li class="git-check">
                        <Show when={c.url} fallback={<span class="truncate">{c.name}</span>}>
                          {(url) => (
                            <a class="truncate" href={url()}>
                              {c.name}
                            </a>
                          )}
                        </Show>
                        <span class={`git-check-state ${c.state}`}>{CHECK_LABEL[c.state]}</span>
                      </li>
                    )}
                  </For>
                </ul>
              </>
            )}
          </Match>
          <Match when={canCreate()}>
            <input
              class="git-input"
              placeholder="标题"
              value={g.state.prTitle}
              onInput={(e) => g.setPrTitle(e.currentTarget.value)}
            />
            <textarea
              class="git-message"
              rows={3}
              placeholder="正文"
              value={g.state.prBody}
              onInput={(e) => g.setPrBody(e.currentTarget.value)}
            />
            <div class="git-actions">
              <button
                class="btn-primary sm"
                type="button"
                disabled={!g.canCreatePr()}
                onClick={() => void g.createPr()}
              >
                创建 PR
              </button>
            </div>
            <Show when={g.state.prError}>
              {(error) => (
                <div class="git-error" role="alert">
                  {error()}
                </div>
              )}
            </Show>
          </Match>
        </Switch>
      </section>
    </Show>
  )
}
