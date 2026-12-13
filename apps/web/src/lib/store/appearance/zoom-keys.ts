/**
 * 界面缩放的快捷键与手势：Ctrl+= / Ctrl+- 每次改变 5%，Ctrl+0 回到 100%，Ctrl+滚轮每格改变 5%。
 * 修改的是界面偏好中的界面缩放（`preferences.ts` 的 `editPreferences`），与设置页的滑块是同一项，范围同为 `UI_ZOOM_RANGE`。
 *
 * 只在桌面外壳中注册：外壳的主窗口关闭了 WebView 自带的缩放快捷键（Tauri 的 `zoom_hotkeys_enabled` 默认为 false），
 * 由本模块经 `zoom.ts` 设置缩放比例。浏览器中这组按键由浏览器自身的页面缩放处理，两者同时生效时一次按键缩放两次。
 *
 * 预览与画布处理同一组按键与手势（`components/preview/zoom-input.ts`、`components/canvas/input/keyboard.ts`），
 * 它们处理过的事件已调用 preventDefault，此处不再处理：
 * - 按键：它们的监听同样注册在窗口上，先后顺序不定，因此延后到本次事件的全部监听执行完之后再判断。
 * - 滚轮：它们的监听注册在各自的元素上，事件冒泡到窗口时已经处理完。
 */

import { UI_ZOOM_RANGE } from '@qywork/core'
import { isDesktopShell } from '../shell.ts'
import { editPreferences } from './preferences.ts'
import { uiZoom } from './zoom.ts'

/** 每次按键或滚轮一格改变的比例。 */
export const ZOOM_STEP = 0.05

/** 滚轮累计到该像素数改变一次：鼠标滚轮一格约 100 像素，触控板捏合以连续的小位移送达。 */
const WHEEL_NOTCH = 100

/** 从 `scale` 起改变 `steps` 步后的比例：取整到百分之一，不超出 `UI_ZOOM_RANGE`。 */
export function steppedZoom(scale: number, steps: number): number {
  const [min, max] = UI_ZOOM_RANGE
  const next = Math.round((scale + steps * ZOOM_STEP) * 100) / 100
  return Math.min(max, Math.max(min, next))
}

/** 按键对应的操作：步数，或回到 100%；不是这组按键时为 null。 */
export function zoomKey(e: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
}): number | 'reset' | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null
  if (e.key === '=' || e.key === '+') return 1
  if (e.key === '-') return -1
  if (e.key === '0') return 'reset'
  return null
}

function change(action: number | 'reset'): void {
  const next = action === 'reset' ? 1 : steppedZoom(uiZoom(), action)
  if (next !== uiZoom()) editPreferences({ fontScale: next })
}

/** 在窗口上注册按键与滚轮，返回注销函数。不在桌面外壳中时不注册。 */
export function bindZoomKeys(): () => void {
  if (!isDesktopShell()) return () => {}

  const keydown = (e: KeyboardEvent) => {
    const action = zoomKey(e)
    if (action === null) return
    setTimeout(() => {
      if (!e.defaultPrevented) change(action)
    })
  }

  let travelled = 0
  // 必须设为 `passive: false` 才能阻止页面滚动。
  const wheel = (e: WheelEvent) => {
    if (!e.ctrlKey || e.defaultPrevented) return
    e.preventDefault()
    const unit =
      e.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 33
        : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? WHEEL_NOTCH
          : 1
    const moved = e.deltaY * unit
    // 方向改变时从头累计，上一方向未满一格的位移不抵消新方向。
    if (Math.sign(moved) !== Math.sign(travelled)) travelled = 0
    travelled += moved
    if (Math.abs(travelled) < WHEEL_NOTCH) return
    // 向上滚动（位移为负）放大。
    change(travelled < 0 ? 1 : -1)
    travelled = 0
  }

  window.addEventListener('keydown', keydown)
  window.addEventListener('wheel', wheel, { passive: false })
  return () => {
    window.removeEventListener('keydown', keydown)
    window.removeEventListener('wheel', wheel)
  }
}
