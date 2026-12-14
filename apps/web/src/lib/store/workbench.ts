/**
 * 工作台：已安装插件提供的网页。列表取自 `/api/plugins`（服务端从磁盘读取，见 `server/src/plugin-ui.ts`）。
 */

import { createSignal } from 'solid-js'
import { client } from './client.ts'

export interface Workbench {
  plugin: string
  id: string
  title: string
  /** 页面地址（相对服务端根），含每次启动生成的随机段。不要保存它。 */
  path: string
}

/** 插件工具的返回值，形状与模型调用插件工具时相同。 */
export interface WorkbenchOutcome {
  status: 'success' | 'failure'
  executed: boolean
  message: string
  data?: Record<string, unknown>
}

const [list, setList] = createSignal<readonly Workbench[]>([])
export const workbenches = list

export function workbenchKey(w: Pick<Workbench, 'plugin' | 'id'>): string {
  return `${w.plugin}/${w.id}`
}

export function workbenchUrl(w: Workbench): string {
  return `${client.base}${w.path}`
}

export async function refreshWorkbenches(): Promise<void> {
  const r = await client.api<{ workbenches?: Workbench[] }>('/api/plugins')
  setList(r.workbenches ?? [])
}

/** 调用工作台所属插件声明的工具。 */
export function callWorkbenchTool(
  plugin: string,
  tool: string,
  args: Record<string, unknown>,
  conversationId: string | null = null,
): Promise<WorkbenchOutcome> {
  // 服务端以插件的调用时限结束本次调用（`plugins` 的 `CALL_TIMEOUT_MS`），另加插件进程的启动时间；客户端不另设超时，
  // 否则两个时限相同时客户端先到期，报告「未收到服务响应」而不是插件给出的原因。
  return client.api<WorkbenchOutcome>(`/api/plugins/${encodeURIComponent(plugin)}/call`, {
    method: 'POST',
    // 带上当前会话：插件的只读能力 `session.info` 据此返回会话 id。工作台页面本身没有会话上下文。
    body: JSON.stringify(conversationId ? { tool, args, conversationId } : { tool, args }),
    timeoutMs: null,
  })
}
