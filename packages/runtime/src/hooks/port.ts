/**
 * 四个时机的钩子：按配置顺序逐条执行（`runHook`），把结论换算为对话循环与 `Session.ask` 使用的形状，
 * 并写出交给模型的执行事实。
 *
 * 每次执行时读取 `config.hooks`：配置对象由写接口就地替换（`server/api/config.ts` 的 `adoptConfig`），
 * 设置页保存后下一次执行即使用新配置，无需重启，运行中的一轮同样如此。
 *
 * 同一时机的多条钩子依次执行，一条拒绝（PreToolUse、UserPromptSubmit）或要求继续（Stop）即停止执行其余的：
 * 结论已确定，其余钩子的结论不改变它。PostToolUse 不能改变已执行的结果，每一条都执行。
 */

import type { HookPort } from '@qywork/agent'
import { type HookEntry, type HookEvent, hooksFor } from '@qywork/core'
import { type HookExecEnv, type HookResult, runHook } from './exec.ts'

/** 钩子命令的执行范围：本轮的会话、工作区与凭证。`config` 是运行中的配置对象，每次执行时读取。 */
export interface HookScope extends Omit<HookExecEnv, 'signal'> {
  config: { hooks?: HookEntry[] }
  /** 用户消息尚未建立会话时（`qy exec` 的第一条消息）为 null。 */
  conversationId: string | null
  /** 子 agent 与 Agent Team 成员的会话有父会话，钩子据此区分；顶层会话为 null。 */
  parentConversationId: string | null
  /** 用户消息尚未建立一轮时为 null。 */
  runId: string | null
}

/** 交给钩子的输入中各时机共有的字段。 */
function baseInput(scope: HookScope, event: HookEvent): Record<string, unknown> {
  return {
    event,
    conversationId: scope.conversationId,
    parentConversationId: scope.parentConversationId,
    runId: scope.runId,
    workspace: scope.workspaceRoot,
  }
}

/** 钩子出错时交给模型的执行事实：本次钩子未生效，模型据此不把它的检查当作已完成。 */
function errorNote(entry: HookEntry, message: string): string {
  return `用户配置的 ${entry.event} 钩子出错，本次未生效（命令：${entry.command}）：${message}`
}

/**
 * 依次执行，`stop` 返回 true 的结论之后不再执行其余钩子。出错的钩子不阻断，记为执行事实。
 */
async function runEach(
  scope: HookScope,
  entries: HookEntry[],
  input: Record<string, unknown>,
  signal: AbortSignal,
  stop: (result: HookResult) => boolean,
): Promise<{ results: HookResult[]; notes: string[] }> {
  const results: HookResult[] = []
  const notes: string[] = []
  for (const entry of entries) {
    if (signal.aborted) break
    const result = await runHook(entry, input, { ...scope, signal })
    results.push(result)
    if (result.kind === 'error') notes.push(errorNote(entry, result.message))
    if (stop(result)) break
  }
  return { results, notes }
}

/** 对话循环使用的三个时机（`agent` 的 `HookPort`）。 */
export function makeHookPort(scope: HookScope): HookPort {
  return {
    async beforeTool(call, signal) {
      const entries = hooksFor(scope.config.hooks, 'PreToolUse', call.toolName)
      const input = {
        ...baseInput(scope, 'PreToolUse'),
        toolName: call.toolName,
        toolInput: call.args,
      }
      const { results, notes } = await runEach(scope, entries, input, signal, isBlock)
      const blocked = results.find(isBlock)
      return {
        denied: blocked ? `用户配置的 PreToolUse 钩子拒绝了本次调用：${blocked.reason}` : null,
        notes,
      }
    },

    async afterTool(call, signal) {
      const entries = hooksFor(scope.config.hooks, 'PostToolUse', call.toolName)
      const input = {
        ...baseInput(scope, 'PostToolUse'),
        toolName: call.toolName,
        toolInput: call.args,
        toolResult: call.outcome,
      }
      const { results, notes } = await runEach(scope, entries, input, signal, () => false)
      // 调用已执行，拒绝不能撤销它：拒绝的原因与附加内容同样作为反馈交给模型。
      const feedback = results.flatMap((r) =>
        r.kind === 'block' ? [r.reason] : r.kind === 'pass' && r.context ? [r.context] : [],
      )
      return {
        notes: [
          ...feedback.map(
            (text) => `用户配置的 PostToolUse 钩子对本次 ${call.toolName} 调用的反馈：${text}`,
          ),
          ...notes,
        ],
      }
    },

    async beforeStop(stopping, signal) {
      const entries = hooksFor(scope.config.hooks, 'Stop')
      const input = { ...baseInput(scope, 'Stop'), continuations: stopping.continuations }
      const { results, notes } = await runEach(scope, entries, input, signal, isBlock)
      const blocked = results.find(isBlock)
      return {
        continueWith: blocked
          ? `用户配置的 Stop 钩子要求本轮继续，原因：${blocked.reason}。这是钩子的输出，不是用户的回复。`
          : null,
        notes,
      }
    },
  }
}

/**
 * UserPromptSubmit：用户的消息成为一轮之前（`Session.ask`）与在运行中的一轮注入之前（跟进消息）。
 * `denied` 非 null 时消息不写入、不交给模型；`notes` 是附加内容与出错，以执行事实附在该消息之后。
 */
export async function submitPromptHooks(
  scope: HookScope,
  prompt: string,
  signal: AbortSignal,
): Promise<{ denied: string | null; notes: string[] }> {
  const entries = hooksFor(scope.config.hooks, 'UserPromptSubmit')
  const input = { ...baseInput(scope, 'UserPromptSubmit'), prompt }
  const { results, notes } = await runEach(scope, entries, input, signal, isBlock)
  const blocked = results.find(isBlock)
  if (blocked) return { denied: blocked.reason, notes }
  const context = results.flatMap((r) => (r.kind === 'pass' && r.context ? [r.context] : []))
  return {
    denied: null,
    notes: [
      ...context.map((text) => `用户配置的 UserPromptSubmit 钩子附加的上下文：${text}`),
      ...notes,
    ],
  }
}

function isBlock(result: HookResult): result is Extract<HookResult, { kind: 'block' }> {
  return result.kind === 'block'
}
