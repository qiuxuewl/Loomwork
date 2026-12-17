/**
 * 覆盖 `ModeChip.tsx`：输入区的权限模式选择有「自动审批」「完全访问」「计划」三项，选择后经 `conversation.setMode`
 * 请求修改，显示等待服务端广播后更新；完全访问以醒目样式标出。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ClientCommand } from '@qywork/core'

beforeAll(() => GlobalRegistrator.register({ url: 'http://localhost/' }))
afterAll(async () => {
  const store = await import('../lib/store/index.ts')
  store.setState({ activeConversation: null, conversations: [], views: {} })
  document.body.replaceChildren()
  await GlobalRegistrator.unregister()
})

test('三种模式可选，选择计划发出切换指令；模式由会话行决定', async () => {
  const { render } = await import('solid-js/web')
  const store = await import('../lib/store/index.ts')
  const { ModeChip } = await import('./ModeChip.tsx')
  store.setState({
    activeConversation: 'cv_mode',
    conversations: [{ id: 'cv_mode', mode: 'auto', title: '' } as never],
  })
  const sent: ClientCommand[] = []
  const before = store.client.send
  store.client.send = (cmd) => {
    sent.push(cmd)
    return true
  }
  const host = document.createElement('div')
  document.body.append(host)
  const stop = render(() => <ModeChip />, host as unknown as HTMLElement)
  try {
    const chip = host.querySelector('.mode-chip') as HTMLButtonElement
    expect(chip.textContent).toBe('自动审批')
    chip.click()
    const items = [...document.querySelectorAll('.mode-menu > button')] as HTMLButtonElement[]
    expect(items.map((b) => b.textContent)).toEqual(['自动审批', '完全访问', '计划'])
    expect(items.map((b) => b.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false'])

    items[2]!.click()
    expect(sent).toEqual([
      { type: 'conversation.setMode', conversationId: 'cv_mode' as never, mode: 'plan' },
    ])
    expect(document.querySelector('.mode-menu')).toBeNull()
    // 显示不做乐观更新：服务端广播 `conversation.updated` 改写会话行之后才变化。
    expect(chip.textContent).toBe('自动审批')
    store.setState('conversations', 0, 'mode', 'plan')
    expect(chip.textContent).toBe('计划')
    store.setState('conversations', 0, 'mode', 'full')
    expect(chip.classList.contains('full')).toBe(true)
  } finally {
    ;(store.client as unknown as { send: typeof before }).send = before
    stop()
    host.remove()
  }
})
