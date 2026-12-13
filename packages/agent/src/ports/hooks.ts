import { definePort } from './key.ts'

/**
 * 钩子端口：用户在全局配置中写下的命令，在工具执行前后与一轮将结束时由对话循环调用。实现在 runtime
 * （`runtime/hooks/port.ts`），按本轮的会话、工作区与凭证清单装配。
 *
 * 钩子是用户自己的规则，不是权限裁决：两种权限模式下都执行，只能拒绝，不能放行被裁决拒绝的调用。
 * 用户消息发送时的钩子（UserPromptSubmit）不经本端口：拒绝时消息不写入，须在建立本轮之前判定（`Session.ask`）。
 *
 * `notes` 是要交给模型的执行事实（反馈与出错），由循环以 `RunState.notify` 写入；它们同时在运行面板中可见。
 * 未提供本端口时（测试夹具）循环不执行钩子。
 */
export interface HookPort {
  /** 工具执行之前。`denied` 非 null 时不执行，原因作为该调用的工具结果交给模型。 */
  beforeTool(
    call: { toolName: string; args: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<{ denied: string | null; notes: string[] }>
  /** 工具执行之后，只在执行器实际执行时调用。 */
  afterTool(
    call: {
      toolName: string
      args: Record<string, unknown>
      outcome: { status: 'success' | 'failure'; message: string }
    },
    signal: AbortSignal,
  ): Promise<{ notes: string[] }>
  /**
   * 本轮将正常结束时（completed 或 awaiting_user）。`continueWith` 非 null 时本轮继续，原因交给模型。
   * `continuations` 是本轮已因钩子继续的次数，原样交给钩子命令。
   */
  beforeStop(
    input: { continuations: number },
    signal: AbortSignal,
  ): Promise<{ continueWith: string | null; notes: string[] }>
}

export const HookPort = definePort<HookPort>('hooks')
