/**
 * 目标评估的输入与输出解析。覆盖范围：`goal/check.ts` 的 `parseGoalVerdict` 与 `goalTranscript`。
 * 评估请求的发送、记账与按结论改变目标由 `server/goal-loop.test.ts` 经真实链路覆盖。
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { DEFAULT_DENSITY } from '@qywork/ai'
import type { ConversationId } from '@qywork/core'
import {
  appendMessage,
  appendStep,
  createConversation,
  createRun,
  finishRun,
  Store,
  upsertWorkspace,
} from '@qywork/store'
import { goalTranscript, parseGoalVerdict } from './check.ts'

describe('解析评估结论', () => {
  test('取第一个 { 到最后一个 } 之间的 JSON，前后的说明文字不影响结果', () => {
    expect(
      parseGoalVerdict('判断如下：\n{"verdict":"met","reason":"测试全部通过"}\n以上。'),
    ).toEqual({
      verdict: 'met',
      reason: '测试全部通过',
    })
    expect(parseGoalVerdict('{"verdict":"impossible","reason":" 依赖不存在 "}')).toEqual({
      verdict: 'impossible',
      reason: '依赖不存在',
    })
  })

  /** 无法解析时返回 null，不推测结论：调用方记为评估失败并记录原文摘录。 */
  test.each([
    ['没有 JSON', '我认为还没有完成'],
    ['结论不是三种之一', '{"verdict":"done","reason":"x"}'],
    ['缺少原因', '{"verdict":"met"}'],
    ['原因为空', '{"verdict":"met","reason":"  "}'],
    ['JSON 不完整', '{"verdict":"met","reason":"x"'],
  ])('%s：返回 null', (_, text) => {
    expect(parseGoalVerdict(text)).toBeNull()
  })
})

describe('评估输入中的对话记录', () => {
  const stores: Store[] = []
  afterEach(() => {
    for (const s of stores.splice(0)) s.close()
  })

  /** 两轮对话：第一轮只有正文，第二轮读取了文件并回答。 */
  function fixture(): { store: Store; cv: ConversationId } {
    const store = new Store({ path: ':memory:' })
    stores.push(store)
    const ws = upsertWorkspace(store, '/ws', 'ws')
    const cv = createConversation(store, { workspaceId: ws.id, provider: 'p', model: 'm' }).id
    const round = (
      content: string,
      steps: (runId: Parameters<typeof appendStep>[1]['runId']) => void,
    ) => {
      const message = appendMessage(store, { conversationId: cv, role: 'user', content })
      const run = createRun(store, {
        conversationId: cv,
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        clientRequestId: content,
        userMessageId: message.id,
        messageIdUpperBound: message.id,
        contextSnapshot: [],
      })
      steps(run.id)
      finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
    }
    round('第一条：先看看代码', (runId) => {
      appendStep(store, {
        runId,
        seq: 1,
        kind: 'text',
        content: '最早的回答',
        providerBatchId: 'b1',
      })
    })
    round('第二条：读一下 a.txt', (runId) => {
      appendStep(store, {
        runId,
        seq: 1,
        kind: 'tool_action',
        toolName: 'read_file',
        toolCallId: 'call_1',
        providerBatchId: 'b2',
        status: 'success',
        payload: {
          kind: 'tool_result',
          args: { path: 'a.txt' },
          outcome: {
            status: 'success',
            executed: true,
            message: `文件内容：${'内容'.repeat(3000)}`,
          },
        },
      })
      appendStep(store, {
        runId,
        seq: 2,
        kind: 'text',
        content: '最新的回答',
        providerBatchId: 'b3',
      })
    })
    return { store, cv }
  }

  test('预算足够时按时间顺序包含用户消息、助手正文、工具调用与结果摘录', () => {
    const { store, cv } = fixture()
    const text = goalTranscript(store, cv, 100_000, DEFAULT_DENSITY)
    const order = [
      '第一条：先看看代码',
      '最早的回答',
      '第二条：读一下 a.txt',
      '【调用 read_file】',
      '最新的回答',
    ]
    const positions = order.map((part) => text.indexOf(part))
    expect(positions.every((p) => p >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
    expect(text).not.toContain('更早的内容已省略')
    // 工具结果只保留首尾摘录，注明省略的字符数。
    expect(text).toContain('省略')
    expect(text.length).toBeLessThan(6_000)
  })

  /** 超出预算时从最早的内容开始省略：评估依据的是最近的结果，较早的内容让位。 */
  test('超出预算时保留最近的内容，并注明更早的内容已省略', () => {
    const { store, cv } = fixture()
    const text = goalTranscript(store, cv, 30, DEFAULT_DENSITY)
    expect(text).toContain('最新的回答')
    expect(text).not.toContain('最早的回答')
    expect(text.startsWith('（更早的内容已省略）')).toBe(true)
  })
})
