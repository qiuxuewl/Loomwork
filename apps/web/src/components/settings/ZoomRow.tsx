import { UI_ZOOM_RANGE } from '@qywork/core'
import { createSignal, Show } from 'solid-js'
import { editPreferences, isDesktopShell, uiZoom } from '../../lib/store/index.ts'
import { Row } from './Row.tsx'

/**
 * 「界面缩放」：主窗口整页缩放的比例（`store/appearance/zoom.ts`），以百分比显示。
 *
 * 松开滑块时应用一次，拖动过程中只更新右侧的读数。不要改为拖动中即时应用：整页缩放改变滑块在屏幕上的位置与长度，
 * 指针不动时对应的取值随之改变，比例在两端之间来回跳动。
 * 只在桌面外壳中显示（B5）：浏览器中页面无法设置浏览器的缩放，由浏览器自带的页面缩放处理。
 */
export function ZoomRow() {
  const [dragging, setDragging] = createSignal<number | null>(null)
  const percent = () => dragging() ?? Math.round(uiZoom() * 100)
  return (
    <Show when={isDesktopShell()}>
      <Row label="界面缩放">
        <div class="personal-slider">
          <input
            type="range"
            aria-label="界面缩放"
            min={UI_ZOOM_RANGE[0] * 100}
            max={UI_ZOOM_RANGE[1] * 100}
            step={1}
            value={percent()}
            onInput={(e) => setDragging(Number(e.currentTarget.value))}
            onChange={(e) => {
              const next = Number(e.currentTarget.value) / 100
              // 先应用再清除拖动值：顺序颠倒时滑块与读数在两次更新之间回到旧值。
              if (next !== uiZoom()) editPreferences({ fontScale: next })
              setDragging(null)
            }}
          />
          <span class="personal-slider-value">{percent()}%</span>
        </div>
      </Row>
    </Show>
  )
}
