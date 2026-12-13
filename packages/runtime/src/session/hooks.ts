/** 本会话的钩子执行范围，以及哪些消息经过 UserPromptSubmit。 */

import type { ConversationId, MessageOrigin, RunId } from '@qywork/core'
import { getConversation } from '@qywork/store'
import { collectSecrets } from '../config.ts'
import type { HookScope } from '../hooks/port.ts'
import type { SessionState } from './types.ts'

/**
 * 钩子在本会话中的执行范围。`config` 传入运行中的配置对象本身，钩子每次执行时读取，不复制。
 * 凭证清单与工具上下文使用同一个 `collectSecrets`：钩子的环境与 `run_command` 剥离同一批凭证。
 */
export function hookScope(
  session: Pick<SessionState, 'opts' | 'extensions'>,
  conversationId: ConversationId | null,
  runId: RunId | null,
): HookScope {
  const { config, store, workspaceRoot } = session.opts
  return {
    config,
    workspaceRoot,
    secrets: collectSecrets(config, session.extensions?.mcpConfig.servers),
    ...(config.envAllowList ? { envAllowList: config.envAllowList } : {}),
    conversationId,
    parentConversationId: conversationId
      ? (getConversation(store, conversationId)?.parentConversationId ?? null)
      : null,
    runId,
  }
}

/**
 * 该消息是否由用户本人写下，即是否经过 UserPromptSubmit。回执（子 agent、工作流、后台命令）与目标自动继续带有
 * `origin`；Agent Team 成员与子 agent 的会话中，消息由父会话的模型写下。这些都不是用户发送的消息。
 */
export function isUserPrompt(
  session: Pick<SessionState, 'opts'>,
  origin: MessageOrigin | undefined,
): boolean {
  return origin === undefined && session.opts.member !== true
}
