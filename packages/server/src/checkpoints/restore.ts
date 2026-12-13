/**
 * 撤回时把文件还原到撤回点之前：按 `store` 的 `rewindFiles` 给出的每个路径最早的原内容写回，原本不存在的文件删除。
 *
 * 只写回本会话的文件工具当初写过的路径（记录时已经过该次调用的路径判定），不按当前的权限模式重新判定：
 * 还原由用户发起，撤销的是模型在这些轮次中做过的写入，模式此后可能已经改变。
 * 记录之后路径被换成链接（目录联接、符号链接）时拒绝该路径：此时写入或删除的是链接指向的其他位置。
 *
 * 全部为同步文件操作。调用方在同一个同步段中检查会话是否忙碌、还原文件、删除记录：其间有 await 时，
 * 新的一轮可以在检查之后开始写入同一批文件；先删除记录再还原时，原内容已无人引用，并发的回收（删除其他会话）会先删除它。
 */

import { lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { FileCheckpoint } from '@qywork/store'
import { displayPath } from '@qywork/tools'

export interface RestoreReport {
  /** 已还原的路径数：写回原内容，或删除原本不存在的文件。 */
  restored: number
  /** 未还原的路径（按 `displayPath` 显示）与原因。一个路径失败不影响其余路径。 */
  failed: { path: string; reason: string }[]
}

class RestoreError extends Error {}

/** `root` 为该会话所属工作区，只用于显示路径；工作区已移除时为 null，显示绝对路径。 */
export function restoreFiles(
  entries: readonly FileCheckpoint[],
  read: (contentHash: string) => Uint8Array | null,
  root: string | null,
): RestoreReport {
  const report: RestoreReport = { restored: 0, failed: [] }
  for (const entry of entries) {
    try {
      restoreOne(entry, read)
      report.restored++
    } catch (err) {
      report.failed.push({
        path: root ? displayPath(root, entry.path) : entry.path,
        reason: reasonOf(err),
      })
    }
  }
  return report
}

function restoreOne(entry: FileCheckpoint, read: (contentHash: string) => Uint8Array | null): void {
  const { path, contentHash } = entry
  assertSameLocation(path)
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current?.isSymbolicLink()) throw new RestoreError('路径已指向其他位置')
  if (current?.isDirectory()) throw new RestoreError('该路径现在是目录')
  if (contentHash === null) {
    if (current) unlinkSync(path)
    return
  }
  const bytes = read(contentHash)
  if (!bytes) throw new RestoreError('原内容已缺失')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
}

/**
 * 记录的路径是文件工具解析后的真实路径。最近一级已存在的上级目录的真实路径与记录不同，说明其间有一级被换成了链接。
 * Windows 上按不区分大小写比较：文件系统不区分大小写，只改了大小写的目录仍是同一位置。
 */
function assertSameLocation(path: string): void {
  let dir = dirname(path)
  while (!lstatSync(dir, { throwIfNoEntry: false })) {
    const parent = dirname(dir)
    if (parent === dir) return
    dir = parent
  }
  const real = realpathSync.native(dir)
  const same =
    process.platform === 'win32' ? real.toLowerCase() === dir.toLowerCase() : real === dir
  if (!same) throw new RestoreError('路径已指向其他位置')
}

function reasonOf(err: unknown): string {
  if (err instanceof RestoreError) return err.message
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (code === 'EBUSY') return '文件被占用'
  if (code === 'EPERM' || code === 'EACCES') return '没有写入权限'
  return err instanceof Error ? err.message : String(err)
}
