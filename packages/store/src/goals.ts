/**
 * 目标账本：多轮连续执行的唯一权威。
 *
 * 规则放在此处而非调用方中。写入方有两个：用户（`/goal` 创建、改写与清除，点击继续）与服务端
 * （中断时转为 paused，评估与收尾判定转为 completed / blocked）。生命周期转移与 revision 递增是账本的
 * 一致性规则，分散到各调用方各自维护会形成多份逐渐不一致的判断；这一点与本包其余部分的原则相同
 * （见包入口 `index.ts` 顶部）。模型只能读取目标。
 *
 * 事件溯源，回放时校验。每次变更追加一行完整快照，`revision` 从 1 开始逐一递增。读取时不是直接
 * 取最后一行，而是从头回放：revision 断号、状态非法转移一律抛出异常。这两种损坏都不会自行表现为
 * 错误：断号意味着有一次变更未写入磁盘（而调用方收到的是成功），非法转移意味着有写入绕过了本模块。
 * 宁可抛出异常，也不让循环带着来源不明的状态继续运行。
 *
 * 同时只有一个目标。「当前目标」是该会话中 id 最大的目标（`gl_` 之后是单调递增的 id）。
 * 上一个目标结束（`completed` / `cleared`）之前不允许创建新目标：两个目标并存时，无法确定应自动继续哪一个。
 *
 * 每轮之后的评估记录在 `goal_checks`，不写入 `goal_events`：「未满足」不改变目标，写入时 revision
 * 每轮递增，排队中的下一轮会被判定为陈旧。
 */

import type {
  ConversationId,
  Currency,
  Goal,
  GoalAction,
  GoalCheck,
  GoalStatus,
  GoalVerdict,
  GoalWriteResult,
  RunId,
} from '@qywork/core'
import { GOAL_OBJECTIVE_MAX, goalEnded, newGoalCheckId, newGoalId } from '@qywork/core'
import type { Store } from './db.ts'

/**
 * 合法的生命周期转移。`completed` 与 `cleared` 是终态，没有任何出边：
 * 已结束的目标如需继续，应新建一个目标；允许改为其他状态会使「完成」与「清除」失去意义。
 */
const ALLOWED: Record<GoalStatus, GoalStatus[]> = {
  active: ['active', 'paused', 'completed', 'blocked', 'cleared'],
  paused: ['paused', 'active', 'completed', 'blocked', 'cleared'],
  blocked: ['blocked', 'active', 'completed', 'cleared'],
  completed: [],
  cleared: [],
}

/** 完成条件的校验：创建与改写共用，拒绝原因原样返回给用户。 */
function objectiveProblem(objective: string): { ok: false; code: string; message: string } | null {
  if (!objective) return { ok: false, code: 'invalid_objective', message: '完成条件不能为空' }
  const length = [...objective].length
  if (length > GOAL_OBJECTIVE_MAX) {
    return {
      ok: false,
      code: 'objective_too_long',
      message: `完成条件最长 ${GOAL_OBJECTIVE_MAX} 字符，当前 ${length} 字符`,
    }
  }
  return null
}

/** 当前目标；该会话从未创建目标时为 null。 */
export function currentGoal(store: Store, conversationId: ConversationId): Goal | null {
  const head = store.db
    .query<{ goal_id: string }, [string]>(
      'SELECT goal_id FROM goal_events WHERE conversation_id = ? ORDER BY goal_id DESC LIMIT 1',
    )
    .get(conversationId)
  if (!head) return null
  return replay(store, head.goal_id)
}

/**
 * 创建一个目标。
 *
 * 没有轮数参数。循环的出口是每轮之后的评估与用户停止，不是配额；理由见 `core` 中 `Goal` 的注释。
 */
export function createGoal(
  store: Store,
  input: { conversationId: ConversationId; objective: string },
): GoalWriteResult {
  const objective = input.objective.trim()
  const problem = objectiveProblem(objective)
  if (problem) return problem

  // 查询是否存在未完成的目标与追加必须在同一个写事务中：分开执行时，两个进程同时创建目标，
  // 双方都未查到目标，会同时出现两个进行中的目标（goal_id 不同，主键无法拦截）。
  return store.tx(() => {
    const existing = currentGoal(store, input.conversationId)
    if (existing && !goalEnded(existing.status)) {
      return {
        ok: false,
        code: 'goal_exists',
        message:
          `该会话已有一个目标（${existing.id}，状态 ${existing.status}）：${existing.objective}。` +
          '同时只能有一个目标：先清除该目标，或改写它的完成条件。',
      }
    }

    const now = Date.now()
    const goal: Goal = {
      id: newGoalId(),
      conversationId: input.conversationId,
      objective,
      status: 'active',
      revision: 1,
      blockedCode: null,
      blockedReason: null,
      createdAt: now,
      updatedAt: now,
    }
    append(store, goal)
    return { ok: true, goal }
  })
}

/**
 * 修改一个目标。
 *
 * `revision` 是必填的乐观锁：以旧版本号提交时直接拒绝，不静默覆盖中间的变更。
 * 评估开始时读取的目标在评估结束时可能已被用户改写或清除。
 *
 * 校验 revision 与追加在同一个写事务中：分开执行时，两个进程持同一个 revision 同时修改，
 * 后到者因主键冲突抛出异常，而不是收到 `stale_revision`。
 */
export function updateGoal(
  store: Store,
  input: {
    conversationId: ConversationId
    goalId: string
    revision: number
    action: GoalAction
    objective?: string
    blockedCode?: string
    blockedReason?: string
  },
): GoalWriteResult {
  return store.tx(() => {
    const found = load(store, input.conversationId, input.goalId, input.revision)
    if (!found.ok) return found
    const goal = found.goal

    const next: GoalStatus =
      input.action === 'pause'
        ? 'paused'
        : input.action === 'resume'
          ? 'active'
          : input.action === 'complete'
            ? 'completed'
            : input.action === 'blocked'
              ? 'blocked'
              : input.action === 'clear'
                ? 'cleared'
                : goal.status

    const denied = checkTransition(goal.status, next, input.action)
    if (denied) return denied

    const patch: Partial<Goal> = { status: next }

    if (input.action === 'edit') {
      const objective = (input.objective ?? '').trim()
      const problem = objectiveProblem(objective)
      if (problem) return problem
      patch.objective = objective
    }

    if (input.action === 'blocked') {
      const reason = (input.blockedReason ?? '').trim()
      // 没有理由的 blocked 是最差的停止方式：循环已停止，却无从得知原因，
      // 界面上只显示「受阻」二字。
      if (!reason) {
        return {
          ok: false,
          code: 'missing_reason',
          message: '转为 blocked 必须提供原因，说明停止位置以及继续执行所需的条件',
        }
      }
      patch.blockedCode = input.blockedCode ?? 'needs_human'
      patch.blockedReason = reason
    } else {
      // 离开 blocked 时一并清除理由。保留时，下一次因其他原因停止，
      // 界面上会显示数轮之前的旧理由。
      patch.blockedCode = null
      patch.blockedReason = null
    }

    return commit(store, goal, patch)
  })
}

// ─────────────────────────────── 评估记录 ───────────────────────────────

export interface GoalCheckInput {
  goalId: Goal['id']
  conversationId: ConversationId
  runId: RunId
  verdict: GoalVerdict
  reason: string
  provider: string
  model: string
  inputTokens: number
  outputTokens: number
  cachedTokens: number | null
  cost: number
  currency: Currency
}

/** 追加一次评估。评估结论与它改变的目标状态是两份记录：先记评估，再由调用方按结论写目标。 */
export function recordGoalCheck(store: Store, input: GoalCheckInput): GoalCheck {
  const check: GoalCheck = { id: newGoalCheckId(), ...input, createdAt: Date.now() }
  store.db
    .query(
      `INSERT INTO goal_checks
         (id, goal_id, conversation_id, run_id, verdict, reason, provider, model,
          input_tokens, output_tokens, cached_tokens, cost, currency, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      check.id,
      check.goalId,
      check.conversationId,
      check.runId,
      check.verdict,
      check.reason,
      check.provider,
      check.model,
      check.inputTokens,
      check.outputTokens,
      check.cachedTokens,
      check.cost,
      check.currency,
      check.createdAt,
    )
  return check
}

interface GoalCheckRow {
  id: string
  goal_id: string
  conversation_id: string
  run_id: string
  verdict: GoalVerdict
  reason: string
  provider: string
  model: string
  input_tokens: number
  output_tokens: number
  cached_tokens: number | null
  cost: number
  currency: Currency
  created_at: number
}

function rowToCheck(row: GoalCheckRow): GoalCheck {
  return {
    id: row.id,
    goalId: row.goal_id as Goal['id'],
    conversationId: row.conversation_id as ConversationId,
    runId: row.run_id as RunId,
    verdict: row.verdict,
    reason: row.reason,
    provider: row.provider,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedTokens: row.cached_tokens,
    cost: row.cost,
    currency: row.currency,
    createdAt: row.created_at,
  }
}

/** 一个目标的全部评估，按评估顺序。 */
export function listGoalChecks(store: Store, goalId: string): GoalCheck[] {
  return store.db
    .query<GoalCheckRow, [string]>('SELECT * FROM goal_checks WHERE goal_id = ? ORDER BY id')
    .all(goalId)
    .map(rowToCheck)
}

/** 指定轮次的评估，按评估顺序。历史页据此在每轮的收尾读数之后显示评估结论。 */
export function goalChecksOfRuns(store: Store, runIds: readonly string[]): GoalCheck[] {
  if (runIds.length === 0) return []
  return store.db
    .query<GoalCheckRow, string[]>(
      `SELECT * FROM goal_checks WHERE run_id IN (${runIds.map(() => '?').join(',')}) ORDER BY id`,
    )
    .all(...runIds)
    .map(rowToCheck)
}

// ─────────────────────────────── 内部 ───────────────────────────────

function checkTransition(
  from: GoalStatus,
  to: GoalStatus,
  action: GoalAction,
): { ok: false; code: string; message: string } | null {
  if (from === to && action !== 'edit') {
    return { ok: false, code: 'no_op', message: `目标已处于 ${from} 状态` }
  }
  if (!ALLOWED[from].includes(to)) {
    return {
      ok: false,
      code: 'illegal_transition',
      message: `目标当前为 ${from}，不能转为 ${to}`,
    }
  }
  return null
}

function load(
  store: Store,
  conversationId: ConversationId,
  goalId: string,
  revision: number,
): { ok: true; goal: Goal } | { ok: false; code: string; message: string } {
  const goal = currentGoal(store, conversationId)
  if (!goal) {
    return { ok: false, code: 'no_goal', message: '本会话尚无目标' }
  }
  if (goal.id !== goalId) {
    return {
      ok: false,
      code: 'stale_goal',
      message: `目标已被替换：当前目标是 ${goal.id}，提交的是 ${goalId}`,
    }
  }
  if (goal.revision !== revision) {
    return {
      ok: false,
      code: 'stale_revision',
      message: `目标在读取之后已被修改：当前 revision 为 ${goal.revision}，提交的是 ${revision}`,
    }
  }
  return { ok: true, goal }
}

/** 复制目标的完整修订序列，保留目标顺序。当前目标处于 active 时追加暂停事件，不启动自动继续。 */
export function forkGoalEvents(
  store: Store,
  source: ConversationId,
  target: ConversationId,
  ids: Map<string, string>,
): void {
  const rows = store.db
    .query<{ goal_id: string; snapshot: string }, [string]>(
      'SELECT goal_id,snapshot FROM goal_events WHERE conversation_id=? ORDER BY goal_id,revision',
    )
    .all(source)
  for (const row of rows) {
    if (!ids.has(row.goal_id)) ids.set(row.goal_id, newGoalId())
    const goal = JSON.parse(row.snapshot) as Goal
    append(store, { ...goal, id: ids.get(row.goal_id)! as Goal['id'], conversationId: target })
  }
  const current = currentGoal(store, target)
  if (current?.status === 'active') {
    const paused = updateGoal(store, {
      conversationId: target,
      goalId: current.id,
      revision: current.revision,
      action: 'pause',
    })
    if (!paused.ok) throw new Error(paused.message)
  }
}

/**
 * 复制评估记录：目标与轮次按 `ids` 改为分支中的 id，评估行取新 id，顺序不变。
 * 须在目标与轮次都已复制之后调用：两列都引用分支中的行。
 */
export function forkGoalChecks(
  store: Store,
  source: ConversationId,
  target: ConversationId,
  ids: Map<string, string>,
): void {
  const rows = store.db
    .query<GoalCheckRow, [string]>(
      'SELECT * FROM goal_checks WHERE conversation_id = ? ORDER BY id',
    )
    .all(source)
  for (const row of rows) {
    const goalId = ids.get(row.goal_id)
    const runId = ids.get(row.run_id)
    if (!goalId || !runId) throw new Error(`评估记录 ${row.id} 引用的目标或轮次不在分支中`)
    store.db
      .query(
        `INSERT INTO goal_checks
           (id, goal_id, conversation_id, run_id, verdict, reason, provider, model,
            input_tokens, output_tokens, cached_tokens, cost, currency, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newGoalCheckId(),
        goalId,
        target,
        runId,
        row.verdict,
        row.reason,
        row.provider,
        row.model,
        row.input_tokens,
        row.output_tokens,
        row.cached_tokens,
        row.cost,
        row.currency,
        row.created_at,
      )
  }
}

function commit(store: Store, goal: Goal, patch: Partial<Goal>): GoalWriteResult {
  const next: Goal = { ...goal, ...patch, revision: goal.revision + 1, updatedAt: Date.now() }
  append(store, next)
  return { ok: true, goal: next }
}

function append(store: Store, goal: Goal): void {
  store.db
    .query(
      `INSERT INTO goal_events (goal_id, conversation_id, revision, snapshot, created_at)
       VALUES (?,?,?,?,?)`,
    )
    .run(goal.id, goal.conversationId, goal.revision, JSON.stringify(goal), goal.updatedAt)
}

/**
 * 从头回放一个目标。断号与非法转移时抛出异常，不返回推测的值。
 */
function replay(store: Store, goalId: string): Goal {
  const rows = store.db
    .query<{ revision: number; snapshot: string }, [string]>(
      'SELECT revision, snapshot FROM goal_events WHERE goal_id = ? ORDER BY revision',
    )
    .all(goalId)

  let goal: Goal | null = null
  for (const [i, row] of rows.entries()) {
    if (row.revision !== i + 1) {
      throw new Error(
        `[Loomwork] 目标 ${goalId} 的 revision 断号：期望 ${i + 1}，实际为 ${row.revision}`,
      )
    }
    const snapshot = JSON.parse(row.snapshot) as Goal
    if (goal && !ALLOWED[goal.status].includes(snapshot.status)) {
      throw new Error(
        `[Loomwork] 目标 ${goalId} 出现非法转移：${goal.status} → ${snapshot.status}（revision ${row.revision}）`,
      )
    }
    goal = snapshot
  }
  if (!goal) throw new Error(`[Loomwork] 目标 ${goalId} 没有任何事件`)
  return goal
}
