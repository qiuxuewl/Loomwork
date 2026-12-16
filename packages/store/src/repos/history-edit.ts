/**
 * 会话历史的整体修改：撤回到一条用户输入之前。
 *
 * 撤回点有两种：一条用户消息，连同它发起的轮次（`runs.user_message_id`）是一个完整的单位，整轮删除；
 * 运行中注入当前轮次的一条用户输入（`INJECTED_INPUT_SQL` 的步骤），该轮在这条输入处截断，其前的步骤保留。
 * 没有 `user_message_id` 的轮次（手动压缩）按发生时间归入相邻的两条消息之间。两种撤回点使用同一个范围求法与同一段删除。
 *
 * 调用方必须先确认会话没有运行中的轮次：撤回读取并改写 `runs` 与 `steps`，运行中的轮次仍在向这些行写入。
 * 截至一条用户消息的分支由调用方先复制整棵会话树（`fork/conversation.ts`），再对副本调用本函数。
 */

import type {
  Attachment,
  ConversationId,
  MediaSpend,
  MessageId,
  RunInterruption,
  RunUsage,
  StepId,
} from '@qywork/core'

type UsageTurn = RunUsage['turns'][number]

import { readJson, type Store, writeJson } from '../db.ts'
import { listConversationTreeIds } from '../fork/tree.ts'
import { pruneRequestEnvelopes } from '../monitor/envelopes.ts'
import type { MessageRow } from '../rows.ts'
import { earliestCheckpoints, type FileCheckpoint } from './file-checkpoints.ts'
import { INJECTED_INPUT_SQL } from './steps.ts'

/** 以 JSON 数组传入一组 id，供 `IN (SELECT value FROM json_each(?))` 使用：id 的数量不受绑定参数个数的限制。 */
const list = (ids: readonly string[]): string => JSON.stringify(ids)

function idsOf(store: Store, sql: string, ...params: (string | number)[]): string[] {
  return store.db
    .query<{ id: string }, (string | number)[]>(sql)
    .all(...params)
    .map((r) => r.id)
}

/** 撤回后放回输入框的正文与附件。 */
export interface RewoundInput {
  content: string
  attachments: Attachment[]
}

/** 撤回点：其后（含自身）的内容全部删除。 */
interface RewindPoint {
  /** 撤回点的时刻。此后的文件读取记录、子会话，以及被截断的一轮中此后的请求、资源与评估按它判定。 */
  at: number
  /** 消息的删除下界：撤回点为消息时含该消息（`>=`），为注入输入时是该轮的发起消息之后（`>`）。 */
  after: { messageId: string; inclusive: boolean }
  /** 撤回点为注入输入时，被截断的一轮与该输入的 seq；为消息时为 null。 */
  cut: { runId: string; seq: number } | null
  input: RewoundInput
}

/**
 * 按 id 求撤回点：本会话的用户消息，或本会话某一轮中注入的用户输入（没有发起消息的轮次除外）。
 * 其他 id（其他会话的消息、工具或正文等步骤、回执与执行事实）返回 null。
 */
function pointOf(store: Store, conversationId: ConversationId, id: string): RewindPoint | null {
  const message = store.db
    .query<MessageRow, [string, string]>(
      'SELECT * FROM messages WHERE conversation_id = ? AND id = ?',
    )
    .get(conversationId, id)
  if (message) {
    return {
      at: message.created_at,
      after: { messageId: message.id, inclusive: true },
      cut: null,
      input: {
        content: message.content,
        attachments: readJson(message.attachments, [], 'messages.attachments'),
      },
    }
  }
  const step = store.db
    .query<
      {
        run_id: string
        seq: number
        content: string | null
        attachments: string | null
        created_at: number
        user_message_id: string
      },
      [string, string]
    >(
      // 附件在 SQL 中取出：payload 不是合法 JSON 时按没有附件处理，与 `INJECTED_INPUT_SQL` 的判定一致。
      `SELECT s.run_id, s.seq, s.content, s.created_at, r.user_message_id,
         json_extract(CASE WHEN json_valid(s.payload) THEN s.payload END, '$.attachments') AS attachments
       FROM (SELECT * FROM steps WHERE id = ? AND ${INJECTED_INPUT_SQL}) s
       JOIN runs r ON r.id = s.run_id
       WHERE r.conversation_id = ? AND r.user_message_id IS NOT NULL`,
    )
    .get(id, conversationId)
  if (!step) return null
  return {
    at: step.created_at,
    after: { messageId: step.user_message_id, inclusive: false },
    cut: { runId: step.run_id, seq: step.seq },
    input: {
      content: step.content ?? '',
      attachments: readJson<Attachment[]>(step.attachments, [], 'steps.payload'),
    },
  }
}

interface RewindScope {
  /** 整轮删除的本会话轮次。 */
  top: string[]
  /** 整轮删除的全部轮次：`top` 与其中的步骤逐层派发出的子会话轮次。 */
  runs: string[]
  /** 子会话轮次的发起消息（派发正文）。 */
  sent: string[]
  /** 被截断的一轮中删除的步骤：seq 不小于注入点的步骤。 */
  cutSteps: string[]
}

/**
 * 撤回到 `point` 时删除的范围。撤回与文件还原使用同一个范围。
 *
 * 只读取，不删除：派发关系经步骤查得，必须在删除轮次与步骤之前一次求出。
 * 被截断的一轮中删除的步骤同样可能派发过子会话轮次，与整轮删除的步骤一起作为第一层。
 */
function rewindScope(
  store: Store,
  conversationId: ConversationId,
  point: RewindPoint,
): RewindScope {
  const op = point.after.inclusive ? '>=' : '>'
  const top = idsOf(
    store,
    `SELECT id FROM runs WHERE conversation_id = ?
     AND (user_message_id ${op} ? OR (user_message_id IS NULL AND created_at >= ?))`,
    conversationId,
    point.after.messageId,
    point.at,
  )
  const cutSteps = point.cut
    ? idsOf(
        store,
        'SELECT id FROM steps WHERE run_id = ? AND seq >= ?',
        point.cut.runId,
        point.cut.seq,
      )
    : []
  const stepsOf = (runIds: readonly string[]) =>
    idsOf(
      store,
      'SELECT id FROM steps WHERE run_id IN (SELECT value FROM json_each(?))',
      list(runIds),
    )
  const runs = [...top]
  const sent: string[] = []
  let wave = [...stepsOf(top), ...cutSteps]
  while (wave.length > 0) {
    const dispatched = store.db
      .query<{ id: string; user_message_id: string | null }, [string]>(
        `SELECT id, user_message_id FROM runs
         WHERE dispatch_step_id IN (SELECT value FROM json_each(?))`,
      )
      .all(list(wave))
    for (const r of dispatched) if (r.user_message_id) sent.push(r.user_message_id)
    const ids = dispatched.map((r) => r.id)
    runs.push(...ids)
    wave = stepsOf(ids)
  }
  return { top, runs, sent, cutSteps }
}

/**
 * 撤回到这条用户输入之前时可还原的文件：被删除的轮次（含子会话轮次）与被截断的一轮中注入点之后各段修改过的每个路径，
 * 取其中最早的原内容。`id` 是消息 id 或注入输入的步骤 id；不是本会话的撤回点时返回 null。
 */
export function rewindFiles(
  store: Store,
  conversationId: ConversationId,
  id: MessageId | StepId,
): FileCheckpoint[] | null {
  const point = pointOf(store, conversationId, id)
  if (!point) return null
  return earliestCheckpoints(store, rewindScope(store, conversationId, point).runs, point.cut)
}

/**
 * 撤回到这条用户输入之前时删除的执行：整轮删除的轮次（含逐层派发的子会话轮次），与被截断的一轮中删除的步骤。
 * 调用方据此在撤回之前停止由它们启动、仍在运行的后台命令。`id` 不是本会话的撤回点时返回 null。
 */
export function rewindRuns(
  store: Store,
  conversationId: ConversationId,
  id: MessageId | StepId,
): { runs: string[]; cutSteps: string[] } | null {
  const point = pointOf(store, conversationId, id)
  if (!point) return null
  const { runs, cutSteps } = rewindScope(store, conversationId, point)
  return { runs, cutSteps }
}

/**
 * 撤回到一条用户输入之前，返回被撤回的正文与附件供调用方放回输入框，以及随之删除的子会话（含级联删除的后代）：
 * 调用方据此删除它们在账本之外的目录。`id` 是消息 id 或注入输入的步骤 id。
 *
 * 删除撤回点及其后的全部消息与轮次。撤回点是注入的输入时，该轮截断：seq 不小于它的步骤、它之后发出的请求记录、
 * 登记的中间资源、目标评估与文件检查点（段号不小于它）删除，轮次行上由这些记录推出的列按保留部分重写（`truncateRun`）。
 * 步骤、请求记录、中间资源与文件检查点随整轮删除的轮次经外键级联删除；用量账本（`usage_ledger`）没有外键，保持不变。
 * 文件不在此处还原：还原写入的是工作区，由调用方在调用本函数之前按 `rewindFiles` 完成。
 *
 * 一并处理三处随之失效的记录：
 * - 被删除的步骤派发出的子会话轮次（`runs.dispatch_step_id`）逐层删除，其后不再有任何轮次、且在撤回点之后创建的子会话整条删除；
 * - 撤回点之后的文件读取记录（`file_reads`）删除：对应的读取结果已不在历史中，保留时写入工具的「先读取」校验仍会通过；
 * - 压缩投影引用了被删除的消息、轮次、步骤或请求时清空：原始记录都保留在账本中，清空后按完整历史重建，超出窗口时重新压缩。
 *
 * 不是本会话的撤回点时返回 null，不修改任何记录。
 */
export function rewindConversation(
  store: Store,
  conversationId: ConversationId,
  id: MessageId | StepId,
): { input: RewoundInput; removedConversations: ConversationId[] } | null {
  return store.tx(() => {
    const point = pointOf(store, conversationId, id)
    if (!point) return null
    // 删除之前列出整棵会话树：子会话被删除后，经外键级联删除的后代无法再从账本列出。
    const tree = listConversationTreeIds(store, conversationId)

    const op = point.after.inclusive ? '>=' : '>'
    const messages = idsOf(
      store,
      `SELECT id FROM messages WHERE conversation_id = ? AND id ${op} ?`,
      conversationId,
      point.after.messageId,
    )
    const { top, runs, sent, cutSteps } = rewindScope(store, conversationId, point)
    const steps = idsOf(
      store,
      'SELECT id FROM steps WHERE run_id IN (SELECT value FROM json_each(?))',
      list(top),
    )
    const requests = idsOf(
      store,
      `SELECT id FROM provider_requests WHERE run_id IN (SELECT value FROM json_each(?))
       OR (run_id = ? AND created_at >= ?)`,
      list(top),
      point.cut?.runId ?? '',
      point.at,
    )

    store.db.query('DELETE FROM runs WHERE id IN (SELECT value FROM json_each(?))').run(list(runs))
    // 子会话轮次的发起消息是派发正文，随该轮次一并删除。
    store.db
      .query('DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))')
      .run(list(sent))
    if (point.cut) truncateRun(store, point.cut, point.at)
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
      .run(conversationId, point.at)

    store.db
      .query(`DELETE FROM messages WHERE conversation_id = ? AND id ${op} ?`)
      .run(conversationId, point.after.messageId)
    store.db
      .query('DELETE FROM file_reads WHERE conversation_id = ? AND read_at >= ?')
      .run(conversationId, point.at)

    const manifest = store.db
      .query<{ compaction_manifest: string | null }, [string]>(
        'SELECT compaction_manifest FROM conversations WHERE id = ?',
      )
      .get(conversationId)?.compaction_manifest
    const removed = [...messages, ...top, ...steps, ...cutSteps, ...requests]
    const stale = manifest ? removed.some((r) => manifest.includes(r)) : false
    store.db
      .query(
        `UPDATE conversations SET updated_at = ?${stale ? ', compaction_manifest = NULL' : ''} WHERE id = ?`,
      )
      .run(Date.now(), conversationId)

    pruneRequestEnvelopes(store)
    const exists = store.db.query('SELECT 1 FROM conversations WHERE id = ?')
    return { input: point.input, removedConversations: tree.filter((cv) => !exists.get(cv)) }
  })
}

/**
 * 在注入点截断一轮：删除 seq 不小于 `cut.seq` 的步骤，以及 `at` 之后的请求记录、中间资源、目标评估，与段号不小于 `cut.seq` 的
 * 文件检查点；轮次行上由这些记录推出的列按保留部分重写：
 *
 * - `step_count`：保留的步骤数。分页按它收缩每页的轮次（`listConversationHistoryPage`），不重写时页的大小按已删除的步骤计算；
 * - 用量（token、金额、`usage_turns`）与生成花费（`media_usage`）：只保留注入点之前完成的部分。每次请求的用量在响应结束时记入，
 *   注入发生在下一次请求之前，因此按时刻 `<= at` 划分；用量账本不变，花费已经发生；
 * - 终态：原终态（完成、出错与其报错）描述的是被删除的部分，改为在注入点被用户中断，结束时刻取注入点。
 */
function truncateRun(store: Store, cut: { runId: string; seq: number }, at: number): void {
  store.db.query('DELETE FROM steps WHERE run_id = ? AND seq >= ?').run(cut.runId, cut.seq)
  for (const table of ['provider_requests', 'intermediate_resources', 'goal_checks']) {
    store.db.query(`DELETE FROM ${table} WHERE run_id = ? AND created_at >= ?`).run(cut.runId, at)
  }
  store.db
    .query('DELETE FROM file_checkpoints WHERE run_id = ? AND segment >= ?')
    .run(cut.runId, cut.seq)

  const row = store.db
    .query<{ usage_turns: string; media_usage: string }, [string]>(
      'SELECT usage_turns, media_usage FROM runs WHERE id = ?',
    )
    .get(cut.runId)
  const turns = readJson<UsageTurn[]>(row?.usage_turns ?? null, [], 'runs.usage_turns').filter(
    (t) => t.at <= at,
  )
  const media = readJson<MediaSpend[]>(row?.media_usage ?? null, [], 'runs.media_usage').filter(
    (m) => m.at <= at,
  )
  const sum = (pick: (t: UsageTurn) => number) => turns.reduce((n, t) => n + pick(t), 0)
  // null 表示上游未回报，与 0 含义不同：全部未回报时保持 null，与逐次累加（`mergeUsage`）相同。
  const sumReported = (pick: (t: UsageTurn) => number | null) =>
    turns.reduce<number | null>((n, t) => (pick(t) === null ? n : (n ?? 0) + pick(t)!), null)
  const interruption: RunInterruption = {
    source: 'user',
    observedAt: at,
    recordedAt: Date.now(),
    ambiguousToolExecution: false,
  }
  store.db
    .query(
      `UPDATE runs SET
         step_count = (SELECT COUNT(*) FROM steps WHERE run_id = ?1),
         input_tokens = ?2, output_tokens = ?3, cached_tokens = ?4, cache_write_tokens = ?5,
         reasoning_tokens = ?6, cost = ?7, usage_turns = ?8, media_usage = ?9,
         status = 'interrupted', stop_reason = 'user_interrupt', error_message = NULL, error_code = NULL,
         interruption_detail = ?10, finished_at = ?11
       WHERE id = ?1`,
    )
    .run(
      cut.runId,
      sum((t) => t.input),
      sum((t) => t.output),
      sumReported((t) => t.cached),
      sumReported((t) => t.cacheWrite),
      sum((t) => t.reasoning),
      Math.round(sum((t) => t.costUsd) * 1e6) / 1e6,
      JSON.stringify(turns),
      JSON.stringify(media),
      writeJson(interruption),
      at,
    )
}
