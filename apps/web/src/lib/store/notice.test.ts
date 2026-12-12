/**
 * 覆盖 `state.notice`（会话流末尾的回执）的清除时机：`actions.ts` 中用户操作发出的指令、
 * `connection.ts` 的连接恢复与无法补发缺口时的重新读取、`panel-share.ts` 的同步通知。
 *
 * 原始失败形状：运行中执行 `/compact` 被拒绝（「该会话正在执行，请先中断再压缩」），运行结束后再次压缩成功，
 * 回执仍留在会话流末尾；断线时点击停止得到「连接已断开，正在重新连接」，重新连接后回执仍在。
 */

import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

let store: typeof import('./index.ts')
let connection: typeof import('./connection.ts')

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  store = await import('./index.ts')
  connection = await import('./connection.ts')
})

afterEach(() => {
  store.setState({ notice: null, activeConversation: null })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

/** 以替身替换 `client.send`，记录发出的指令类型，返回恢复函数。 */
function captureSend(sent: string[]): () => void {
  const client = store.client as unknown as { send: (cmd: { type: string }) => boolean }
  const original = client.send
  client.send = (cmd) => {
    sent.push(cmd.type)
    return true
  }
  return () => {
    client.send = original
  }
}

test('压缩被拒绝后再次压缩：新的指令发出时清除上一次的拒绝回执', () => {
  store.setState({ activeConversation: 'cv_1' })
  store.applyRejected({
    type: 'command.rejected',
    command: 'conversation.compact',
    reason: 'conflict',
    message: '该会话正在执行，请先中断再压缩',
  })
  expect(store.state.notice?.message).toBe('该会话正在执行，请先中断再压缩')

  const sent: string[] = []
  const restore = captureSend(sent)
  try {
    expect(store.compactContext()).toBe(true)
  } finally {
    restore()
  }
  expect(sent).toEqual(['conversation.compact'])
  expect(store.state.notice).toBeNull()
})

test.each([
  ['停止', () => store.interrupt()],
  ['切换模型', () => store.setModel('p', 'm')],
  ['切换权限模式', () => store.setMode('full')],
  ['修改跟进消息的去向', () => store.steerFollowUp('fu_1', true)],
  ['删除跟进消息', () => store.dropFollowUp('fu_1')],
  ['停止后台命令', () => store.stopBackgroundCommand('cmd_1')],
  ['停止子 agent', () => store.stopSubagent('sa_1')],
  ['发送消息', () => store.sendMessage('继续')],
] as const)('%s：发出指令时清除上一次操作的回执', (_name, act) => {
  store.setState({
    activeConversation: 'cv_1',
    notice: { message: '本轮已结束', reason: 'conflict' },
  })
  const sent: string[] = []
  const restore = captureSend(sent)
  try {
    act()
  } finally {
    restore()
    store.setState('busyConversations', [])
  }
  expect(sent).toHaveLength(1)
  expect(store.state.notice).toBeNull()
})

test('指令发出后被拒绝：回执显示本次的拒绝原因', () => {
  store.setState({ activeConversation: 'cv_1' })
  const sent: string[] = []
  const restore = captureSend(sent)
  try {
    store.interrupt()
  } finally {
    restore()
  }
  store.applyRejected({
    type: 'command.rejected',
    command: 'conversation.interrupt',
    reason: 'conflict',
    message: '本轮已结束',
  })
  expect(store.state.notice?.message).toBe('本轮已结束')
})

test('断线时被拒绝的指令：重新连接后清除「连接已断开」的回执，其他回执保留', () => {
  store.applyRejected({
    type: 'command.rejected',
    command: 'conversation.interrupt',
    reason: 'not_ready',
    message: '连接已断开，正在重新连接',
  })
  connection.onConnectionState('reconnecting', '1 秒后重试')
  expect(store.state.notice?.message).toBe('连接已断开，正在重新连接')
  connection.onConnectionState('ready')
  expect(store.state.notice).toBeNull()

  store.setState('notice', { message: '本轮已结束', reason: 'conflict' })
  connection.onConnectionState('reconnecting', '1 秒后重试')
  connection.onConnectionState('ready')
  expect(store.state.notice?.message).toBe('本轮已结束')
})

test('无法补发断线期间的事件时，文件视图与画布按失效序号重新读取', () => {
  store.setState({ fileVersion: 3, fileTouched: ['a.md'], canvasVersion: 5 })
  connection.onResync()
  expect(store.state.fileVersion).toBe(4)
  expect(store.state.fileTouched).toBeNull()
  expect(store.state.canvasVersion).toBe(6)
})
