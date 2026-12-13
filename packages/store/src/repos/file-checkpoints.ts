/**
 * `file_checkpoints` 表：文件工具在一轮中首次修改一个路径之前，该路径的原内容（迁移 95）。
 *
 * 原内容存入正文库，本表只存内容哈希；null 表示修改之前该路径不存在。记录随轮次经外键级联删除。
 */

import type { RunId } from '@qywork/core'
import type { ContentStore } from '../content.ts'
import type { Store } from '../db.ts'

/** 一个路径在一组轮次之前的状态：`contentHash` 为 null 表示这些轮次开始之前该路径不存在。 */
export interface FileCheckpoint {
  path: string
  contentHash: string | null
}

/**
 * 记录 `path` 在本轮首次修改之前的字节，`before` 为 null 表示该路径不存在。本轮已记录过该路径时不做任何事。
 *
 * 锁顺序同 `RuntimeSink.land`：主库 IMMEDIATE 事务取得写锁 → 正文定稿 → 登记。不要把 `put` 移到事务之外：
 * 定稿与登记之间插入的回收会删除尚未被引用的正文，登记的哈希随即悬空。
 */
export function recordFileCheckpoint(
  store: Store,
  content: ContentStore,
  runId: RunId,
  path: string,
  before: Uint8Array | null,
): void {
  store.tx(() => {
    const seen = store.db
      .query('SELECT 1 FROM file_checkpoints WHERE run_id = ? AND path = ?')
      .get(runId, path)
    if (seen) return
    const hash = before ? content.put(before).contentHash : null
    store.db
      .query(
        'INSERT INTO file_checkpoints (run_id, path, content_hash, captured_at) VALUES (?,?,?,?)',
      )
      .run(runId, path, hash, Date.now())
  })
}

/**
 * 这组轮次修改过的每个路径在其中最早一条记录：即这些轮次开始之前该路径的内容。按路径排序。
 *
 * 按记录时刻而不是按轮次 id 取最早：子 agent 的轮次在父轮之后创建，却可能先于父轮修改同一文件。
 * 同一毫秒内按插入顺序（rowid）。
 */
export function earliestCheckpoints(store: Store, runIds: readonly string[]): FileCheckpoint[] {
  const rows = store.db
    .query<{ path: string; content_hash: string | null }, [string]>(
      `SELECT path, content_hash FROM file_checkpoints
       WHERE run_id IN (SELECT value FROM json_each(?))
       ORDER BY captured_at, rowid`,
    )
    .all(JSON.stringify(runIds))
  const first = new Map<string, string | null>()
  for (const r of rows) if (!first.has(r.path)) first.set(r.path, r.content_hash)
  return [...first]
    .map(([path, contentHash]) => ({ path, contentHash }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
