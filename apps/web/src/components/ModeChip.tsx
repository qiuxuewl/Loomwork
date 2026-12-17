/** 输入区工具栏的权限模式选择。 */

import { PERMISSION_MODE_LABELS, PERMISSION_MODES, type PermissionMode } from '@qywork/core'
import { createSignal, For, onCleanup, Show } from 'solid-js'
import { activeMode, setMode, state } from '../lib/store/index.ts'
import { AnchoredMenu } from './AnchoredMenu.tsx'
import { IconShield } from './Icons.tsx'

const TIPS: Readonly<Record<PermissionMode, string>> = {
  auto: '规则内直接放行，规则外逐次确认',
  full: '不做权限检查，也不限制路径；仍剥离凭证',
  plan: '只放行读取；计划经批准后切换模式',
}

/**
 * 当前会话的权限模式。
 *
 * 位于输入区而不是设置中：它决定该会话的放行级别，与「使用哪个模型」属于同一层级的决定，
 * 同样按会话保存，需要随时修改。运行中不禁用：之后的每次裁决即按新模式执行。
 *
 * 三种模式以菜单选择，不按点击轮换：轮换时从「自动审批」切到「计划」要经过「完全访问」。
 * 文案取 `PERMISSION_MODE_LABELS`，不显示 `auto` / `full` / `plan`：后者是协议中的字面量，不面向用户。
 */
export function ModeChip() {
  const [open, setOpen] = createSignal(false)
  const mode = () => activeMode() ?? 'auto'
  let wrapEl: HTMLDivElement | undefined
  let chipEl!: HTMLButtonElement

  // 在捕获阶段监听：菜单之外的点击可能被内部的 stopPropagation 拦截。按本组件的容器判定。
  const onDocDown = (e: MouseEvent) => {
    const t = e.target as Node | null
    if (!t || !wrapEl?.contains(t)) setOpen(false)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') setOpen(false)
  }
  document.addEventListener('mousedown', onDocDown, true)
  document.addEventListener('keydown', onKey)
  onCleanup(() => {
    document.removeEventListener('mousedown', onDocDown, true)
    document.removeEventListener('keydown', onKey)
  })

  return (
    <div class="mode-chip-wrap" ref={wrapEl}>
      <button
        ref={chipEl}
        class="mode-chip access"
        classList={{ full: mode() === 'full' }}
        type="button"
        disabled={!state.activeConversation}
        aria-haspopup="menu"
        aria-expanded={open()}
        data-tip={TIPS[mode()]}
        onClick={() => setOpen(!open())}
      >
        <IconShield size={13} />
        {PERMISSION_MODE_LABELS[mode()]}
      </button>
      <Show when={open()}>
        <AnchoredMenu class="anchored-menu mode-menu" anchor={chipEl} placement="above-start">
          <For each={PERMISSION_MODES}>
            {(m) => (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={m === mode()}
                onClick={() => {
                  setOpen(false)
                  if (m !== mode()) setMode(m)
                }}
              >
                {PERMISSION_MODE_LABELS[m]}
              </button>
            )}
          </For>
        </AnchoredMenu>
      </Show>
    </div>
  )
}
