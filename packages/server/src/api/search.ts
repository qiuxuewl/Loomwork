/**
 * 会话全文搜索：`GET /api/search?q=&limit=&workspace=`。
 *
 * 默认范围是全部项目；`workspace` 给出项目 id 时只取该项目。不使用 `ws`：派发器按 `ws` 解析请求所在的项目，
 * 界面的每个请求都带有它。查询与索引见 `@qywork/store` 的 `searchConversations`。
 * 远程监听器与本机共用同一处理器，经令牌校验后同样可用。
 */

import type { ConversationSearchResponse, WorkspaceId } from '@qywork/core'
import { getWorkspace, searchConversations, searchIndexState } from '@qywork/store'
import { type ApiHandler, json } from './types.ts'

/** `limit` 缺省值与上限。 */
const DEFAULT_LIMIT = 20
const MAX_LIMIT = 50
/** 查询文本的长度上限（UTF-16 码元）。 */
const QUERY_MAX = 200

export const handleSearchApi: ApiHandler = async (url, req, d) => {
  if (url.pathname !== '/api/search') return null
  if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405)
  const query = (url.searchParams.get('q') ?? '').slice(0, QUERY_MAX)
  const limit = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT)
  if (!Number.isFinite(limit)) return json({ error: 'invalid', message: '参数无效' }, 400)
  const workspace = url.searchParams.get('workspace')
  if (workspace && !getWorkspace(d.store, workspace as WorkspaceId)) {
    return json({ error: '工作区不存在' }, 404)
  }
  const res: ConversationSearchResponse = {
    hits: searchConversations(d.store, {
      query,
      limit: Math.min(MAX_LIMIT, limit),
      workspaceId: (workspace as WorkspaceId | null) ?? null,
    }),
    index: searchIndexState(d.store),
  }
  return json(res)
}
