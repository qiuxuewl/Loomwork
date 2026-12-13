/**
 * 覆盖 `checkpoints/restore.ts`：按检查点写回原内容、删除原本不存在的文件，逐个路径报告失败而不中断其余路径，
 * 路径在记录之后被换成链接时拒绝。
 */

import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { restoreFiles } from './restore.ts'

const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) {
    await rm(d, { recursive: true, force: true }).catch(() => {})
  }
})

async function root(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'qywork-restore-')))
  dirs.push(dir)
  return dir
}

/** 正文库的替身：哈希即正文本身。 */
const blobs = new Map<string, Uint8Array>()
const put = (text: string) => {
  const hash = `sha256:${text}`
  blobs.set(hash, new TextEncoder().encode(text))
  return hash
}
const read = (hash: string) => blobs.get(hash) ?? null

test('写回原内容、删除原本不存在的文件、重建被删除的文件与目录', async () => {
  const ws = await root()
  writeFileSync(join(ws, 'modified.txt'), '模型改过')
  writeFileSync(join(ws, 'created.txt'), '模型新建')
  const report = restoreFiles(
    [
      { path: join(ws, 'modified.txt'), contentHash: put('原文') },
      { path: join(ws, 'created.txt'), contentHash: null },
      { path: join(ws, 'gone', 'deep.txt'), contentHash: put('被删除前') },
      { path: join(ws, 'never.txt'), contentHash: null },
    ],
    read,
    ws,
  )
  expect(report).toEqual({ restored: 4, failed: [] })
  expect(readFileSync(join(ws, 'modified.txt'), 'utf8')).toBe('原文')
  expect(existsSync(join(ws, 'created.txt'))).toBe(false)
  expect(readFileSync(join(ws, 'gone', 'deep.txt'), 'utf8')).toBe('被删除前')
  expect(existsSync(join(ws, 'never.txt'))).toBe(false)
})

test('部分路径无法还原时逐个报告，其余路径照常还原', async () => {
  const ws = await root()
  writeFileSync(join(ws, 'readonly.txt'), '模型改过')
  chmodSync(join(ws, 'readonly.txt'), 0o444)
  mkdirSync(join(ws, 'now-dir'))
  writeFileSync(join(ws, 'ok.txt'), '模型改过')
  try {
    const report = restoreFiles(
      [
        { path: join(ws, 'missing-blob.txt'), contentHash: 'sha256:不存在' },
        { path: join(ws, 'now-dir'), contentHash: null },
        { path: join(ws, 'ok.txt'), contentHash: put('原文') },
        { path: join(ws, 'readonly.txt'), contentHash: put('只读原文') },
      ],
      read,
      ws,
    )
    expect(report.restored).toBe(1)
    expect(report.failed).toEqual([
      { path: 'missing-blob.txt', reason: '原内容已缺失' },
      { path: 'now-dir', reason: '该路径现在是目录' },
      { path: 'readonly.txt', reason: '没有写入权限' },
    ])
    expect(readFileSync(join(ws, 'ok.txt'), 'utf8')).toBe('原文')
    expect(readFileSync(join(ws, 'readonly.txt'), 'utf8')).toBe('模型改过')
  } finally {
    chmodSync(join(ws, 'readonly.txt'), 0o644)
  }
})

/** 模型可以在记录之后用命令把目录换成指向别处的链接：还原不得写入或删除链接指向的位置。 */
test('记录之后所在目录被换成链接：拒绝该路径，链接指向的位置不受影响', async () => {
  const ws = await root()
  const outside = await root()
  writeFileSync(join(outside, 'victim.txt'), '工作区外的文件')
  symlinkSync(outside, join(ws, 'sub'), 'junction')
  const report = restoreFiles(
    [
      { path: join(ws, 'sub', 'victim.txt'), contentHash: null },
      { path: join(ws, 'sub', 'new.txt'), contentHash: put('x') },
    ],
    read,
    ws,
  )
  expect(report.restored).toBe(0)
  expect(report.failed.map((f) => f.reason)).toEqual(['路径已指向其他位置', '路径已指向其他位置'])
  expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('工作区外的文件')
  expect(existsSync(join(outside, 'new.txt'))).toBe(false)
})
