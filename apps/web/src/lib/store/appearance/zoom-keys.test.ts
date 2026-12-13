/**
 * 覆盖 `appearance/zoom-keys.ts`：按键与操作的对应、每步的比例与范围，以及按键与滚轮经界面偏好修改界面缩放、
 * 已被其他监听处理的事件不再处理、不在桌面外壳中时不注册。
 */

import { afterAll, beforeAll, beforeEach, expect, mock, test } from 'bun:test'
import { UI_ZOOM_RANGE } from '@qywork/core'

let scale = 1
let desktop = true
const edits: number[] = []
mock.module('./zoom.ts', () => ({ uiZoom: () => scale }))
mock.module('./preferences.ts', () => ({
  editPreferences: (patch: { fontScale?: number }) => {
    if (patch.fontScale === undefined) return
    scale = patch.fontScale
    edits.push(patch.fontScale)
  },
}))
mock.module('../shell.ts', () => ({ isDesktopShell: () => desktop }))

type Listener = (e: Record<string, unknown>) => void
const listeners = new Map<string, Listener>()
const previous = {
  window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
  wheel: Object.getOwnPropertyDescriptor(globalThis, 'WheelEvent'),
}
let zoom: typeof import('./zoom-keys.ts')

beforeAll(async () => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (type: string, fn: Listener) => void listeners.set(type, fn),
      removeEventListener: (type: string) => void listeners.delete(type),
    },
  })
  Object.defineProperty(globalThis, 'WheelEvent', {
    configurable: true,
    value: { DOM_DELTA_PIXEL: 0, DOM_DELTA_LINE: 1, DOM_DELTA_PAGE: 2 },
  })
  zoom = await import('./zoom-keys.ts')
})

afterAll(() => {
  for (const [name, descriptor] of [
    ['window', previous.window],
    ['WheelEvent', previous.wheel],
  ] as const) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
})

beforeEach(() => {
  scale = 1
  desktop = true
  edits.length = 0
  listeners.clear()
})

const key = (k: string, over: Record<string, unknown> = {}) => ({
  key: k,
  ctrlKey: true,
  metaKey: false,
  altKey: false,
  defaultPrevented: false,
  ...over,
})
const wheel = (deltaY: number, over: Record<string, unknown> = {}) => {
  const e = {
    deltaY,
    deltaMode: 0,
    ctrlKey: true,
    defaultPrevented: false,
    preventDefault() {
      e.defaultPrevented = true
    },
    ...over,
  }
  return e
}
/** 按键的处理延后到本次事件的全部监听执行完之后。 */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5))

test('按键与操作的对应：Ctrl 或 Cmd 加 =、+、-、0，带 Alt 或不带修饰键时不响应', () => {
  expect(zoom.zoomKey(key('='))).toBe(1)
  expect(zoom.zoomKey(key('+'))).toBe(1)
  expect(zoom.zoomKey(key('-'))).toBe(-1)
  expect(zoom.zoomKey(key('0'))).toBe('reset')
  expect(zoom.zoomKey(key('=', { ctrlKey: false, metaKey: true }))).toBe(1)
  expect(zoom.zoomKey(key('=', { altKey: true }))).toBeNull()
  expect(zoom.zoomKey(key('=', { ctrlKey: false }))).toBeNull()
  expect(zoom.zoomKey(key('a'))).toBeNull()
})

test('每步改变 5%，不超出界面缩放的范围', () => {
  const [min, max] = UI_ZOOM_RANGE
  expect(zoom.steppedZoom(1, 1)).toBe(1.05)
  expect(zoom.steppedZoom(1.05, -1)).toBe(1)
  expect(zoom.steppedZoom(max, 1)).toBe(max)
  expect(zoom.steppedZoom(min, -1)).toBe(min)
})

test('按键经界面偏好修改界面缩放；Ctrl+0 回到 100%；到达上限后不再提交', async () => {
  zoom.bindZoomKeys()
  const press = listeners.get('keydown')!
  press(key('='))
  press(key('='))
  await settle()
  expect(edits).toEqual([1.05, 1.1])
  press(key('-'))
  await settle()
  expect(scale).toBe(1.05)
  press(key('0'))
  await settle()
  expect(scale).toBe(1)

  scale = UI_ZOOM_RANGE[1]
  edits.length = 0
  press(key('='))
  await settle()
  expect(edits).toEqual([])
})

test('预览或画布已处理的按键不再改变界面缩放', async () => {
  zoom.bindZoomKeys()
  const e = key('=')
  listeners.get('keydown')!(e)
  // 同一事件上排在后面的监听处理了该按键。
  e.defaultPrevented = true
  await settle()
  expect(edits).toEqual([])
})

test('Ctrl+滚轮：向上一格放大、向下一格缩小，并阻止页面滚动；不带 Ctrl 时不响应', () => {
  zoom.bindZoomKeys()
  const roll = listeners.get('wheel')!
  const up = wheel(-100)
  roll(up)
  expect(up.defaultPrevented).toBe(true)
  expect(scale).toBe(1.05)
  roll(wheel(100))
  expect(scale).toBe(1)

  const plain = wheel(-100, { ctrlKey: false })
  roll(plain)
  expect(plain.defaultPrevented).toBe(false)
  expect(scale).toBe(1)
})

test('触控板的小位移累计满一格才改变一次；元素自行处理过的滚轮不再处理', () => {
  zoom.bindZoomKeys()
  const roll = listeners.get('wheel')!
  roll(wheel(-40))
  roll(wheel(-40))
  expect(edits).toEqual([])
  roll(wheel(-40))
  expect(edits).toEqual([1.05])

  roll(wheel(-100, { defaultPrevented: true }))
  expect(edits).toEqual([1.05])
})

test('不在桌面外壳中时不注册：浏览器自身的页面缩放处理这组按键', () => {
  desktop = false
  zoom.bindZoomKeys()
  expect(listeners.size).toBe(0)
})

test('注销后移除两个监听', () => {
  const off = zoom.bindZoomKeys()
  expect([...listeners.keys()].sort()).toEqual(['keydown', 'wheel'])
  off()
  expect(listeners.size).toBe(0)
})
