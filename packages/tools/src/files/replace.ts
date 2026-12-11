/**
 * 以新内容替换一个已存在的文件：写入同目录的临时文件后改名覆盖。读取方与中途失败只会留下完整的旧内容或新内容；
 * 原地截断再写入时，写入中途出错或进程退出会留下被截断的文件，原内容无法恢复。
 */

import { randomUUID } from 'node:crypto'
import { chmod, rm, stat, writeFile } from 'node:fs/promises'
import { renameWithRetry } from '../rename.ts'

/**
 * `abs` 必须是解析后的真实路径（`resolveWritablePath` 的结果）。改名替换的是该目录项本身：
 * 传入符号链接的路径时，链接被替换为普通文件，链接的目标不变。不要在此处再解析一次链接：
 * 解析与改名之间目录项被换成指向根目录之外的链接时，写入会经该链接落到边界之外。
 *
 * 临时文件取原文件的权限位（可执行位等）。目标不存在时以 ENOENT 失败，覆盖修改不变为新建。
 */
export async function replaceFile(abs: string, bytes: Uint8Array): Promise<void> {
  const { mode } = await stat(abs)
  const temporary = `${abs}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, bytes, { flag: 'wx' })
    // 创建时的 mode 参数受 umask 约束，权限位以 chmod 设置。
    await chmod(temporary, mode & 0o7777)
    await renameWithRetry(temporary, abs)
  } finally {
    // 改名成功后临时文件已不存在；失败时删除它，删除失败不覆盖原有的错误。
    await rm(temporary, { force: true }).catch(() => {})
  }
}
