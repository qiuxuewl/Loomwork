/**
 * 覆盖 `git/GitPanel.tsx` 与 `git/controller.ts`：改动清单的渲染与差异的展开、提交按钮的可用条件
 * （说明为空或没有勾选的文件时不可用）、提交的请求体只含勾选的文件且提交后按服务端的新状态清空清单、
 * 推送失败时显示 git 的原始输出、PR 一栏在 gh 不可用时不显示而在有 PR 时显示链接与检查，以及 `diffLines` 的分类。
 */

import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents, DelegatedEvents } = await import('solid-js/web')
  delegateEvents([...DelegatedEvents])
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function until(check: () => boolean, what: () => string) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未在时限内更新：${what()}`)
}

type Api = (path: string, init?: RequestInit) => Promise<unknown>

/** 以 `api` 代替服务端渲染面板，返回容器与清理函数。 */
async function mount(api: Api) {
  const store = await import('../../lib/store/index.ts')
  const { render } = await import('solid-js/web')
  const { default: GitPanel } = await import('./GitPanel.tsx')
  const original = store.client.api
  ;(store.client as unknown as { api: Api }).api = api
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <GitPanel visible={true} />, host as unknown as HTMLElement)
  return {
    host,
    cleanup() {
      dispose()
      host.remove()
      store.client.api = original
    },
  }
}

const files = [
  { path: 'a.txt', kind: 'modified' },
  { path: 'src/new.ts', kind: 'untracked' },
]
const NO_GH = { available: false }

function type(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  el.value = text
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

test('列出改动；说明为空或没有勾选的文件时提交按钮不可用；提交只发送勾选的文件，之后清单按新状态清空', async () => {
  let status = { branch: 'main', push: null, files }
  const commits: unknown[] = []
  const { host, cleanup } = await mount(async (path, init) => {
    if (path === '/api/git/status') return { status }
    if (path === '/api/git/pr') return NO_GH
    if (path === '/api/git/commit') {
      commits.push(JSON.parse(String(init?.body)))
      status = { ...status, files: [{ path: 'src/new.ts', kind: 'untracked' }] }
      return { ok: true }
    }
    throw new Error(`未预期请求：${path}`)
  })
  try {
    await until(
      () => host.querySelectorAll('.git-file').length === 2,
      () => host.innerHTML,
    )
    expect([...host.querySelectorAll('.git-file-name')].map((b) => b.textContent)).toEqual([
      'a.txt',
      'src/new.ts',
    ])
    expect([...host.querySelectorAll('.git-kind')].map((s) => s.textContent)).toEqual([
      '已修改',
      '未跟踪',
    ])
    const submit = () =>
      [...host.querySelectorAll<HTMLButtonElement>('.git-actions button')].find(
        (b) => b.textContent === '提交',
      )!
    expect(submit().disabled).toBe(true)

    type(host.querySelector<HTMLTextAreaElement>('.git-message')!, '修改 a')
    expect(submit().disabled).toBe(false)

    // 取消全部勾选后不可提交，再勾选 a.txt 后可提交。
    host.querySelector<HTMLInputElement>('.git-section-head input')!.click()
    expect(submit().disabled).toBe(true)
    host.querySelector<HTMLInputElement>('input[aria-label="a.txt"]')!.click()
    expect(submit().disabled).toBe(false)

    submit().click()
    await until(
      () => host.querySelectorAll('.git-file').length === 1,
      () => host.innerHTML,
    )
    expect(commits).toEqual([{ message: '修改 a', paths: ['a.txt'] }])
    expect(host.querySelector<HTMLTextAreaElement>('.git-message')!.value).toBe('')
    // 留下的文件按默认勾选：此前取消勾选的记录随提交清除。
    expect(host.querySelector<HTMLInputElement>('input[aria-label="src/new.ts"]')!.checked).toBe(
      true,
    )
  } finally {
    cleanup()
  }
})

test('全部提交后清单为空', async () => {
  let status = { branch: 'main', push: null, files }
  const { host, cleanup } = await mount(async (path) => {
    if (path === '/api/git/status') return { status }
    if (path === '/api/git/pr') return NO_GH
    if (path === '/api/git/commit') {
      status = { ...status, files: [] }
      return { ok: true }
    }
    throw new Error(`未预期请求：${path}`)
  })
  try {
    await until(
      () => host.querySelectorAll('.git-file').length === 2,
      () => host.innerHTML,
    )
    type(host.querySelector<HTMLTextAreaElement>('.git-message')!, '全部')
    host.querySelector<HTMLButtonElement>('.git-actions .btn-primary')!.click()
    await until(
      () => host.querySelectorAll('.git-file').length === 0,
      () => host.innerHTML,
    )
    expect(host.querySelector('.git-section-head input')).toBeNull()
  } finally {
    cleanup()
  }
})

test('点击文件名展开差异，按行着色', async () => {
  const { host, cleanup } = await mount(async (path) => {
    if (path === '/api/git/status') return { status: { branch: 'main', push: null, files } }
    if (path === '/api/git/pr') return NO_GH
    if (path === '/api/git/diff?path=a.txt') {
      return {
        diff: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-旧\n+新\n',
        truncated: false,
      }
    }
    throw new Error(`未预期请求：${path}`)
  })
  try {
    await until(
      () => host.querySelectorAll('.git-file').length === 2,
      () => host.innerHTML,
    )
    host.querySelector<HTMLButtonElement>('.git-file-name')!.click()
    await until(
      () => host.querySelector('.git-diff') !== null,
      () => host.innerHTML,
    )
    expect(host.querySelector('.git-diff .add')?.textContent).toBe('+新')
    expect(host.querySelector('.git-diff .del')?.textContent).toBe('-旧')
    // `---` 与 `+++` 是文件头，不按删除与新增着色。
    expect(host.querySelectorAll('.git-diff .del')).toHaveLength(1)
  } finally {
    cleanup()
  }
})

test('推送失败时显示 git 的原始输出；没有可推送的提交时推送按钮不可用', async () => {
  let ahead = 1
  const { host, cleanup } = await mount(async (path) => {
    if (path === '/api/git/status')
      return { status: { branch: 'main', push: { ahead }, files: [] } }
    if (path === '/api/git/pr') return NO_GH
    if (path === '/api/git/push') {
      ahead = 0
      throw new Error(' ! [rejected]        main -> main (fetch first)')
    }
    throw new Error(`未预期请求：${path}`)
  })
  try {
    const pushButton = () =>
      [...host.querySelectorAll<HTMLButtonElement>('.git-actions button')].find(
        (b) => b.textContent === '推送',
      )
    await until(
      () => pushButton() !== undefined,
      () => host.innerHTML,
    )
    expect(pushButton()!.disabled).toBe(false)
    pushButton()!.click()
    await until(
      () => host.querySelector('.git-error') !== null,
      () => host.innerHTML,
    )
    expect(host.querySelector('.git-error')?.textContent).toContain('[rejected]')
    await until(
      () => pushButton()!.disabled,
      () => host.innerHTML,
    )
  } finally {
    cleanup()
  }
})

test('gh 不可用时不显示 PR 一栏；有 PR 时显示链接、状态与检查', async () => {
  let pr: unknown = NO_GH
  const { host, cleanup } = await mount(async (path) => {
    if (path === '/api/git/status') return { status: { branch: 'feat', push: null, files: [] } }
    if (path === '/api/git/pr') return pr
    throw new Error(`未预期请求：${path}`)
  })
  try {
    await until(
      () => host.querySelector('.git-head') !== null,
      () => host.innerHTML,
    )
    expect(host.querySelector('.git-pr')).toBeNull()

    pr = {
      available: true,
      canCreate: false,
      pr: {
        number: 7,
        title: '增加面板',
        url: 'https://github.example.com/o/r/pull/7',
        state: 'merged',
        checks: [
          { name: 'build', state: 'pass', url: 'https://ci.example.com/1' },
          { name: 'test', state: 'fail', url: null },
        ],
      },
    }
    host.querySelector<HTMLButtonElement>('.git-head .icon-btn')!.click()
    await until(
      () => host.querySelector('.git-pr') !== null,
      () => host.innerHTML,
    )
    const link = host.querySelector<HTMLAnchorElement>('.git-pr-title a')!
    expect(link.getAttribute('href')).toBe('https://github.example.com/o/r/pull/7')
    expect(link.textContent).toBe('#7 增加面板')
    expect(host.querySelector('.git-pr-state')?.textContent).toBe('已合并')
    expect([...host.querySelectorAll('.git-check')].map((li) => li.textContent)).toEqual([
      'build通过',
      'test失败',
    ])
  } finally {
    cleanup()
  }
})

test('没有 PR 时显示创建表单：只填正文不可创建；创建后按新状态显示链接', async () => {
  let pr: unknown = { available: true, pr: null, canCreate: true }
  const created: unknown[] = []
  const { host, cleanup } = await mount(async (path, init) => {
    if (path === '/api/git/status') return { status: { branch: 'feat', push: null, files: [] } }
    if (path === '/api/git/pr' && init?.method === 'POST') {
      created.push(JSON.parse(String(init.body)))
      pr = {
        available: true,
        canCreate: false,
        pr: {
          number: 8,
          title: 't',
          url: 'https://github.example.com/o/r/pull/8',
          state: 'open',
          checks: [],
        },
      }
      return { url: 'https://github.example.com/o/r/pull/8' }
    }
    if (path === '/api/git/pr') return pr
    throw new Error(`未预期请求：${path}`)
  })
  try {
    const create = () =>
      [...host.querySelectorAll<HTMLButtonElement>('.git-pr button')].find(
        (b) => b.textContent === '创建 PR',
      )
    await until(
      () => create() !== undefined,
      () => host.innerHTML,
    )
    expect(create()!.disabled).toBe(false)
    type(host.querySelector<HTMLTextAreaElement>('.git-pr .git-message')!, '只有正文')
    expect(create()!.disabled).toBe(true)
    type(host.querySelector<HTMLInputElement>('.git-pr .git-input')!, '标题')
    create()!.click()
    await until(
      () => host.querySelector('.git-pr-title a') !== null,
      () => host.innerHTML,
    )
    expect(created).toEqual([{ title: '标题', body: '只有正文' }])
    expect(host.querySelector('.git-pr-title a')?.getAttribute('href')).toBe(
      'https://github.example.com/o/r/pull/8',
    )
  } finally {
    cleanup()
  }
})

test('不是仓库时整页留空', async () => {
  const { host, cleanup } = await mount(async (path) => {
    if (path === '/api/git/status') return { status: null }
    if (path === '/api/git/pr') return NO_GH
    throw new Error(`未预期请求：${path}`)
  })
  try {
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(host.querySelector('.git-panel')?.textContent).toBe('')
  } finally {
    cleanup()
  }
})

test('diffLines：文件头不按首字符分类，内容中以 --- 开头的删除行仍是删除', async () => {
  const { diffLines } = await import('./controller.ts')
  expect(
    diffLines('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1 @@\n----旧分隔线\n 不变\r\n').map(
      (l) => l.kind,
    ),
  ).toEqual(['meta', 'meta', 'meta', 'hunk', 'del', 'context'])
})
