/**
 * 数据的定期备份：主账本与正文库每天备份一次，每次一个以开始时刻命名的目录，保留最近 `KEEP` 份。
 *
 * 本模块不保存状态：上一次备份的时刻取自备份目录中各子目录的名称，每个 tick 重新读取。
 * 备份先写入带 `.partial` 后缀的目录，全部写完后改名。本次未写成完整的一份（检查点未能清空、复制或改名出错）时当场删除该目录；
 * 进程在复制期间退出时留下的该目录，下一次备份之前删除。
 * 剩余空间不足以容纳全部副本并保留 `RESERVE_BYTES` 时不备份：副本写满磁盘时，账本与正文库随后的写入失败。
 *
 * 有写入账本的任务在运行时不备份：复制期间检查点暂停（`store` 的 `backupDatabases`），-wal 文件随写入增长。
 */

import type { Database } from 'bun:sqlite'
import { statSync } from 'node:fs'
import { mkdir, readdir, rename, rm, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { log } from '@qywork/core'
import { backupDatabases } from '@qywork/store'

/** 两次备份的最短间隔。 */
const INTERVAL_MS = 24 * 60 * 60 * 1000

/** 保留的份数。保留两份：最近一份取自已损坏的库时，仍有上一份可用。 */
const KEEP = 2

/** 每 10 分钟检查一次是否到期。到期而有写入账本的任务在运行时，下一个 tick 再检查。 */
const BACKUP_TICK_MS = 10 * 60 * 1000

const PARTIAL = '.partial'

/** 副本写完之后磁盘上至少保留的空间：复制期间与之后账本、正文库与工作区仍在写入。 */
const RESERVE_BYTES = 512 * 1024 * 1024

export interface DataBackupDeps {
  /** 待备份的库，`name` 是它在备份目录中的文件名。 */
  databases: readonly { db: Database; name: string }[]
  /** 备份的根目录，每次备份是其中一个子目录。 */
  dir: string
  /** 是否开启。每个 tick 读取，设置页修改后无需重启。 */
  enabled(): boolean
  /** 是否有写入账本的任务在运行。 */
  busy(): boolean
  now?(): number
  /** 备份目录所在卷的剩余空间（字节），缺省按 `statfs` 读取。 */
  freeSpace?(dir: string): Promise<number>
}

async function statfsFree(dir: string): Promise<number> {
  const fs = await statfs(dir)
  return fs.bavail * fs.bsize
}

/** 一个库的副本所需的空间：主文件加 -wal 文件。备份前的检查点把 -wal 中的内容写回主文件。 */
function copySize(filename: string): number {
  const size = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0
  return size(filename) + size(`${filename}-wal`)
}

/** 备份目录的名称：本地时间的 `年月日-时分秒`，按名称排序即按时间排序。 */
export function backupName(at: number): string {
  const d = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')
  return (
    `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}` +
    `-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`
  )
}

/** 由目录名称还原备份的时刻；不是 `backupName` 生成的名称时为 null。 */
export function backupTime(name: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(name)
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  return new Date(y, mo - 1, d, h, mi, s).getTime()
}

/**
 * 到期时备份一次。返回本次的结果：`done` 已写入一份，`skipped` 未到期、未开启、有写入账本的任务在运行、上一次尚未结束或剩余空间不足，
 * `retry` 数据库此刻无法取得一致的副本（见 `backupDatabases`），下一个 tick 重试。
 */
export function startDataBackup(
  deps: DataBackupDeps,
  tickMs = BACKUP_TICK_MS,
): { run(): Promise<'done' | 'skipped' | 'retry'>; stop(): void } {
  const now = deps.now ?? Date.now
  let running = false

  const run = async (): Promise<'done' | 'skipped' | 'retry'> => {
    if (running || !deps.enabled() || deps.busy()) return 'skipped'
    running = true
    try {
      const names = await readdir(deps.dir).catch(() => [] as string[])
      const complete = names.filter((name) => backupTime(name) !== null).sort()
      const latest = backupTime(complete.at(-1) ?? '')
      if (latest !== null && now() - latest < INTERVAL_MS) return 'skipped'

      for (const name of names.filter((n) => n.endsWith(PARTIAL))) {
        await rm(join(deps.dir, name), { recursive: true, force: true })
      }
      await mkdir(deps.dir, { recursive: true })
      const needed = deps.databases.reduce((n, { db }) => n + copySize(db.filename), 0)
      const free = await (deps.freeSpace ?? statfsFree)(deps.dir)
      if (free < needed + RESERVE_BYTES) {
        log.warn('backup', '剩余空间不足，本次未备份', { dir: deps.dir, needed, free })
        return 'skipped'
      }
      const name = backupName(now())
      const partial = join(deps.dir, `${name}${PARTIAL}`)
      await mkdir(partial, { recursive: true })
      let kept = false
      try {
        const written = await backupDatabases(
          deps.databases.map(({ db, name: file }) => ({ db, to: join(partial, file) })),
        )
        if (!written) return 'retry'
        await rename(partial, join(deps.dir, name))
        kept = true
      } finally {
        if (!kept) await rm(partial, { recursive: true, force: true })
      }
      // 新的一份写完之后才删除旧的：先删除时，写入失败会使可用的备份少于 `KEEP` 份。
      for (const old of [...complete, name].sort().slice(0, -KEEP)) {
        await rm(join(deps.dir, old), { recursive: true, force: true })
      }
      log.info('backup', '数据已备份', { dir: join(deps.dir, name) })
      return 'done'
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => {
    // 计时器回调中未捕获的拒绝会终止进程：备份失败只写日志，下一个 tick 重试。
    run().catch((err: unknown) => {
      log.error('backup', `数据备份失败：${err instanceof Error ? err.message : String(err)}`)
    })
  }, tickMs)
  timer.unref?.()
  return { run, stop: () => clearInterval(timer) }
}
