/**
 * 覆盖 `NewProjectDialog.tsx` 的创建结果：创建进行中关闭弹窗再打开时，上一次创建的结果不作用于新打开的弹窗。
 * 打开时的焦点见 `ConfirmDialog.test.tsx`。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click', 'input'])
})
afterAll(async () => {
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** 原始失败形状：创建进行中关闭弹窗再打开，上一次创建返回时关闭了新打开的弹窗，失败时把原因写入新弹窗。 */
test('创建进行中关闭再打开，上一次创建的成功或失败都不作用于新打开的弹窗', async () => {
  const { createSignal } = await import('solid-js')
  const { render } = await import('solid-js/web')
  const { NewProjectDialog } = await import('./NewProjectDialog.tsx')
  const [open, setOpen] = createSignal(true)
  let settle!: (failure?: Error) => void
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <NewProjectDialog
        open={open()}
        canPickFolder={false}
        onCreate={() =>
          new Promise<void>((resolve, reject) => {
            settle = (failure) => (failure ? reject(failure) : resolve())
          })
        }
        onClose={() => setOpen(false)}
      />
    ),
    host,
  )
  const button = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label)
  const startThenReopen = () => {
    const name = host.querySelector<HTMLInputElement>('.np-input')!
    name.value = '产品官网'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    button('创建工作区')!.click()
    button('取消')!.click()
    expect(open()).toBe(false)
    setOpen(true)
  }
  try {
    startThenReopen()
    settle(new Error('名称已被使用'))
    await tick()
    expect(host.querySelector('.np-error')?.textContent).toBe('')

    startThenReopen()
    settle()
    await tick()
    expect(open()).toBe(true)
    expect(button('创建工作区')).toBeDefined()
  } finally {
    dispose()
    host.remove()
  }
})
