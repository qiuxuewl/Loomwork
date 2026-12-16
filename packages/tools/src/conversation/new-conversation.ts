/**
 * 新开会话：新建一条显示在会话列表中的会话，并把交代的任务作为第一条消息发送。用于用户要求另开会话，
 * 以及把本会话正在执行的任务转交到新会话（`handoff`）。
 *
 * 与 `subagent` 的区别：子 agent 是本会话中的实体，不显示在会话列表中，产出作为回执送回本会话；
 * 新开的会话是一条独立的用户会话，用户在其中直接查看与继续，产出不送回本会话。
 *
 * 转交不复制本会话的历史：复制发生在本轮执行期间，副本中本轮记为已中断、正在执行的这次调用记为失败，
 * 新会话的历史以一次失败的转交结束。
 * 转交也不结束本轮：本轮可能还有其他待处理的内容（运行期间用户发来的新请求），由模型按工具结果继续处理。
 */

import type { ToolSpec } from '@qywork/agent'
import { ConversationPort } from './port.ts'

export const newConversationTool: ToolSpec = {
  name: 'new_conversation',
  deferred: {
    brief:
      '用户要求另开会话时使用；本会话执行任务期间用户发来无关的新请求时，用 handoff 把该任务转交到新会话',
  },
  description:
    '新建一条会话，显示在左侧会话列表中，并把 message 作为第一条消息发送到新会话，新会话随即开始执行。' +
    '用户要求新开、另开会话（新会话、新对话、分支会话）时使用。' +
    '本会话正在执行一项任务时，用户发来与之无关的新请求，或要求把该任务拆到新会话，传 handoff=true 把该任务转交到新会话：' +
    '本会话随即停止该任务，继续处理其余内容。对当前任务的补充与修正不转交。' +
    '新会话与本会话相互独立：它无法读取本会话的内容，背景与要求需写入 message；' +
    '转交时 message 写明任务目标、已完成的部分、剩余计划、相关文件路径与验收标准。' +
    '新会话的产出不送回本会话，由用户在新会话中查看与继续。' +
    '把任务交给他人执行、并需要在本会话收到结果时，使用 subagent。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '新会话的标题，概括它要做的事' },
      message: {
        type: 'string',
        description:
          '新会话的第一条消息。新会话无法读取本会话，背景、要求与相关文件路径需在此写完整。',
      },
      handoff: {
        type: 'boolean',
        description:
          '为 true 时把本会话正在执行的任务转交到新会话，本会话不再继续该任务；新会话的第一条消息前附本会话的标题',
      },
    },
    required: ['title', 'message'],
    additionalProperties: false,
  },
  verb: '新建',
  category: 'collab',
  facet: '协作',
  summary: '新开一条会话',
  targetExtractor: (a) => (typeof a.title === 'string' ? a.title : null),
  // 新会话沿用本会话的权限模式，其中的每次操作照常裁决；新开会话不会获得本会话不具备的权限。
  permissionEffect: 'internal_control',
  parallelSafe: false,

  requires: [ConversationPort],
  async fn(args, ctx) {
    const port = ctx.port(ConversationPort)
    if (!port) {
      // 正常情况下不会执行到此处：没有该端口时本工具不注册。
      return { status: 'failure' as const, message: '本次执行无法新开会话' }
    }
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    const message = typeof args.message === 'string' ? args.message.trim() : ''
    const handoff = args.handoff === true
    if (!message) return { status: 'failure' as const, message: '需写明发送到新会话的第一条消息' }
    try {
      const opened = await port.open({ title, message, handoff })
      return {
        status: 'success' as const,
        message: handoff
          ? `该任务已转交到新会话「${opened.title}」，本会话不再继续该任务；继续处理其余待处理的内容，没有时向用户说明转交并结束本轮`
          : `已新开会话「${opened.title}」，第一条消息已发送，新会话开始执行`,
        data: { conversationId: opened.id, title: opened.title },
        subject: opened.title,
      }
    } catch (err) {
      return {
        status: 'failure' as const,
        message: `新开会话失败：${err instanceof Error ? err.message : String(err)}`,
      }
    }
  },
}
