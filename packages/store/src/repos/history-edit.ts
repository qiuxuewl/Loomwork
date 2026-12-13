/**
 * 会话历史的整体修改：撤回到一条用户消息之前。
 *
 * 以用户消息为界：一条用户消息连同它发起的轮次（`runs.user_message_id`）是一个完整的单位，
 * 不在一轮的中间截断。没有 `user_message_id` 的轮次（手动压缩）按发生时间归入相邻的两条消息之间。
 *
 * 调用方必须先确认会话没有运行中的轮次：撤回读取并改写 `runs` 与 `steps`，运行中的轮次仍在向这些行写入。
 * 截至一条用户消息的分支由调用方先复制整棵会话树（`fork/conversation.ts`），再对副本调用本函数。
 */

import type { ConversationId, Message, MessageId } from '@qywork/core'
import { readJson, type Store } from '../db.ts'
import { pruneRequestEnvelopes } from '../monitor/envelopes.ts'
import type { MessageRow } from '../rows.ts'
import { earliestCheckpoints, type FileCheckpoint } from './file-checkpoints.ts'

/** 以 JSON 数组传入一组 id，供 `IN (SELECT value FROM json_each(?))` 使用：id 的数量不受绑定参数个数的限制。 */
const list = (ids: readonly string[]): string => JSON.stringify(ids)

function idsOf(store: Store, sql: string, ...params: (string | number)[]): string[] {
  return store.db
    .query<{ id: string }, (string | number)[]>(sql)
    .all(...params)
    .map((r) => r.id)
}

function targetOf(
  store: Store,
  conversationId: ConversationId,
  messageId: MessageId,
): MessageRow | null {
  return store.db
    .query<MessageRow, [string, string]>(
      'SELECT * FROM messages WHERE conversation_id = ? AND id = ?',
    )
    .get(conversationId, messageId)
}

/**
 * 撤回到 `target` 之前时删除的轮次：该消息及其后的消息发起的轮次（`top`），以及其中的步骤逐层派发出的子会话轮次；
 * `sent` 是子会话轮次的发起消息（派发正文）。撤回与文件还原使用同一个范围。
 *
 * 只读取，不删除：派发关系经步骤查得，必须在删除轮次（步骤随之级联删除）之前一次求出。
 */
function rewindScope(
  store: Store,
  conversationId: ConversationId,
  target: MessageRow,
): { top: string[]; runs: string[]; sent: string[] } {
  const top = idsOf(
    store,
    `SELECT id FROM runs WHERE conversation_id = ?
     AND (user_message_id >= ? OR (user_message_id IS NULL AND created_at >= ?))`,
    conversationId,
    target.id,
    target.created_at,
  )
  const runs = [...top]
  const sent: string[] = []
  let wave = top
  while (wave.length > 0) {
    const dispatched = store.db
      .query<{ id: string; user_message_id: string | null }, [string]>(
        `SELECT id, user_message_id FROM runs WHERE dispatch_step_id IN (
           SELECT s.id FROM steps s WHERE s.run_id IN (SELECT value FROM json_each(?)))`,
      )
      .all(list(wave))
    for (const r of dispatched) if (r.user_message_id) sent.push(r.user_message_id)
    wave = dispatched.map((r) => r.id)
    runs.push(...wave)
  }
  return { top, runs, sent }
}

/**
 * 撤回到这条消息之前时可还原的文件：被删除的轮次（含子会话轮次）中文件工具修改过的每个路径，取其中最早的原内容。
 * 会话或消息不存在时返回 null。
 */
export function rewindFiles(
  store: Store,
  conversationId: ConversationId,
  messageId: MessageId,
): FileCheckpoint[] | null {
  const target = targetOf(store, conversationId, messageId)
  if (!target) return null
  return earliestCheckpoints(store, rewindScope(store, conversationId, target).runs)
}

/**
 * 撤回到一条用户消息之前：删除该消息、其后的全部消息与它们发起的轮次，返回被撤回的这条消息供调用方放回输入框。
 * 步骤、请求记录、中间资源与文件检查点随轮次经外键级联删除；用量账本（`usage_ledger`）没有外键，保持不变。
 * 文件不在此处还原：还原写入的是工作区，由调用方在调用本函数之前按 `rewindFiles` 完成。
 *
 * 一并处理三处随之失效的记录：
 * - 被删除的步骤派发出的子会话轮次（`runs.dispatch_step_id`）逐层删除，其后不再有任何轮次、且在撤回点之后创建的子会话整条删除；
 * - 撤回点之后的文件读取记录（`file_reads`）删除：对应的读取结果已不在历史中，保留时写入工具的「先读取」校验仍会通过；
 * - 压缩投影引用了被删除的消息、轮次、步骤或请求时清空：原始记录都保留在账本中，清空后按完整历史重建，超出窗口时重新压缩。
 *
 * 会话或消息不存在时返回 null，不修改任何记录。
 */
export function rewindConversation(
  store: Store,
  conversationId: ConversationId,
  messageId: MessageId,
): Message | null {
  return store.tx(() => {
    const target = targetOf(store, conversationId, messageId)
    if (!target) return null

    const messages = idsOf(
      store,
      'SELECT id FROM messages WHERE conversation_id = ? AND id >= ?',
      conversationId,
      messageId,
    )
    const { top, runs, sent } = rewindScope(store, conversationId, target)
    const steps = idsOf(
      store,
      'SELECT id FROM steps WHERE run_id IN (SELECT value FROM json_each(?))',
      list(top),
    )
    const requests = idsOf(
      store,
      'SELECT id FROM provider_requests WHERE run_id IN (SELECT value FROM json_each(?))',
      list(top),
    )

    store.db.query('DELETE FROM runs WHERE id IN (SELECT value FROM json_each(?))').run(list(runs))
    // 子会话轮次的发起消息是派发正文，随该轮次一并删除。
    store.db
      .query('DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))')
      .run(list(sent))
    store.db
      .query(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM conversations WHERE parent_conversation_id = ?1
           UNION ALL
           SELECT c.id FROM conversations c JOIN tree t ON c.parent_conversation_id = t.id)
         DELETE FROM conversations
         WHERE id IN (SELECT id FROM tree) AND created_at >= ?2
           AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = conversations.id)`,
      )
      .run(conversationId, target.created_at)

    store.db
      .query('DELETE FROM messages WHERE conversation_id = ? AND id >= ?')
      .run(conversationId, messageId)
    store.db
      .query('DELETE FROM file_reads WHERE conversation_id = ? AND read_at >= ?')
      .run(conversationId, target.created_at)

    const manifest = store.db
      .query<{ compaction_manifest: string | null }, [string]>(
        'SELECT compaction_manifest FROM conversations WHERE id = ?',
      )
      .get(conversationId)?.compaction_manifest
    const removed = [...messages, ...top, ...steps, ...requests]
    const stale = manifest ? removed.some((id) => manifest.includes(id)) : false
    store.db
      .query(
        `UPDATE conversations SET updated_at = ?${stale ? ', compaction_manifest = NULL' : ''} WHERE id = ?`,
      )
      .run(Date.now(), conversationId)

    pruneRequestEnvelopes(store)
    return {
      id: target.id,
      conversationId: target.conversation_id,
      role: target.role,
      content: target.content,
      attachments: readJson(target.attachments, [], 'messages.attachments'),
      origin: target.origin,
      createdAt: target.created_at,
    }
  })
}
