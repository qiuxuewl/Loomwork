/**
 * `file_checkpoints` 表：文件工具在一轮的一段中首次修改一个路径之前，该路径的原内容（迁移 95），
 * 与该段最后一次成功写入之后的内容哈希（迁移 97）。
 *
 * 原内容存入正文库，本表只存内容哈希；null 表示修改之前该路径不存在。记录随轮次经外键级联删除。
 * 段以注入的用户输入划分（`INJECTED_INPUT_SQL`）：段号是记录时该轮中最近一条注入输入的 seq，没有时为 0。
 */

import type { RunId } from '@qywork/core'
import { type ContentStore, contentHashFromSha256 } from '../content.ts'
import type { Store } from '../db.ts'
import { INJECTED_INPUT_SQL } from './steps.ts'

/** 一个路径在撤回点之前的状态，与撤回范围内文件工具最后一次写入之后的内容。 */
export interface FileCheckpoint {
  path: string
  /** 撤回点之前的内容；null 表示撤回点之前该路径不存在。 */
  contentHash: string | null
  /** 撤回范围内最后一次成功写入之后的内容哈希；null 表示范围内没有成功的写入，或记录早于迁移 97。 */
  afterHash: string | null
  /**
   * 撤回范围内相邻两段之间，文件是否被文件工具之外的写入改动过（按记录顺序，后一段的原内容与前一段结束时的内容比较）：
   * `none` 没有；`modified` 有；`unknown` 前一段没有写入后的记录，而后一段的原内容与前一段的原内容不同，无法判定是谁修改的。
   */
  outsideWrites: 'none' | 'modified' | 'unknown'
}

/**
 * 记录 `path` 在本段首次修改之前的字节，`before` 为 null 表示该路径不存在。本段已记录过该路径时不做任何事。
 *
 * 段号在写事务中读取：注入的输入在工具执行之前落库，此后的修改都属于它所开的段。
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
    const segment =
      store.db
        .query<{ seq: number | null }, [string]>(
          `SELECT MAX(seq) AS seq FROM steps WHERE run_id = ? AND ${INJECTED_INPUT_SQL}`,
        )
        .get(runId)?.seq ?? 0
    const seen = store.db
      .query('SELECT 1 FROM file_checkpoints WHERE run_id = ? AND segment = ? AND path = ?')
      .get(runId, segment, path)
    if (seen) return
    const hash = before ? content.put(before).contentHash : null
    store.db
      .query(
        `INSERT INTO file_checkpoints (run_id, segment, path, content_hash, captured_at)
         VALUES (?,?,?,?,?)`,
      )
      .run(runId, segment, path, hash, Date.now())
  })
}

/**
 * 记录 `path` 在本次写入成功之后的内容（`sha256` 为十六进制的 SHA-256），写入该轮中该路径段号最大的记录。
 * 文件工具在 `recordFileCheckpoint` 之后、写入成功之后调用；该轮没有该路径的记录时不做任何事。
 *
 * 不要改为按当前段号更新：记录原内容与写入之间可以落库一条注入输入，此时当前段号下没有该路径的记录。
 */
export function recordFileWritten(store: Store, runId: RunId, path: string, sha256: string): void {
  store.db
    .query(
      `UPDATE file_checkpoints SET after_hash = ?1, written_at = ?2
       WHERE run_id = ?3 AND path = ?4
         AND segment = (SELECT MAX(segment) FROM file_checkpoints WHERE run_id = ?3 AND path = ?4)`,
    )
    .run(contentHashFromSha256(sha256), Date.now(), runId, path)
}

/**
 * 撤回范围内每个路径最早的一条记录（撤回点之前该路径的内容）、范围内写入时刻最晚的写入后哈希，
 * 以及相邻两段之间的外部修改（`outsideWrites`）。按路径排序。
 *
 * 范围是整轮删除的 `runIds`，加上被截断的一轮（`cut`）中段号不小于注入点 seq 的记录。
 * 按记录时刻而不是按轮次 id 取最早：子 agent 的轮次在父轮之后创建，却可能先于父轮修改同一文件。
 * 同一毫秒内按插入顺序（rowid）。写入后哈希按写入时刻取最晚的一条，理由相同：父轮与子 agent 的轮次可以交替写入同一文件。
 *
 * 不要只比较当前内容与最晚的写入后哈希：用户在两段之间修改文件、模型在其上继续写入时，当前内容就是最晚的一次写入，
 * 两段之间的修改只能由后一段的原内容与前一段结束时的内容不同看出。一段结束时的内容是它的写入后哈希；
 * 没有写入后哈希的一段（写入失败，或记录早于迁移 97）按原内容未变处理。父轮与子 agent 交替写入同一文件时，
 * 按记录顺序比较会把对方的写入判为外部修改：结果是该文件不还原，不会覆盖任何内容。
 */
export function earliestCheckpoints(
  store: Store,
  runIds: readonly string[],
  cut: { runId: string; seq: number } | null = null,
): FileCheckpoint[] {
  const rows = store.db
    .query<
      {
        path: string
        content_hash: string | null
        after_hash: string | null
        written_at: number | null
      },
      [string, string, number]
    >(
      `SELECT path, content_hash, after_hash, written_at FROM file_checkpoints
       WHERE run_id IN (SELECT value FROM json_each(?)) OR (run_id = ? AND segment >= ?)
       ORDER BY captured_at, rowid`,
    )
    .all(JSON.stringify(runIds), cut?.runId ?? '', cut?.seq ?? 0)
  /** 每个路径的结果，与它最近一段结束时的内容（`end`）及该内容是否来自写入后的记录（`recorded`）。 */
  const byPath = new Map<
    string,
    FileCheckpoint & { writtenAt: number; end: string | null; recorded: boolean }
  >()
  for (const r of rows) {
    const entry = byPath.get(r.path)
    if (!entry) {
      byPath.set(r.path, {
        path: r.path,
        contentHash: r.content_hash,
        afterHash: r.after_hash,
        outsideWrites: 'none',
        writtenAt: r.after_hash !== null ? (r.written_at ?? -1) : -1,
        end: r.after_hash ?? r.content_hash,
        recorded: r.after_hash !== null,
      })
      continue
    }
    if (r.content_hash !== entry.end && entry.outsideWrites !== 'modified') {
      entry.outsideWrites = entry.recorded ? 'modified' : 'unknown'
    }
    if (r.after_hash !== null && r.written_at !== null && r.written_at >= entry.writtenAt) {
      entry.afterHash = r.after_hash
      entry.writtenAt = r.written_at
    }
    entry.end = r.after_hash ?? r.content_hash
    entry.recorded = r.after_hash !== null
  }
  return [...byPath.values()]
    .map(({ path, contentHash, afterHash, outsideWrites }) => ({
      path,
      contentHash,
      afterHash,
      outsideWrites,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
