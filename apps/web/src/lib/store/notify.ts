/**
 * 系统通知：窗口不在前台时，把需要用户关注的事项（`conversation.attention`）显示为一条系统通知。
 *
 * - 事项由服务端判定（`server/attention/attention.ts`），此处只决定是否显示与如何显示：标为 `continuing` 的一轮、
 *   开关关闭、窗口在前台时不显示。前台指页面可见且窗口持有焦点，事项到达时与显示前各判定一次。
 * - 合并与限频：事项到达后等待 `NOTIFY_BATCH_MS` 再显示，期间到达的事项合并为一条；两条通知至少间隔
 *   `NOTIFY_MIN_GAP_MS`，期间到达的事项合并进下一条。同一会话只保留最新的一条事项。
 * - 桌面端经外壳的 `system_notify` 命令显示。外壳的通知插件在桌面端只提供显示，不提供点击回调，
 *   点击通知后的行为由操作系统决定。浏览器中使用 Web Notification，点击时把窗口带到前台并打开该会话。
 * - 浏览器的通知权限在需要时请求：打开开关时，以及首次需要显示而尚未授权时，在用户下一次点击或按键时请求
 *   （浏览器只在用户操作中弹出权限请求）。尚未授权时到达的事项不显示。
 * - 开关按设备记录在本机存储中，不随界面偏好同步：通知权限与是否需要通知都属于每一端自身。
 */

import type { AttentionReason, ConversationAttentionEvent } from '@qywork/core'
import { createSignal } from 'solid-js'
import { openConversationIn, selectConversation } from './actions.ts'
import { report } from './client-log.ts'
import { isDesktopShell, tauriInvoke } from './shell.ts'
import { workspace } from './ui.ts'

/** 事项到达后等待合并的时长（毫秒）。同一次收尾中先后发出的事项（目标停止与该轮）在此期间到达。 */
export const NOTIFY_BATCH_MS = 1500
/** 两条通知之间的最短间隔（毫秒）。 */
export const NOTIFY_MIN_GAP_MS = 10_000
/** 正文中一项内容的最大字数，超出部分以省略号代替。 */
const DETAIL_MAX = 80
/** 合并为一条时正文最多列出的会话数。 */
const LIST_MAX = 3
const PREF_KEY = 'qywork.notify'
/** 浏览器中各条通知使用同一个标签：新通知替换未关闭的旧通知，不在通知中心堆积。 */
const TAG = 'qywork-attention'

function readEnabled(): boolean {
  try {
    return localStorage.getItem(PREF_KEY) !== 'off'
  } catch {
    return true
  }
}

/**
 * 构造 Web Notification 时抛出过异常：Android 上的 Chrome 只允许经 Service Worker 显示通知，构造即抛出，
 * 而权限与 `Notification` 对象都存在。此后按不支持处理，不再尝试，设置中也不显示开关。
 */
let constructorFailed = false

const [enabled, setEnabled] = createSignal(readEnabled())
/** 浏览器的通知权限；不支持 Web Notification 或在桌面外壳中时为 null。 */
const [permission, setPermission] = createSignal<NotificationPermission | null>(browserPermission())

/** 「任务完成时通知」开关。默认开启。 */
export const notifyEnabled = enabled

/** 当前端能否显示系统通知：桌面外壳，或支持 Web Notification 的浏览器（要求安全上下文）。 */
export function notifySupported(): boolean {
  return isDesktopShell() || permission() !== null
}

/** 浏览器已拒绝通知权限：开关打开也不会显示。 */
export function notifyBlocked(): boolean {
  return permission() === 'denied'
}

export function setNotifyEnabled(on: boolean): void {
  setEnabled(on)
  try {
    if (on) localStorage.removeItem(PREF_KEY)
    else localStorage.setItem(PREF_KEY, 'off')
  } catch {
    // 保存失败只影响下次启动时恢复，本次修改已生效。
  }
  // 开关由用户点击打开，浏览器在此时允许弹出权限请求。
  if (on) requestPermission()
}

function browserPermission(): NotificationPermission | null {
  if (isDesktopShell() || constructorFailed || typeof Notification === 'undefined') return null
  return Notification.permission
}

function requestPermission(): void {
  if (permission() !== 'default') return
  void Notification.requestPermission().then(setPermission, () =>
    setPermission(browserPermission()),
  )
}

/** 用户下一次点击或按键时请求权限；未等待时为 null。 */
let gesture: (() => void) | null = null

function requestOnGesture(): void {
  if (gesture) return
  gesture = () => {
    stopWaitingGesture()
    requestPermission()
  }
  window.addEventListener('pointerdown', gesture, true)
  window.addEventListener('keydown', gesture, true)
}

function stopWaitingGesture(): void {
  if (!gesture) return
  window.removeEventListener('pointerdown', gesture, true)
  window.removeEventListener('keydown', gesture, true)
  gesture = null
}

function foreground(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus()
}

const RESULT: Record<AttentionReason, { text: string; withDetail: boolean }> = {
  finished: { text: '已完成', withDetail: false },
  failed: { text: '出错', withDetail: true },
  awaiting_user: { text: '等待用户回复', withDetail: true },
  goal_completed: { text: '目标已达成', withDetail: false },
  goal_stopped: { text: '目标受阻', withDetail: true },
}

/** 一条事项的结果：一句话，带原因时取原因的首行。 */
export function attentionResult(ev: Pick<ConversationAttentionEvent, 'reason' | 'detail'>): string {
  const { text, withDetail } = RESULT[ev.reason]
  const line = ev.detail?.trim().split('\n')[0]?.trim()
  if (!withDetail || !line) return text
  return `${text}：${line.length > DETAIL_MAX ? `${line.slice(0, DETAIL_MAX)}…` : line}`
}

/** 一条通知的标题与正文。多条事项合并时标题为会话数，正文逐行列出各会话的结果。 */
export function composeNotification(items: readonly ConversationAttentionEvent[]): {
  title: string
  body: string
} {
  if (items.length === 1) return { title: items[0]!.title, body: attentionResult(items[0]!) }
  const lines = items.slice(-LIST_MAX).map((ev) => `${ev.title}：${attentionResult(ev)}`)
  if (items.length > LIST_MAX) lines.unshift('…')
  return { title: `${items.length} 个会话`, body: lines.join('\n') }
}

/** 打开事项所属的会话：其他项目的会话先切换项目。 */
export async function openAttention(ev: ConversationAttentionEvent): Promise<void> {
  if (ev.workspace.id === workspace()?.id) await selectConversation(ev.conversationId)
  else await openConversationIn(ev.workspace, ev.conversationId)
}

const pending = new Map<string, ConversationAttentionEvent>()
let timer: ReturnType<typeof setTimeout> | undefined
let lastShownAt = Number.NEGATIVE_INFINITY

/** 收到一条需要用户关注的事项。 */
export function noteAttention(ev: ConversationAttentionEvent): void {
  if (ev.continuing || !enabled() || !notifySupported() || foreground()) return
  // 先删除再写入：同一会话的较新事项排在末尾，合并时按到达顺序列出。
  pending.delete(ev.conversationId)
  pending.set(ev.conversationId, ev)
  if (timer !== undefined) return
  timer = setTimeout(flush, Math.max(NOTIFY_BATCH_MS, lastShownAt + NOTIFY_MIN_GAP_MS - Date.now()))
}

function flush(): void {
  timer = undefined
  const items = [...pending.values()]
  pending.clear()
  if (!items.length || !enabled() || foreground()) return
  const { title, body } = composeNotification(items)
  const target = items.at(-1)!
  if (isDesktopShell()) {
    lastShownAt = Date.now()
    tauriInvoke('system_notify', { title, body }).catch((e: unknown) =>
      report('warn', '系统通知未能显示', { error: e instanceof Error ? e.message : String(e) }),
    )
    return
  }
  // 权限可能已在浏览器的网站设置中修改，显示前重新读取。
  setPermission(browserPermission())
  if (permission() !== 'granted') {
    if (permission() === 'default') requestOnGesture()
    return
  }
  let shown: Notification
  try {
    shown = new Notification(title, { body, tag: TAG })
  } catch (e) {
    constructorFailed = true
    setPermission(null)
    report('warn', '系统通知未能显示', { error: e instanceof Error ? e.message : String(e) })
    return
  }
  lastShownAt = Date.now()
  shown.onclick = () => {
    window.focus()
    shown.close()
    void openAttention(target)
  }
}

/** 丢弃尚未显示的事项、限频记录与等待中的权限请求，供测试隔离。 */
export function resetNotifications(): void {
  clearTimeout(timer)
  timer = undefined
  pending.clear()
  lastShownAt = Number.NEGATIVE_INFINITY
  stopWaitingGesture()
  constructorFailed = false
  setPermission(browserPermission())
}
