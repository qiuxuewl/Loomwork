/**
 * 覆盖 `ConfirmDialog.tsx` 与 `NewProjectDialog.tsx` 打开时的焦点：确认框把焦点移到「取消」，Tab 只在对话框的按钮之间循环，
 * 关闭后焦点回到打开前的元素；新建工作区弹窗打开时焦点在名称输入框。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
})
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

/** 在当前焦点元素上按下一个键。 */
function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  ;(document.activeElement ?? document).dispatchEvent(event)
  return event
}

/** 原始失败形状：确认框标为模态，打开后焦点仍停留在触发按钮上，Tab 移到确认框之外的控件。 */
test('确认框打开时焦点移到「取消」，Tab 在按钮之间循环，Esc 关闭后焦点回到触发按钮', async () => {
  const { createSignal } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { ConfirmDialog } = await import('./ConfirmDialog.tsx')
  const [open, setOpen] = createSignal(false)
  const trigger = document.createElement('button')
  const after = document.createElement('button')
  const host = document.createElement('div')
  document.body.append(trigger, host, after)
  const dispose = render(
    () => (
      <ConfirmDialog
        open={open()}
        title="删除会话？"
        confirmLabel="删除"
        danger
        onConfirm={() => setOpen(false)}
        onCancel={() => setOpen(false)}
      />
    ),
    host,
  )
  try {
    trigger.focus()
    setOpen(true)
    const buttons = host.querySelectorAll<HTMLButtonElement>('.confirm-dialog button')
    const cancel = buttons[0]!
    const confirm = buttons[1]!
    expect(document.activeElement).toBe(cancel)
    expect(press('Tab').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(confirm)
    press('Tab')
    expect(document.activeElement).toBe(cancel)
    press('Tab', { shiftKey: true })
    expect(document.activeElement).toBe(confirm)
    press('Escape')
    expect(open()).toBe(false)
    expect(document.activeElement).toBe(trigger)
  } finally {
    dispose()
    trigger.remove()
    after.remove()
    host.remove()
  }
})

/** 原始失败形状：新建工作区弹窗打开后焦点不在弹窗内，需先用鼠标点击名称输入框才能输入。 */
test('新建工作区弹窗打开时焦点在名称输入框', async () => {
  const { createSignal } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { NewProjectDialog } = await import('./NewProjectDialog.tsx')
  const [open, setOpen] = createSignal(false)
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <NewProjectDialog
        open={open()}
        canPickFolder={false}
        onCreate={async () => {}}
        onClose={() => setOpen(false)}
      />
    ),
    host,
  )
  try {
    setOpen(true)
    expect(document.activeElement).toBe(host.querySelector('.np-input'))
  } finally {
    dispose()
    host.remove()
  }
})
