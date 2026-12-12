import { definePort } from '@qywork/agent'
import type { Goal } from '@qywork/core'

/**
 * 目标端口：读取当前会话的目标。
 *
 * **为什么是端口。** 目标写入**账本**（`@qywork/store`），而 tools 在依赖图上**低于** store，
 * 工具直接引用它即构成反向边。因此实现由 runtime 注入。
 *
 * **只读。** 目标的写入方只有用户与服务端（`server/run-control.ts`）：设定、修改与清除是用户的操作，
 * 是否达成由每轮之后的评估判定。
 *
 * 可选：`qy exec` 的普通执行没有目标。工具必须能降级，明确报告「这里没有目标账本」。
 */
export interface GoalPort {
  /** 当前会话的目标；未设定时为 null。 */
  read(): Goal | null
}

export const GoalPort = definePort<GoalPort>('goals')
