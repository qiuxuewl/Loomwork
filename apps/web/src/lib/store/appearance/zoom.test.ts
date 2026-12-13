/**
 * 覆盖 `appearance/zoom.ts`：桌面外壳中启动时把本机记录的比例交给外壳的 `window_set_zoom`，命令返回后才完成；
 * 应用后更新当前比例与本机记录并交给外壳，连续应用按顺序交给外壳；外壳拒绝时记入运行日志、启动照常完成；
 * 浏览器中只记录取值，不调用外壳；比例范围与外壳的校验范围相同。
 */

import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { UI_ZOOM_RANGE } from '@qywork/core'

const saved = new Map<string, string>()
const reports: { message: string; fields: unknown }[] = []
mock.module('../client-log.ts', () => ({
  report: (_level: string, message: string, fields?: unknown) => reports.push({ message, fields }),
}))

/** 外壳收到的调用；`hold` 为真时调用挂起，直到测试调用 `release`。 */
let calls: { cmd: string; args: unknown }[] = []
let hold = false
let fail: string | null = null
const held: (() => void)[] = []
const release = () => {
  for (const resume of held.splice(0)) resume()
}

const g = globalThis as Record<string, unknown>
const previousStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

function enterShell(label = 'main') {
  g.__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label } },
    invoke: async (cmd: string, args: unknown) => {
      calls.push({ cmd, args })
      if (hold) await new Promise<void>((resume) => held.push(resume))
      if (fail) throw new Error(fail)
    },
  }
}

let zoom: typeof import('./zoom.ts')

beforeAll(async () => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => void saved.set(key, value),
    },
  })
  // 模块在加载时读取本机记录的比例，因此先写入再加载。
  saved.set('qywork.fontScale', '1.15')
  zoom = await import('./zoom.ts')
})

afterAll(() => {
  if (previousStorage) Object.defineProperty(globalThis, 'localStorage', previousStorage)
  else Reflect.deleteProperty(globalThis, 'localStorage')
  Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__')
})

beforeEach(() => {
  calls = []
  hold = false
  fail = null
  reports.length = 0
  Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__')
})

const zoomCalls = () => calls.filter((c) => c.cmd === 'window_set_zoom').map((c) => c.args)

test('桌面外壳中启动时把本机记录的比例交给外壳，命令返回之后才完成', async () => {
  enterShell()
  hold = true
  expect(zoom.uiZoom()).toBe(1.15)
  let done = false
  const started = zoom.initUiZoom().then(() => {
    done = true
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(zoomCalls()).toEqual([{ factor: 1.15 }])
  expect(done).toBe(false)
  release()
  await started
  expect(done).toBe(true)
})

test('应用后更新当前比例与本机记录，并把比例交给外壳', async () => {
  enterShell()
  zoom.applyUiZoom(1.3)
  expect(zoom.uiZoom()).toBe(1.3)
  expect(saved.get('qywork.fontScale')).toBe('1.3')
  await zoom.initUiZoom()
  expect(zoomCalls()).toEqual([{ factor: 1.3 }, { factor: 1.3 }])
})

test('连续应用时按顺序交给外壳：前一次返回之后才发出下一次', async () => {
  enterShell()
  hold = true
  zoom.applyUiZoom(1.35)
  zoom.applyUiZoom(1.4)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(zoomCalls()).toEqual([{ factor: 1.35 }])
  release()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(zoomCalls()).toEqual([{ factor: 1.35 }, { factor: 1.4 }])
  release()
  hold = false
  await zoom.initUiZoom()
  expect(zoomCalls().at(-1)).toEqual({ factor: 1.4 })
})

test('外壳拒绝时记入运行日志，启动照常完成', async () => {
  enterShell()
  fail = 'Command window_set_zoom not allowed by ACL'
  await zoom.initUiZoom()
  expect(reports).toEqual([
    {
      message: '界面缩放未能应用',
      fields: { factor: 1.4, error: 'Command window_set_zoom not allowed by ACL' },
    },
  ])
})

test('浏览器与内置浏览器的子视图中只记录取值，不调用外壳', async () => {
  for (const enter of [() => {}, () => enterShell('bt_5')]) {
    enter()
    await zoom.initUiZoom()
    zoom.applyUiZoom(1.5)
    expect(zoom.uiZoom()).toBe(1.5)
    expect(saved.get('qywork.fontScale')).toBe('1.5')
  }
  expect(calls).toEqual([])
})

test('比例范围与外壳 `window_set_zoom` 的校验范围相同', () => {
  const source = readFileSync(
    new URL('../../../../../desktop/src-tauri/src/zoom.rs', import.meta.url),
    'utf8',
  )
  const range = /ZOOM_RANGE: \(f64, f64\) = \(([\d.]+), ([\d.]+)\);/.exec(source)
  expect(range?.slice(1).map(Number)).toEqual([...UI_ZOOM_RANGE])
})
