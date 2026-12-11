/**
 * 以新内容替换一个已存在的文件：写入同目录的临时文件后改名覆盖。读取方与中途失败只会留下完整的旧内容或新内容；
 * 原地截断再写入时，写入中途出错或进程退出会留下被截断的文件，原内容无法恢复。
 *
 * 目录项不允许替换时原地写入：Windows 上文件被其他句柄打开、且该句柄未允许删除共享时，改名在重试后仍报
 * `EPERM` / `EACCES` / `EBUSY`，而文件本身仍可写入。原地写入不具备原子性；不写入时这次修改无法完成，
 * 且错误中只有临时文件的改名。
 */

import { randomUUID } from 'node:crypto'
import { chmod, open, rm, stat, writeFile } from 'node:fs/promises'
import { renameWithRetry } from '../rename.ts'
import { noteReplaced } from '../workspace-watch.ts'

/** 改名的重试结束后仍为这些错误码时，按目录项不允许替换处理，改为原地写入。 */
const ENTRY_LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY'])

/**
 * `abs` 必须是解析后的真实路径（`resolveWritablePath` 的结果）。改名替换的是该目录项本身：
 * 传入符号链接的路径时，链接被替换为普通文件，链接的目标不变。不要在此处再解析一次链接：
 * 解析与改名之间目录项被换成指向根目录之外的链接时，写入会经该链接落到边界之外。
 *
 * 临时文件取原文件的权限位（可执行位等）。目标不存在时以 ENOENT 失败，覆盖修改不变为新建。
 * 改名之前把原文件的创建时间告知工作区观察器（`noteReplaced`）：改名后的文件是新建的临时文件，
 * 观察器按创建时间判定时，与本次写入重叠的观察窗口把这次修改报告为新建。
 */
export async function replaceFile(abs: string, bytes: Uint8Array): Promise<void> {
  const { mode, birthtimeMs } = await stat(abs)
  noteReplaced(abs, birthtimeMs)
  const temporary = `${abs}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, bytes, { flag: 'wx' })
    // 创建时的 mode 参数受 umask 约束，权限位以 chmod 设置。
    await chmod(temporary, mode & 0o7777)
    const locked = await renameWithRetry(temporary, abs).then(
      () => false,
      (err: NodeJS.ErrnoException | null) => {
        if (!ENTRY_LOCKED.has(err?.code ?? '')) throw err
        return true
      },
    )
    if (locked) await overwrite(abs, bytes)
  } finally {
    // 改名成功后临时文件已不存在；失败时删除它，删除失败不覆盖原有的错误。
    await rm(temporary, { force: true }).catch(() => {})
  }
}

/** 原地写入。`r+` 不创建文件：目标被并发删除时不能把覆盖修改变成新建。 */
async function overwrite(abs: string, bytes: Uint8Array): Promise<void> {
  const file = await open(abs, 'r+')
  try {
    await file.writeFile(bytes)
    await file.truncate(bytes.byteLength)
  } finally {
    await file.close()
  }
}
