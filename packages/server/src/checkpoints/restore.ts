/**
 * 撤回时把文件还原到撤回点之前：按 `store` 的 `rewindFiles` 给出的每个路径最早的原内容写回，原本不存在的文件删除。
 *
 * 只写回本会话的文件工具当初写过的路径（记录时已经过该次调用的路径判定），不按当前的权限模式重新判定：
 * 还原由用户发起，撤销的是模型在这些轮次中做过的写入，模式此后可能已经改变。
 * 只覆盖或删除内容仍是模型最后写入的文件（与 `afterHash` 相同）：不同时说明之后被用户、其他会话或命令修改过，
 * 该文件不还原，在结果中报告。撤回范围内两段之间被外部修改过（`outsideWrites`）的文件同样不还原：最后一次写入建立在
 * 外部修改之上时，当前内容等于最后一次写入，比较当前内容无法发现。没有写入后记录（`afterHash` 为 null）或无法判定两段之间
 * 是否被修改的文件同样不覆盖、不删除。
 * 当前不存在的文件按原内容重建，已是原内容的文件不改动：两者都不会丢失任何内容。
 * 记录之后路径被换成链接（目录联接、符号链接）时拒绝该路径：此时写入或删除的是链接指向的其他位置。
 *
 * 先检查全部路径再写入：有路径当前无法写入（被占用、只读，或需要重建而上级路径不是目录）时一个文件都不改动，返回这些路径，
 * 由调用方放弃本次撤回。
 * 照常撤回时检查点随轮次删除、原内容随之回收，这些文件再也无法还原。
 *
 * 全部为同步文件操作。调用方在同一个同步段中检查会话是否忙碌、还原文件、删除记录：其间有 await 时，
 * 新的一轮可以在检查之后开始写入同一批文件；先删除记录再还原时，原内容已无人引用，并发的回收（删除其他会话）会先删除它。
 */

import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import { contentHashOf, type FileCheckpoint } from '@qywork/store'
import { displayPath } from '@qywork/tools'

/** 一个路径与它未还原或无法写入的原因；路径按 `displayPath` 显示，工作区已移除时为绝对路径。 */
export interface RestoreProblem {
  path: string
  reason: string
}

export interface RestoreReport {
  /** 已处于撤回点之前状态的路径数：写回原内容、删除原本不存在的文件，或本来就是原状态。 */
  restored: number
  /** 未还原的路径与原因。一个路径未还原不影响其余路径。 */
  failed: RestoreProblem[]
}

/** `ok` 为 false 时没有改动任何文件，`blocked` 是当前无法写入或删除的路径。 */
export type RestoreOutcome =
  | { ok: true; report: RestoreReport }
  | { ok: false; blocked: RestoreProblem[] }

/** 不还原该路径的原因：路径的状态决定，等待或重试不会改变。 */
class RestoreSkip extends Error {}

/** 该路径当前无法写入：整次还原不执行，用户处理之后可以重试。 */
class RestoreBlocked extends Error {}

/** 对一个路径要执行的写入；null 表示已是原状态。 */
type Action = { write: Uint8Array } | { unlink: true } | null

/** `root` 为该会话所属工作区，只用于显示路径；工作区已移除时为 null，显示绝对路径。 */
export function restoreFiles(
  entries: readonly FileCheckpoint[],
  read: (contentHash: string) => Uint8Array | null,
  root: string | null,
): RestoreOutcome {
  const shown = (path: string) => (root ? displayPath(root, path) : path)
  const report: RestoreReport = { restored: 0, failed: [] }
  const blocked: RestoreProblem[] = []
  const planned: { path: string; action: Action }[] = []
  for (const entry of entries) {
    try {
      planned.push({ path: entry.path, action: plan(entry, read) })
    } catch (err) {
      const problem = { path: shown(entry.path), reason: reasonOf(err) }
      if (err instanceof RestoreSkip) report.failed.push(problem)
      else blocked.push(problem)
    }
  }
  if (blocked.length > 0) return { ok: false, blocked }
  for (const { path, action } of planned) {
    try {
      if (action && 'write' in action) {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, action.write)
      } else if (action) {
        unlinkSync(path)
      }
      report.restored++
    } catch (err) {
      report.failed.push({ path: shown(path), reason: reasonOf(err) })
    }
  }
  return { ok: true, report }
}

/**
 * 求出一个路径要执行的写入，不改动文件。不还原时抛出 `RestoreSkip`；无法写入时抛出 `RestoreBlocked` 或读取、写入检查的原始错误。
 * 写入检查以读写方式打开该文件：被其他程序独占或只读时在此失败，而不是在部分文件已写回之后失败。
 */
function plan(entry: FileCheckpoint, read: (contentHash: string) => Uint8Array | null): Action {
  const { path, contentHash, afterHash, outsideWrites } = entry
  assertSameLocation(path)
  const current = lstatSync(path, { throwIfNoEntry: false })
  if (current?.isSymbolicLink()) throw new RestoreSkip('路径已指向其他位置')
  if (current?.isDirectory()) throw new RestoreSkip('该路径现在是目录')
  const original = contentHash === null ? null : read(contentHash)
  if (contentHash !== null && !original) throw new RestoreSkip('原内容已缺失')
  if (!current) {
    if (!original) return null
    assertCreatable(path)
    return { write: original }
  }
  const now = contentHashOf(readFileSync(path))
  if (now === contentHash) return null
  if (afterHash === null || outsideWrites === 'unknown') {
    throw new RestoreSkip('未记录写入后的内容')
  }
  if (outsideWrites === 'modified' || now !== afterHash) throw new RestoreSkip('之后已被修改')
  closeSync(openSync(path, 'r+'))
  return original ? { write: original } : { unlink: true }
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
  if (!same) throw new RestoreSkip('路径已指向其他位置')
}

/**
 * 重建当前不存在的文件之前，确认各级上级目录可以建立：最近一级已存在的上级必须是目录。
 * 不要省去：上级路径被换成同名文件时 mkdir 以 EEXIST 失败，而此时撤回已经执行，检查点随之删除、原内容随之回收。
 * Windows 上上级是文件时对其下路径的 lstat 报告 ENOENT，与不存在无法区分，因此逐级向上检查。
 */
function assertCreatable(path: string): void {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (stat) {
      if (!stat.isDirectory()) throw new RestoreBlocked('上级路径不是目录')
      return
    }
    if (dirname(dir) === dir) return
  }
}

function reasonOf(err: unknown): string {
  if (err instanceof RestoreSkip || err instanceof RestoreBlocked) return err.message
  const code = (err as NodeJS.ErrnoException | null)?.code
  // POSIX 上上级是文件时 lstat 以 ENOTDIR 抛出，与 `assertCreatable` 是同一种情形。
  if (code === 'ENOTDIR') return '上级路径不是目录'
  if (code === 'EBUSY') return '文件被占用'
  if (code === 'EPERM' || code === 'EACCES') return '没有写入权限'
  return err instanceof Error ? err.message : String(err)
}
