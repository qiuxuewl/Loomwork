/**
 * 界面缩放：桌面外壳的主窗口整页缩放，文字、方框、图标与间距一起变化，等同于浏览器的页面缩放。
 * 由外壳的 `window_set_zoom` 设置 WebView 自身的缩放比例（`apps/desktop/src-tauri/src/zoom.rs`）。
 *
 * - 权威是电脑上的界面偏好的 `fontScale` 字段（已落盘的名称），读取、推送与修改都经 `preferences.ts`；
 *   本机记录只用于连接之前的首次渲染，理由同主题（`../theme.ts`）。
 * - 只在桌面外壳中生效。浏览器中页面无法设置浏览器的缩放，由浏览器自带的页面缩放处理：本模块只记录取值，
 *   设置项与快捷键不提供（B5）。
 * - 不要改为乘到 `--fs-*` 上只放大文字：方框、行高与图标为固定像素，2 倍时 28px 的状态条中文字行高 38.4px。
 * - 交给外壳的页面坐标随之换算：Windows 上按 `devicePixelRatio`（`../../browser.ts` 的 `viewRect`），
 *   macOS 与 Linux 上按本比例（`../shell.ts` 的 `installShellDrop`）。
 */

import { UI_ZOOM_RANGE } from '@qywork/core'
import { createSignal } from 'solid-js'
import { report } from '../client-log.ts'
import { isDesktopShell, tauriInvoke } from '../shell.ts'

const UI_ZOOM_KEY = 'qywork.fontScale'

function readUiZoom(): number {
  try {
    const saved = Number(localStorage.getItem(UI_ZOOM_KEY))
    return saved >= UI_ZOOM_RANGE[0] && saved <= UI_ZOOM_RANGE[1] ? saved : 1
  } catch {
    return 1
  }
}

const [uiZoom, setUiZoomSignal] = createSignal(readUiZoom())

export { uiZoom }

/**
 * 交给外壳的调用依次执行：连续按键或滚轮时多次调用同时发出，先发出的后到达时，窗口停在较早的比例上。
 * 失败时记入运行日志，不抛出：启动时入口等待它之后才渲染。
 */
let applying: Promise<void> = Promise.resolve()

function setWindowZoom(factor: number): Promise<void> {
  applying = applying.then(() =>
    tauriInvoke<void>('window_set_zoom', { factor }).catch((e: unknown) =>
      report('warn', '界面缩放未能应用', {
        factor,
        error: e instanceof Error ? e.message : String(e),
      }),
    ),
  )
  return applying
}

/**
 * 把本机记录的比例交给外壳。入口等待它完成之后再 `render()`：外壳的命令在主线程上同步设置缩放比例后才返回，
 * 首帧之前页面只有背景色，先以 100% 显示再跳变的只有空白页。比例为 1 时同样调用：窗口的初始比例不由本模块决定。
 */
export function initUiZoom(): Promise<void> {
  if (!isDesktopShell()) return Promise.resolve()
  return setWindowZoom(uiZoom())
}

/** 应用一个比例并写入本机记录。只由 `preferences.ts` 调用。 */
export function applyUiZoom(scale: number): void {
  setUiZoomSignal(scale)
  try {
    localStorage.setItem(UI_ZOOM_KEY, String(scale))
  } catch {
    // 写入失败只影响下次启动时的首次渲染，本次修改已生效。
  }
  if (isDesktopShell()) void setWindowZoom(scale)
}
