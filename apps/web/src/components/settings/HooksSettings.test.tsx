/**
 * 设置页「钩子」：按时机分组列出，页内新增、修改、删除、启用停用，保存失败时显示服务端给出的原因。
 *
 * 覆盖范围：`HooksSettings.tsx` 与 `hook-edits.ts`。每次修改经 `/api/config` 整份写入，断言的是提交给服务端的 `hooks`。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { HookEntry } from '@qywork/core'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

function click(el: Element) {
  const event = new MouseEvent('click', { bubbles: true })
  const delegated = (el as unknown as { $$click?: (event: MouseEvent) => void }).$$click
  if (delegated) delegated.call(el, event)
  else el.dispatchEvent(event)
}

function type(el: HTMLInputElement, value: string) {
  el.value = value
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

async function until(ok: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (ok()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return ok()
}

async function mount(hooks: HookEntry[], reject?: string) {
  const { render } = await import('solid-js/web')
  const store = await import('../../lib/store/index.ts')
  const { ApiError } = await import('../../lib/client.ts')
  const { default: HooksSettings } = await import('./HooksSettings.tsx')
  let cfg: Record<string, unknown> = { providers: {}, hooks }
  const puts: HookEntry[][] = []
  store.client.api = async <T,>(path: string, init?: RequestInit) => {
    if (path !== '/api/config') throw new Error(`unexpected ${path}`)
    if (init?.method === 'PUT') {
      const next = JSON.parse(String(init.body)).config
      puts.push(next.hooks)
      if (reject) {
        throw new ApiError(422, path, JSON.stringify({ error: 'invalid', problems: [reject] }))
      }
      cfg = next
    }
    return {
      path: 'config.json',
      config: cfg,
      version: 'v',
      notices: [],
      problems: [],
      defaultEnvAllowList: [],
    } as T
  }
  const { reloadConfig } = await import('./configStore.ts')
  await reloadConfig()
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(() => <HooksSettings />, host as unknown as HTMLElement)
  await until(() => host.querySelectorAll('.settings-block').length === 4)
  const section = (event: string) =>
    Array.from(host.querySelectorAll<HTMLElement>('.settings-block')).find(
      (b) => b.querySelector('h3')?.textContent === event,
    )!
  return {
    host,
    puts,
    section,
    cards: (event: string) =>
      Array.from(section(event).querySelectorAll('.entry-card')).map((c) => [
        c.querySelector('.entry-name')?.textContent ?? '',
        c.querySelector('.entry-desc')?.textContent ?? '',
      ]),
    inputs: () => Array.from(host.querySelectorAll<HTMLInputElement>('.hook-edit input')),
    save: () => click(host.querySelector('.hook-edit-actions .btn-primary')!),
    done: () => {
      dispose()
      host.remove()
    },
  }
}

test('按时机分组列出：每个时机一个分区，条目显示命令、匹配规则与超时', async () => {
  const page = await mount([
    { event: 'Stop', command: 'run-tests.sh', timeout: 120 },
    { event: 'PreToolUse', command: 'guard.sh', matcher: 'run_command' },
    { event: 'PreToolUse', command: 'audit.sh' },
  ])
  try {
    expect(
      Array.from(page.host.querySelectorAll('.settings-block h3')).map((h) => h.textContent),
    ).toEqual(['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop'])
    expect(page.cards('PreToolUse')).toEqual([
      ['guard.sh', 'run_command'],
      ['audit.sh', '全部工具'],
    ])
    expect(page.cards('PostToolUse')).toEqual([])
    expect(page.cards('Stop')).toEqual([['run-tests.sh', '120 秒']])
  } finally {
    page.done()
  }
})

test('新增：在所选时机下填写命令与匹配规则后保存，追加到配置末尾', async () => {
  const page = await mount([{ event: 'Stop', command: 'run-tests.sh' }])
  try {
    click(page.section('PostToolUse').querySelector('.section-actions button')!)
    const [command, matcher, timeout] = page.inputs()
    type(command!, 'fmt.sh')
    type(matcher!, 'write_file|edit_file')
    type(timeout!, '30')
    page.save()
    expect(await until(() => page.puts.length === 1)).toBe(true)
    expect(page.puts[0]).toEqual([
      { event: 'Stop', command: 'run-tests.sh' },
      { event: 'PostToolUse', command: 'fmt.sh', matcher: 'write_file|edit_file', timeout: 30 },
    ])
    expect(await until(() => page.inputs().length === 0)).toBe(true)
    expect(page.cards('PostToolUse')).toEqual([['fmt.sh', 'write_file|edit_file · 30 秒']])
  } finally {
    page.done()
  }
})

test('UserPromptSubmit 与 Stop 的编辑区没有匹配规则', async () => {
  const page = await mount([])
  try {
    click(page.section('Stop').querySelector('.section-actions button')!)
    expect(page.inputs()).toHaveLength(2)
  } finally {
    page.done()
  }
})

test('修改：点击条目打开编辑区，保存后替换原位置的条目，保留停用状态', async () => {
  const page = await mount([
    { event: 'PreToolUse', command: 'a.sh' },
    { event: 'PreToolUse', command: 'b.sh', enabled: false },
  ])
  try {
    click(page.section('PreToolUse').querySelectorAll('.entry-main')[1]!)
    const [command] = page.inputs()
    expect(command!.value).toBe('b.sh')
    type(command!, 'c.sh')
    page.save()
    expect(await until(() => page.puts.length === 1)).toBe(true)
    expect(page.puts[0]).toEqual([
      { event: 'PreToolUse', command: 'a.sh' },
      { event: 'PreToolUse', command: 'c.sh', enabled: false },
    ])
  } finally {
    page.done()
  }
})

test('停用与启用：停用写入 enabled: false，重新启用时删除该字段', async () => {
  const page = await mount([{ event: 'Stop', command: 'notify.sh' }])
  try {
    const toggle = () => page.section('Stop').querySelector<HTMLInputElement>('.switch')!
    expect(toggle().checked).toBe(true)
    click(toggle())
    expect(await until(() => page.puts.length === 1)).toBe(true)
    expect(page.puts[0]).toEqual([{ event: 'Stop', command: 'notify.sh', enabled: false }])
    expect(await until(() => toggle().checked === false)).toBe(true)
    click(toggle())
    expect(await until(() => page.puts.length === 2)).toBe(true)
    expect(page.puts[1]).toEqual([{ event: 'Stop', command: 'notify.sh' }])
  } finally {
    page.done()
  }
})

test('删除：确认后从配置中移除；删除最后一条时提交空数组', async () => {
  const page = await mount([{ event: 'UserPromptSubmit', command: 'scan.sh' }])
  try {
    click(page.section('UserPromptSubmit').querySelector('[aria-label="删除钩子 scan.sh"]')!)
    const dialog = document.querySelector('.confirm-dialog')!
    expect(dialog.querySelector('.confirm-title')?.textContent).toBe('删除钩子「scan.sh」？')
    click(dialog.querySelector('.btn-primary')!)
    expect(await until(() => page.puts.length === 1)).toBe(true)
    expect(page.puts[0]).toEqual([])
    expect(await until(() => page.cards('UserPromptSubmit').length === 0)).toBe(true)
  } finally {
    page.done()
  }
})

test('保存失败：编辑区保留输入并显示服务端给出的原因，列表回到已保存的配置', async () => {
  const reason = '钩子第 1 项的 matcher 不是合法的正则表达式：Unterminated group'
  const page = await mount([], reason)
  try {
    click(page.section('PreToolUse').querySelector('.section-actions button')!)
    const [command, matcher] = page.inputs()
    type(command!, 'guard.sh')
    type(matcher!, '(')
    page.save()
    expect(
      await until(() => page.host.querySelector('.hook-edit-error')?.textContent === reason),
    ).toBe(true)
    expect(page.inputs()[0]!.value).toBe('guard.sh')
    expect(page.cards('PreToolUse')).toEqual([])
  } finally {
    page.done()
  }
})

/**
 * 原始失败形状：修改已有钩子时保存被服务端拒绝（422），编辑区回到原条目的内容，原因也不显示；
 * 编辑期间配置被重新读取（`config.changed`）时，已输入的内容同样被清空。
 */
test('修改已有钩子：保存失败或配置重新读取后，编辑区保留输入，失败时显示服务端给出的原因', async () => {
  const reason = '钩子第 1 项的 timeout 须为 1–600 的整数'
  const page = await mount([{ event: 'Stop', command: 'run-tests.sh' }], reason)
  try {
    click(page.section('Stop').querySelector('.entry-main')!)
    const [command, timeout] = page.inputs()
    expect(command!.value).toBe('run-tests.sh')
    type(command!, 'run-tests.sh --all')
    type(timeout!, '99999')
    const { reloadConfig } = await import('./configStore.ts')
    await reloadConfig()
    expect(page.inputs().map((i) => i.value)).toEqual(['run-tests.sh --all', '99999'])
    page.save()
    expect(
      await until(() => page.host.querySelector('.hook-edit-error')?.textContent === reason),
    ).toBe(true)
    expect(page.inputs().map((i) => i.value)).toEqual(['run-tests.sh --all', '99999'])
    expect(page.cards('Stop')).toEqual([])
  } finally {
    page.done()
  }
})
