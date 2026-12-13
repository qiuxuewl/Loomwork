/**
 * 覆盖 `store/notify.ts` 与 `events/global.ts` 对 `conversation.attention` 的分派：窗口在前台与后台时的发送判定、
 * 标为 continuing 的一轮、开关与本机记录、合并与限频、桌面端经外壳的 `system_notify` 显示、浏览器中的 Web Notification
 * （权限的请求时机、已拒绝、点击打开会话）与正文中的一句结果。
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AttentionReason, ConversationAttentionEvent } from '@qywork/core'

let store: typeof import('./index.ts')
let notify: typeof import('./notify.ts')

/** 窗口状态：页面是否可见、窗口是否持有焦点。 */
let visible = false
let focused = false
/** 外壳收到的命令。 */
let invoked: { cmd: string; args: unknown }[] = []

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (visible ? 'visible' : 'hidden'),
  })
  document.hasFocus = () => focused
  store = await import('./index.ts')
  notify = await import('./notify.ts')
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

beforeEach(() => {
  jest.useFakeTimers()
  visible = false
  focused = false
  invoked = []
  localStorage.clear()
})

afterEach(() => {
  jest.useRealTimers()
  notify.setNotifyEnabled(true)
  leaveShell()
  Reflect.deleteProperty(globalThis, 'Notification')
  notify.resetNotifications()
})

/** 按桌面外壳的主窗口运行。 */
function enterShell(): void {
  ;(globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
    metadata: { currentWebview: { label: 'main' } },
    invoke: async (cmd: string, args: unknown) => {
      invoked.push({ cmd, args })
    },
  }
  notify.resetNotifications()
}

function leaveShell(): void {
  Reflect.deleteProperty(globalThis, '__TAURI_INTERNALS__')
}

/** 浏览器的 Web Notification 替身：记录创建的通知与权限请求。 */
function installBrowserNotification(initial: NotificationPermission) {
  const shown: {
    title: string
    options: NotificationOptions
    closed: boolean
    onclick: (() => void) | null
  }[] = []
  let requests = 0
  class FakeNotification {
    static permission: NotificationPermission = initial
    static requestPermission = async () => {
      requests += 1
      FakeNotification.permission = 'granted'
      return 'granted' as NotificationPermission
    }
    onclick: (() => void) | null = null
    constructor(title: string, options: NotificationOptions) {
      const record = { title, options, closed: false, onclick: null as (() => void) | null }
      shown.push(record)
      Object.defineProperty(this, 'onclick', {
        set: (fn: () => void) => {
          record.onclick = fn
        },
      })
      this.close = () => {
        record.closed = true
      }
    }
    close: () => void = () => {}
  }
  ;(globalThis as Record<string, unknown>).Notification = FakeNotification
  notify.resetNotifications()
  return { shown, requests: () => requests }
}

function attention(
  conversationId: string,
  reason: AttentionReason = 'finished',
  extra: Partial<ConversationAttentionEvent> = {},
): ConversationAttentionEvent {
  return {
    type: 'conversation.attention',
    conversationId: conversationId as never,
    workspace: { id: 'ws_here' as never, rootPath: 'C:/here', name: 'here' },
    title: conversationId === 'cv_a' ? '整理报表' : '修复登录',
    reason,
    ...extra,
  }
}

const notified = () => invoked.filter((c) => c.cmd === 'system_notify').map((c) => c.args)

describe('发送判定', () => {
  test('窗口在后台时显示一条通知：标题为会话标题，正文为一句结果；窗口在前台时不显示', () => {
    enterShell()
    notify.noteAttention(attention('cv_a'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toEqual([{ title: '整理报表', body: '已完成' }])

    visible = true
    focused = true
    jest.advanceTimersByTime(notify.NOTIFY_MIN_GAP_MS)
    notify.noteAttention(attention('cv_b'))
    jest.advanceTimersByTime(notify.NOTIFY_MIN_GAP_MS)
    expect(notified()).toHaveLength(1)
  })

  test('页面可见但窗口没有焦点（被其他窗口遮挡）时显示', () => {
    enterShell()
    visible = true
    notify.noteAttention(attention('cv_a'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toHaveLength(1)
  })

  test('到达之后、显示之前窗口回到前台：不显示', () => {
    enterShell()
    notify.noteAttention(attention('cv_a'))
    visible = true
    focused = true
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toEqual([])
  })

  test('标为 continuing 的一轮不显示', () => {
    enterShell()
    notify.noteAttention(attention('cv_a', 'finished', { continuing: true }))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toEqual([])
  })

  test('开关关闭时不显示；开关记录在本机存储中，缺省为开启', () => {
    enterShell()
    expect(notify.notifyEnabled()).toBe(true)
    notify.setNotifyEnabled(false)
    expect(localStorage.getItem('qywork.notify')).toBe('off')
    notify.noteAttention(attention('cv_a'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toEqual([])
    notify.setNotifyEnabled(true)
    expect(localStorage.getItem('qywork.notify')).toBeNull()
    notify.noteAttention(attention('cv_a'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toHaveLength(1)
  })

  test('经事件表分派：applyEvent 收到的 conversation.attention 交给通知', () => {
    enterShell()
    store.applyEvent({ seq: 1, at: 0, event: attention('cv_a', 'goal_completed') })
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toEqual([{ title: '整理报表', body: '目标已达成' }])
  })
})

describe('合并与限频', () => {
  test('同一时刻到达的多条合并为一条；同一会话只保留最新的一条', () => {
    enterShell()
    notify.noteAttention(attention('cv_a', 'goal_stopped', { detail: '上一轮出错' }))
    notify.noteAttention(attention('cv_b', 'failed', { detail: '鉴权失败\n第二行' }))
    notify.noteAttention(attention('cv_a', 'failed', { detail: '鉴权失败' }))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toEqual([
      { title: '2 个会话', body: '修复登录：出错：鉴权失败\n整理报表：出错：鉴权失败' },
    ])
  })

  test('两条通知至少间隔 NOTIFY_MIN_GAP_MS，期间到达的事项合并进下一条', () => {
    enterShell()
    notify.noteAttention(attention('cv_a'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toHaveLength(1)

    notify.noteAttention(attention('cv_b'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    notify.noteAttention(attention('cv_a', 'awaiting_user', { detail: '需要登录凭据' }))
    jest.advanceTimersByTime(notify.NOTIFY_MIN_GAP_MS - notify.NOTIFY_BATCH_MS * 2)
    expect(notified()).toHaveLength(1)
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(notified()).toEqual([
      { title: '整理报表', body: '已完成' },
      { title: '2 个会话', body: '修复登录：已完成\n整理报表：等待用户回复：需要登录凭据' },
    ])
  })
})

describe('浏览器', () => {
  test('使用 Web Notification，各条使用同一标签；点击时窗口回到前台并打开该会话', async () => {
    const browser = installBrowserNotification('granted')
    const api = store.client.api
    store.client.api = (() => new Promise(() => {})) as typeof api
    const focus = window.focus
    let focusedByClick = 0
    window.focus = () => {
      focusedByClick += 1
    }
    try {
      store.setWorkspace({ id: 'ws_here', root: 'C:/here', name: 'here' })
      notify.noteAttention(attention('cv_b', 'failed', { detail: '鉴权失败' }))
      jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
      expect(browser.shown.map((n) => [n.title, n.options])).toEqual([
        ['修复登录', { body: '出错：鉴权失败', tag: 'qywork-attention' }],
      ])
      browser.shown[0]!.onclick?.()
      expect(focusedByClick).toBe(1)
      expect(browser.shown[0]!.closed).toBe(true)
      expect(store.state.activeConversation).toBe('cv_b')
    } finally {
      store.client.api = api
      window.focus = focus
      store.setState({ activeConversation: null })
    }
  })

  test('其他项目的会话：切换到该项目，并记为该项目中要打开的会话', async () => {
    const { readSession } = await import('../session.ts')
    const api = store.client.api
    const requests: { path: string; body: unknown }[] = []
    // 请求不返回：只检查发出的请求与记录。
    store.client.api = ((path: string, init?: RequestInit) => {
      requests.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null })
      return new Promise(() => {})
    }) as typeof api
    try {
      store.setWorkspace({ id: 'ws_other', root: 'C:/other', name: 'other' })
      void notify.openAttention(attention('cv_b'))
      await Promise.resolve()
    } finally {
      store.client.api = api
    }
    expect(readSession<string>('qywork.conversation:ws_here')).toBe('cv_b')
    expect(requests).toContainEqual({ path: '/api/workspaces', body: { path: 'C:/here' } })
  })

  test('尚未授权：不显示，用户下一次点击时请求权限；授权之后照常显示', async () => {
    const browser = installBrowserNotification('default')
    notify.noteAttention(attention('cv_a'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(browser.shown).toEqual([])
    expect(browser.requests()).toBe(0)

    window.dispatchEvent(new Event('pointerdown'))
    await Promise.resolve()
    await Promise.resolve()
    expect(browser.requests()).toBe(1)
    window.dispatchEvent(new Event('pointerdown'))
    expect(browser.requests()).toBe(1)

    jest.advanceTimersByTime(notify.NOTIFY_MIN_GAP_MS)
    notify.noteAttention(attention('cv_a'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    expect(browser.shown.map((n) => n.title)).toEqual(['整理报表'])
  })

  test('打开开关时请求权限', () => {
    const browser = installBrowserNotification('default')
    notify.setNotifyEnabled(false)
    notify.setNotifyEnabled(true)
    expect(browser.requests()).toBe(1)
  })

  test('已拒绝：标为已阻止，不显示也不再请求', () => {
    const browser = installBrowserNotification('denied')
    expect(notify.notifyBlocked()).toBe(true)
    notify.noteAttention(attention('cv_a'))
    jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    window.dispatchEvent(new Event('pointerdown'))
    expect(browser.shown).toEqual([])
    expect(browser.requests()).toBe(0)
  })

  test('构造通知时抛出（只允许经 Service Worker 显示的浏览器）：不抛出，此后按不支持处理', () => {
    installBrowserNotification('granted')
    ;(globalThis as Record<string, unknown>).Notification = Object.assign(
      () => {
        throw new TypeError('Illegal constructor')
      },
      { permission: 'granted', requestPermission: async () => 'granted' },
    )
    expect(() => {
      notify.noteAttention(attention('cv_a'))
      jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    }).not.toThrow()
    expect(notify.notifySupported()).toBe(false)
  })

  test('不支持 Web Notification（非安全上下文）：不可用，不显示', () => {
    notify.resetNotifications()
    expect(notify.notifySupported()).toBe(false)
    expect(() => {
      notify.noteAttention(attention('cv_a'))
      jest.advanceTimersByTime(notify.NOTIFY_BATCH_MS)
    }).not.toThrow()
  })
})

describe('一句结果', () => {
  test('带原因的结果取原因的首行，过长时截断；不带原因的结果忽略原因', () => {
    expect(notify.attentionResult({ reason: 'finished', detail: '不显示' })).toBe('已完成')
    expect(notify.attentionResult({ reason: 'failed' })).toBe('出错')
    expect(
      notify.attentionResult({ reason: 'goal_stopped', detail: '\n  仓库中没有测试\n其余' }),
    ).toBe('目标受阻：仓库中没有测试')
    const long = '甲'.repeat(100)
    expect(notify.attentionResult({ reason: 'awaiting_user', detail: long })).toBe(
      `等待用户回复：${'甲'.repeat(80)}…`,
    )
  })
})
