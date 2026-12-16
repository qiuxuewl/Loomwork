/** 覆盖 `conversation/new-conversation.ts`：注册条件、参数校验、经端口新开会话与转交的结果与失败。 */

import { describe, expect, test } from 'bun:test'
import { Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { registerBuiltinTools } from '../index.ts'
import { newConversationTool } from './new-conversation.ts'
import { ConversationPort } from './port.ts'

function ctx(port: ConversationPort): ToolContext {
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv_1',
    runId: 'rn',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    state: new Map(),
    sink: null,
    port: new Ports([provide(ConversationPort, port)]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  } as unknown as ToolContext
}

describe('注册条件', () => {
  test('没有新开会话的端口时不注册，有端口时注册', () => {
    const without = new ToolRegistry()
    registerBuiltinTools(without)
    expect(without.list().some((s) => s.name === 'new_conversation')).toBe(false)

    const port: ConversationPort = { open: async () => ({ id: 'cv_2', title: '' }) }
    const withPort = new ToolRegistry()
    registerBuiltinTools(withPort, new Ports([provide(ConversationPort, port)]))
    expect(withPort.list().some((s) => s.name === 'new_conversation')).toBe(true)
  })
})

describe('新开会话', () => {
  test('把标题与第一条消息交给端口，返回新会话的 id 与标题', async () => {
    const opened: Parameters<ConversationPort['open']>[0][] = []
    const port: ConversationPort = {
      open: async (input) => {
        opened.push(input)
        return { id: 'cv_new', title: input.title }
      },
    }
    const r = await newConversationTool.fn(
      { title: ' 静态审计 ', message: ' 审计 src/ 的改动 ' },
      ctx(port),
    )
    expect(opened).toEqual([{ title: '静态审计', message: '审计 src/ 的改动', handoff: false }])
    expect(r.status).toBe('success')
    expect(r.data).toEqual({ conversationId: 'cv_new', title: '静态审计' })
    expect(r.subject).toBe('静态审计')
    expect(r.message).toBe('已新开会话「静态审计」，第一条消息已发送，新会话开始执行')
  })

  test('结果中的标题取端口返回的标题：未给出标题时为第一条消息的首行', async () => {
    const port: ConversationPort = { open: async () => ({ id: 'cv_new', title: '审计改动' }) }
    const r = await newConversationTool.fn({ title: ' ', message: '审计改动\n逐条列出' }, ctx(port))
    expect(r.data).toEqual({ conversationId: 'cv_new', title: '审计改动' })
    expect(r.subject).toBe('审计改动')
    expect(r.message).toContain('「审计改动」')
  })

  /**
   * 原始失败形状：本会话执行任务期间用户发来另一件事，模型只能另开一条会话处理新请求，
   * 或在本会话中继续原任务；无法把原任务交给新会话后在本会话处理新请求。
   */
  test('handoff 为真时交给端口转交，结果告知本会话不再继续该任务并继续处理其余内容', async () => {
    const opened: Parameters<ConversationPort['open']>[0][] = []
    const port: ConversationPort = {
      open: async (input) => {
        opened.push(input)
        return { id: 'cv_new', title: input.title }
      },
    }
    const r = await newConversationTool.fn(
      { title: '迁移脚本', message: '目标：完成迁移脚本。剩余计划：补测试。', handoff: true },
      ctx(port),
    )
    expect(opened).toEqual([
      { title: '迁移脚本', message: '目标：完成迁移脚本。剩余计划：补测试。', handoff: true },
    ])
    expect(r.status).toBe('success')
    expect(r.data).toEqual({ conversationId: 'cv_new', title: '迁移脚本' })
    expect(r.message).toBe(
      '该任务已转交到新会话「迁移脚本」，本会话不再继续该任务；继续处理其余待处理的内容，没有时向用户说明转交并结束本轮',
    )
  })

  test('handoff 不是 true 时按新开会话处理', async () => {
    const opened: Parameters<ConversationPort['open']>[0][] = []
    const port: ConversationPort = {
      open: async (input) => {
        opened.push(input)
        return { id: 'cv_new', title: input.title }
      },
    }
    await newConversationTool.fn({ title: '审计', message: '审计改动', handoff: 'true' }, ctx(port))
    expect(opened.map((o) => o.handoff)).toEqual([false])
  })

  test('没有第一条消息时不新开会话', async () => {
    let calls = 0
    const port: ConversationPort = {
      open: async () => {
        calls++
        return { id: 'cv_new', title: '' }
      },
    }
    const r = await newConversationTool.fn({ title: '审计', message: '  ' }, ctx(port))
    expect(r.status).toBe('failure')
    expect(calls).toBe(0)
  })

  test('端口失败时返回失败与原因', async () => {
    const port: ConversationPort = {
      open: async () => {
        throw new Error('本会话已不存在')
      },
    }
    const r = await newConversationTool.fn({ title: '审计', message: '审计改动' }, ctx(port))
    expect(r.status).toBe('failure')
    expect(r.message).toContain('本会话已不存在')
  })
})
