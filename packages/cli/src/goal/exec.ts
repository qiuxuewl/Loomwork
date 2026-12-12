/**
 * `qy exec "/goal <条件>"`：设定目标并逐轮执行，直到目标离开 active。
 *
 * 判定规则与评估和桌面端是同一份（`@qywork/runtime` 的 `evaluateGoal`、`failedRoundStop`、`verdictStop`），
 * 本文件只负责命令行中的顺序：一轮结束 → 有回执时先执行回执的一轮（后台命令仍在运行，不评估）→ 评估 → 写目标 →
 * 发起下一轮或结束。没有子 agent 与检查提醒：`qy exec` 不提供派发通道，后台命令在每轮之后等待其结束（`settleAfterRound`）。
 */

import type { AgentEvent, ConversationId, Goal, RunId, StopReason } from '@qywork/core'
import { parseGoalArgument } from '@qywork/core'
import {
  evaluateGoal,
  failedRoundStop,
  type GoalStop,
  goalRoundPrompt,
  type QyConfig,
  verdictStop,
} from '@qywork/runtime'
import {
  createGoal,
  currentGoal,
  getConversation,
  listSteps,
  type Store,
  updateGoal,
} from '@qywork/store'

/**
 * 任务描述是否为 `/goal`：不是时返回 null；是 `/goal <条件>` 时返回条件；不带条件或为清除写法时返回错误说明，
 * 单次执行没有可查看或清除的目标。
 */
export function execGoalOf(prompt: string): { objective: string } | { error: string } | null {
  const m = /^\/goal(?:\s+([\s\S]*))?$/.exec(prompt.trim())
  if (!m) return null
  const parsed = parseGoalArgument(m[1] ?? '')
  if (parsed.kind === 'set') return { objective: parsed.objective }
  return { error: '缺少完成条件。示例：qy exec "/goal 让 bun test 全部通过"' }
}

/** 一轮的结束方式，由调用方从事件中收集。 */
export interface ExecRound {
  runId: RunId | null
  stopReason: StopReason | null
  code: string | null
  detail: string | null
}

/**
 * 一次 `qy exec` 中的目标循环。`emit` 输出目标变更与每次评估，格式由调用方决定（JSONL 或供人阅读）。
 */
export class ExecGoal {
  private goal: Goal | null = null
  private failures = 0
  private idleRounds = 0

  constructor(
    private readonly store: Store,
    private readonly config: QyConfig,
    readonly objective: string,
    private readonly emit: (ev: AgentEvent) => void,
  ) {}

  /** 第一轮与之后每一轮的消息。 */
  get message(): string {
    return goalRoundPrompt({ objective: this.objective })
  }

  /** 目标轮次的消息来源与会话标题，与桌面端的自动继续相同。 */
  get askOptions(): { origin: 'goal'; titleSource: string } {
    return { origin: 'goal', titleSource: this.objective }
  }

  /** 第一轮写入会话之后设定目标：会话由第一轮创建，目标须挂在该会话上。之后的轮次不再创建。 */
  started(conversationId: ConversationId): void {
    if (this.goal) return
    const created = createGoal(this.store, { conversationId, objective: this.objective })
    if (!created.ok) throw new Error(created.message)
    this.goal = created.goal
    this.emit({ type: 'goal', goal: created.goal })
  }

  /** 被中断：目标转为 paused，与桌面端点击停止相同。 */
  interrupted(): void {
    this.stop({ action: 'pause' })
  }

  /** 目标达成时退出码为 0，其余（停止、暂停、未设定）为 1。 */
  exitCode(): number {
    return this.goal && currentGoal(this.store, this.goal.conversationId)?.status === 'completed'
      ? 0
      : 1
  }

  /**
   * 一轮（且其后的回执都已执行）结束后的判定。返回下一轮的消息；目标已离开 active 时返回 null。
   */
  async afterRound(round: ExecRound, signal: AbortSignal): Promise<string | null> {
    const goal = this.goal ? currentGoal(this.store, this.goal.conversationId) : null
    if (!goal || goal.status !== 'active' || !round.runId) return null
    if (round.stopReason !== 'completed') {
      this.failures += 1
      const stop = failedRoundStop(round, this.failures)
      if (stop) return this.stop(stop)
      return this.message
    }
    this.failures = 0
    const check = await evaluateGoal({
      store: this.store,
      config: this.config,
      goal,
      runId: round.runId,
      workspaceId: getConversation(this.store, goal.conversationId)?.workspaceId ?? '',
      signal,
    })
    if (!check) return this.stop({ action: 'pause' })
    this.emit({ type: 'goal.check', check })
    const toolCalls = listSteps(this.store, round.runId).filter((s) => s.kind === 'tool_action')
    this.idleRounds = toolCalls.length === 0 ? this.idleRounds + 1 : 0
    const stop = verdictStop(check, this.idleRounds)
    return stop ? this.stop(stop) : this.message
  }

  /** 按停止方式写目标并输出变更。返回 null，供 `afterRound` 直接返回。 */
  private stop(how: { action: 'pause' } | GoalStop): null {
    const goal = this.goal ? currentGoal(this.store, this.goal.conversationId) : null
    if (!goal || goal.status !== 'active') return null
    const result = updateGoal(this.store, {
      conversationId: goal.conversationId,
      goalId: goal.id,
      revision: goal.revision,
      ...(how.action === 'blocked'
        ? { action: 'blocked' as const, blockedCode: how.code, blockedReason: how.reason }
        : { action: how.action }),
    })
    if (result.ok) this.emit({ type: 'goal', goal: result.goal })
    return null
  }
}
