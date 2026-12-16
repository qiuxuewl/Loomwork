/**
 * 覆盖 `checkpoints/restore.ts`：按检查点写回原内容、删除原本不存在的文件；只覆盖或删除仍是模型最后写入内容的文件，
 * 之后被修改（含撤回范围内两段之间的外部修改）或没有写入后记录的文件跳过并逐个报告；有目标无法写入（含需要重建而上级路径不是目录）时
 * 不改动任何文件；路径在记录之后被换成链接时拒绝。
 */

import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contentHashOf } from '@qywork/store'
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

const bytes = (text: string) => new TextEncoder().encode(text)
/** 正文库的替身：按内容哈希存取原内容。 */
const blobs = new Map<string, Uint8Array>()
const put = (text: string) => {
  const hash = contentHashOf(bytes(text))
  blobs.set(hash, bytes(text))
  return hash
}
const read = (hash: string) => blobs.get(hash) ?? null
/** 模型写入 `text` 之后记录的写入后哈希。 */
const wrote = (text: string) => contentHashOf(bytes(text))

test('写回原内容、删除原本不存在的文件、重建被删除的文件与目录；已是原状态的路径不改动', async () => {
  const ws = await root()
  writeFileSync(join(ws, 'modified.txt'), '模型改过')
  writeFileSync(join(ws, 'created.txt'), '模型新建')
  writeFileSync(join(ws, 'unchanged.txt'), '原文未变')
  const outcome = restoreFiles(
    [
      {
        path: join(ws, 'modified.txt'),
        contentHash: put('原文'),
        afterHash: wrote('模型改过'),
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'created.txt'),
        contentHash: null,
        afterHash: wrote('模型新建'),
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'gone', 'deep.txt'),
        contentHash: put('被删除前'),
        afterHash: wrote('x'),
        outsideWrites: 'none',
      },
      { path: join(ws, 'never.txt'), contentHash: null, afterHash: null, outsideWrites: 'none' },
      // 写入失败的一段：没有写入后的记录，文件仍是原内容。
      {
        path: join(ws, 'unchanged.txt'),
        contentHash: put('原文未变'),
        afterHash: null,
        outsideWrites: 'none',
      },
    ],
    read,
    ws,
  )
  expect(outcome).toEqual({ ok: true, report: { restored: 5, failed: [] } })
  expect(readFileSync(join(ws, 'modified.txt'), 'utf8')).toBe('原文')
  expect(existsSync(join(ws, 'created.txt'))).toBe(false)
  expect(readFileSync(join(ws, 'gone', 'deep.txt'), 'utf8')).toBe('被删除前')
  expect(existsSync(join(ws, 'never.txt'))).toBe(false)
  expect(readFileSync(join(ws, 'unchanged.txt'), 'utf8')).toBe('原文未变')
})

/**
 * 原始失败形状：模型写入之后用户、其他会话或命令又修改了文件，撤回并还原时这些修改被原内容覆盖，
 * 模型新建、之后被写入内容的文件被删除，响应仍报告全部还原成功。
 */
test('当前内容不是模型最后写入的内容：不覆盖、不删除，逐个报告；其余路径照常还原', async () => {
  const ws = await root()
  writeFileSync(join(ws, 'edited.txt'), '模型写入之后用户又改过')
  writeFileSync(join(ws, 'notes.md'), '模型新建之后用户写入的纪要')
  writeFileSync(join(ws, 'legacy.txt'), '没有写入后记录')
  writeFileSync(join(ws, 'ok.txt'), '模型改过')
  const outcome = restoreFiles(
    [
      {
        path: join(ws, 'edited.txt'),
        contentHash: put('原文'),
        afterHash: wrote('模型改过'),
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'legacy.txt'),
        contentHash: put('原文'),
        afterHash: null,
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'notes.md'),
        contentHash: null,
        afterHash: wrote('模型新建'),
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'ok.txt'),
        contentHash: put('原文'),
        afterHash: wrote('模型改过'),
        outsideWrites: 'none',
      },
    ],
    read,
    ws,
  )
  expect(outcome).toEqual({
    ok: true,
    report: {
      restored: 1,
      failed: [
        { path: 'edited.txt', reason: '之后已被修改' },
        { path: 'legacy.txt', reason: '未记录写入后的内容' },
        { path: 'notes.md', reason: '之后已被修改' },
      ],
    },
  })
  expect(readFileSync(join(ws, 'edited.txt'), 'utf8')).toBe('模型写入之后用户又改过')
  expect(readFileSync(join(ws, 'notes.md'), 'utf8')).toBe('模型新建之后用户写入的纪要')
  expect(readFileSync(join(ws, 'legacy.txt'), 'utf8')).toBe('没有写入后记录')
  expect(readFileSync(join(ws, 'ok.txt'), 'utf8')).toBe('原文')
})

test('原内容缺失或路径现在是目录：跳过并报告，其余路径照常还原', async () => {
  const ws = await root()
  mkdirSync(join(ws, 'now-dir'))
  writeFileSync(join(ws, 'missing-blob.txt'), '模型改过')
  writeFileSync(join(ws, 'ok.txt'), '模型改过')
  const outcome = restoreFiles(
    [
      {
        path: join(ws, 'missing-blob.txt'),
        contentHash: 'sha256:不存在',
        afterHash: wrote('模型改过'),
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'now-dir'),
        contentHash: null,
        afterHash: wrote('x'),
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'ok.txt'),
        contentHash: put('原文'),
        afterHash: wrote('模型改过'),
        outsideWrites: 'none',
      },
    ],
    read,
    ws,
  )
  expect(outcome).toEqual({
    ok: true,
    report: {
      restored: 1,
      failed: [
        { path: 'missing-blob.txt', reason: '原内容已缺失' },
        { path: 'now-dir', reason: '该路径现在是目录' },
      ],
    },
  })
  expect(readFileSync(join(ws, 'ok.txt'), 'utf8')).toBe('原文')
})

/**
 * 原始失败形状：一个文件无法写入（被占用、只读）时撤回照常执行，检查点随轮次删除、原内容被回收，该文件再也无法还原。
 */
test('有目标当前无法写入：不改动任何文件，返回无法写入的路径', async () => {
  const ws = await root()
  writeFileSync(join(ws, 'readonly.txt'), '模型改过')
  writeFileSync(join(ws, 'ok.txt'), '模型改过')
  writeFileSync(join(ws, 'created.txt'), '模型新建')
  chmodSync(join(ws, 'readonly.txt'), 0o444)
  try {
    const outcome = restoreFiles(
      [
        {
          path: join(ws, 'created.txt'),
          contentHash: null,
          afterHash: wrote('模型新建'),
          outsideWrites: 'none',
        },
        {
          path: join(ws, 'ok.txt'),
          contentHash: put('原文'),
          afterHash: wrote('模型改过'),
          outsideWrites: 'none',
        },
        {
          path: join(ws, 'readonly.txt'),
          contentHash: put('只读原文'),
          afterHash: wrote('模型改过'),
          outsideWrites: 'none',
        },
      ],
      read,
      ws,
    )
    expect(outcome).toEqual({
      ok: false,
      blocked: [{ path: 'readonly.txt', reason: '没有写入权限' }],
    })
    expect(readFileSync(join(ws, 'ok.txt'), 'utf8')).toBe('模型改过')
    expect(readFileSync(join(ws, 'created.txt'), 'utf8')).toBe('模型新建')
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
  const outcome = restoreFiles(
    [
      {
        path: join(ws, 'sub', 'victim.txt'),
        contentHash: null,
        afterHash: wrote('工作区外的文件'),
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'sub', 'new.txt'),
        contentHash: put('x'),
        afterHash: wrote('y'),
        outsideWrites: 'none',
      },
    ],
    read,
    ws,
  )
  expect(outcome).toEqual({
    ok: true,
    report: {
      restored: 0,
      failed: [
        { path: 'sub/victim.txt', reason: '路径已指向其他位置' },
        { path: 'sub/new.txt', reason: '路径已指向其他位置' },
      ],
    },
  })
  expect(readFileSync(join(outside, 'victim.txt'), 'utf8')).toBe('工作区外的文件')
  expect(existsSync(join(outside, 'new.txt'))).toBe(false)
})

/**
 * 原始失败形状：用户在两轮模型写入之间修改了文件，第二轮在用户的内容上继续写入；撤回到第一轮之前时当前内容即最后一次写入，
 * 用户在两轮之间写入的内容被原内容覆盖，响应报告全部还原成功。
 */
test('撤回范围内两段之间有外部修改或无法判定：当前内容即使是最后一次写入也不覆盖、不删除', async () => {
  const ws = await root()
  writeFileSync(join(ws, 'between.md'), '模型第二轮写入')
  writeFileSync(join(ws, 'unknown.md'), '模型第二轮写入')
  writeFileSync(join(ws, 'created.md'), '模型第二轮写入')
  const outcome = restoreFiles(
    [
      {
        path: join(ws, 'between.md'),
        contentHash: put('初稿'),
        afterHash: wrote('模型第二轮写入'),
        outsideWrites: 'modified',
      },
      {
        path: join(ws, 'created.md'),
        contentHash: null,
        afterHash: wrote('模型第二轮写入'),
        outsideWrites: 'modified',
      },
      {
        path: join(ws, 'unknown.md'),
        contentHash: put('初稿'),
        afterHash: wrote('模型第二轮写入'),
        outsideWrites: 'unknown',
      },
    ],
    read,
    ws,
  )
  expect(outcome).toEqual({
    ok: true,
    report: {
      restored: 0,
      failed: [
        { path: 'between.md', reason: '之后已被修改' },
        { path: 'created.md', reason: '之后已被修改' },
        { path: 'unknown.md', reason: '未记录写入后的内容' },
      ],
    },
  })
  expect(readFileSync(join(ws, 'between.md'), 'utf8')).toBe('模型第二轮写入')
  expect(readFileSync(join(ws, 'created.md'), 'utf8')).toBe('模型第二轮写入')
})

/**
 * 原始失败形状：需要重建的文件所在的目录被换成同名文件，写回在 mkdir 时失败（EEXIST）；预检没有发现，撤回照常执行，
 * 检查点随轮次删除、原内容随之回收。
 */
test('需要重建的文件的上级路径现在是文件：不改动任何文件，返回无法写入的路径', async () => {
  const ws = await root()
  writeFileSync(join(ws, 'sub'), '同名文件')
  writeFileSync(join(ws, 'ok.txt'), '模型改过')
  const outcome = restoreFiles(
    [
      {
        path: join(ws, 'ok.txt'),
        contentHash: put('原文'),
        afterHash: wrote('模型改过'),
        outsideWrites: 'none',
      },
      {
        path: join(ws, 'sub', 'deep', 'a.md'),
        contentHash: put('子目录中的原文'),
        afterHash: wrote('改后'),
        outsideWrites: 'none',
      },
    ],
    read,
    ws,
  )
  expect(outcome).toEqual({
    ok: false,
    blocked: [{ path: 'sub/deep/a.md', reason: '上级路径不是目录' }],
  })
  expect(readFileSync(join(ws, 'ok.txt'), 'utf8')).toBe('模型改过')
  expect(readFileSync(join(ws, 'sub'), 'utf8')).toBe('同名文件')
})
