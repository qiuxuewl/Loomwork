/**
 * 文件检查点的工具一侧。覆盖范围：`files/port.ts` 的 `FileCheckpointPort` 在各写入点的调用（写入之前的 `capture` 与写入之后的 `written`）：
 * `files.ts` 的 `write_file`（经 `writeWholeFile`）与 `edit_file`、`shell.ts` 的 `run_command` 的 `files`、
 * `office.ts` 的 `write_office` 与 `export_office_pdf`。记录的落盘与按轮去重由 `store` 的 `repos/file-checkpoints.test.ts` 覆盖。
 */

import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openBatchBudget, Ports, provide, type ToolContext, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { registerBuiltinTools } from '../index.ts'
import { OfficePort } from '../office/port.ts'
import { exportOfficePdfTool, readOfficeTool, writeOfficeTool } from '../office.ts'
import { commandShell } from '../process/command-shell.ts'
import { FileCheckpointPort } from './port.ts'

const OFFICE: OfficePort = {
  python: process.execPath,
  worker: join(import.meta.dir, '..', 'office-worker.test-helper.ts'),
  apps: {
    docx: { available: true, reason: '' },
    xlsx: { available: true, reason: '' },
    pptx: { available: true, reason: '' },
  },
  videoDecoder: true,
  enabled: () => true,
}

/** 记录每次调用的路径、传入的原内容，以及调用时磁盘上该路径的实际内容（据此判定调用发生在写入之前）。 */
interface Captured {
  path: string
  before: string | null
  onDisk: string | null
}

/** 记录每次写入之后的调用：路径、传入的摘要，以及调用时磁盘上该路径内容的摘要（据此判定传入的是写入后的内容）。 */
interface Written {
  path: string
  sha256: string
  onDisk: string | null
}

const digest = (path: string) =>
  existsSync(path) ? new Bun.CryptoHasher('sha256').update(readFileSync(path)).digest('hex') : null

function setup(root: string, opts: { fail?: boolean } = {}) {
  const captured: Captured[] = []
  const written: Written[] = []
  const port: FileCheckpointPort = {
    capture(path, before) {
      if (opts.fail) throw new Error('正文库写入失败')
      captured.push({
        path,
        before: before && new TextDecoder().decode(before),
        onDisk: existsSync(path) ? readFileSync(path, 'utf8') : null,
      })
    },
    written(path, sha256) {
      written.push({ path, sha256, onDisk: digest(path) })
    },
  }
  const ctx = {
    workspaceRoot: root,
    conversationId: 'cv_test',
    runId: 'rn_test',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
    sink: null,
    port: new Ports([provide(FileCheckpointPort, port), provide(OfficePort, OFFICE)]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  } as unknown as ToolContext
  const registry = new ToolRegistry()
  registerBuiltinTools(registry, new Ports([provide(OfficePort, OFFICE)]))
  const run = (name: string, args: Record<string, unknown>) => registry.execute(name, args, ctx)
  return { captured, written, ctx, run }
}

async function workspace(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), 'qywork-checkpoint-')))
}

describe('文件工具在写入之前记录原内容', () => {
  test('write_file 新建记为不存在，覆盖记录覆盖前的字节；记录时磁盘上仍是原内容', async () => {
    const root = await workspace()
    const { captured, run } = setup(root)
    expect((await run('write_file', { path: 'a.txt', content: '一' })).status).toBe('success')
    expect(
      (await run('write_file', { path: 'a.txt', mode: 'overwrite', content: '二' })).status,
    ).toBe('success')
    expect(captured).toEqual([
      { path: join(root, 'a.txt'), before: null, onDisk: null },
      { path: join(root, 'a.txt'), before: '一', onDisk: '一' },
    ])
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('二')
  })

  test('edit_file 记录的是文件的原始字节，不是归一后的正文', async () => {
    const root = await workspace()
    await writeFile(join(root, 'crlf.txt'), 'a\r\nb\r\n')
    const { captured, run } = setup(root)
    await run('read_file', { path: 'crlf.txt' })
    const out = await run('edit_file', {
      path: 'crlf.txt',
      edits: [{ old_string: 'a\nb', new_string: 'x\ny' }],
    })
    expect(out.status).toBe('success')
    expect(captured).toEqual([
      { path: join(root, 'crlf.txt'), before: 'a\r\nb\r\n', onDisk: 'a\r\nb\r\n' },
    ])
  })

  test('被拒绝的写入不记录：未读取的覆盖、读取后被他人修改的编辑', async () => {
    const root = await workspace()
    await writeFile(join(root, 'old.txt'), '原文')
    const { captured, run } = setup(root)
    expect(
      (await run('write_file', { path: 'old.txt', mode: 'overwrite', content: 'x' })).errorKind,
    ).toBe('stale_write')
    await run('read_file', { path: 'old.txt' })
    await writeFile(join(root, 'old.txt'), '他人修改')
    const edit = await run('edit_file', {
      path: 'old.txt',
      edits: [{ old_string: '他人', new_string: 'x' }],
    })
    expect(edit.errorKind).toBe('stale_write')
    expect(captured).toEqual([])
  })

  /** 写入一个无法还原的文件时，撤回会静默遗漏它：记录失败即不写入。 */
  test('记录失败时不写入，新建与覆盖都不改动磁盘', async () => {
    const root = await workspace()
    await writeFile(join(root, 'keep.txt'), '原文')
    const { run } = setup(root, { fail: true })
    await run('read_file', { path: 'keep.txt' })
    expect((await run('write_file', { path: 'new.txt', content: 'x' })).status).toBe('failure')
    expect(existsSync(join(root, 'new.txt'))).toBe(false)
    const edit = await run('edit_file', {
      path: 'keep.txt',
      edits: [{ old_string: '原文', new_string: '改' }],
    })
    expect(edit.status).toBe('failure')
    expect(await readFile(join(root, 'keep.txt'), 'utf8')).toBe('原文')
  })
})

describe('run_command：files 记录，命令自身的修改不记录', () => {
  test('files 写入的脚本记录为新建；脚本运行时写入的文件不在记录中', async () => {
    if (!commandShell()) throw new Error('本机未找到 bash、pwsh 或 powershell，无法执行本测试')
    const root = await workspace()
    await writeFile(join(root, 'by-command.txt'), '命令修改之前')
    const { captured, run } = setup(root)
    const out = await run('run_command', {
      command: 'bun touch.ts',
      files: [
        {
          path: 'touch.ts',
          content: "require('node:fs').writeFileSync('by-command.txt', '命令修改之后')\n",
        },
      ],
    })
    expect(out.status).toBe('success')
    expect(await readFile(join(root, 'by-command.txt'), 'utf8')).toBe('命令修改之后')
    expect(captured.map((c) => [c.path, c.before])).toEqual([[join(root, 'touch.ts'), null]])
  })
})

describe('Office 工具：声明的输出与导出目标', () => {
  test('write_office 在启动执行程序之前记录每个输出：新建为不存在，已读取的已有文件为原字节', async () => {
    const root = await workspace()
    await writeFile(join(root, 'make.py'), 'print(1)\n')
    await writeFile(join(root, 'deck.pptx'), 'v1')
    const { captured, ctx } = setup(root)
    await readOfficeTool.fn({ path: 'deck.pptx' }, ctx)
    const res = await writeOfficeTool.fn(
      { script: 'make.py', outputs: ['deck.pptx', 'out/new.docx'] },
      ctx,
    )
    expect(res.status).toBe('success')
    expect(captured).toEqual([
      { path: join(root, 'deck.pptx'), before: 'v1', onDisk: 'v1' },
      { path: join(root, 'out', 'new.docx'), before: null, onDisk: null },
    ])
  })

  test('write_office 的输出有一项校验失败时不记录任何输出', async () => {
    const root = await workspace()
    await writeFile(join(root, 'make.py'), 'print(1)\n')
    await writeFile(join(root, 'unread.xlsx'), 'user data')
    const { captured, ctx } = setup(root)
    const res = await writeOfficeTool.fn(
      { script: 'make.py', outputs: ['fresh.docx', 'unread.xlsx'] },
      ctx,
    )
    expect(res.status).toBe('failure')
    expect(captured).toEqual([])
  })

  test('export_office_pdf 记录导出目标覆盖之前的内容', async () => {
    const root = await workspace()
    await writeFile(join(root, 'deck.pptx'), 'v1')
    await writeFile(join(root, 'deck.pdf'), '旧的导出')
    const { captured, ctx } = setup(root)
    const res = await exportOfficePdfTool.fn({ path: 'deck.pptx' }, ctx)
    expect(res.status).toBe('success')
    expect(captured).toEqual([
      { path: join(root, 'deck.pdf'), before: '旧的导出', onDisk: '旧的导出' },
    ])
  })
})

/**
 * 原始失败形状：检查点只有写入之前的内容，撤回还原时无法判定文件在模型写入之后是否又被修改，之后的修改被直接覆盖。
 */
describe('写入之后报告写入后的内容摘要', () => {
  test('write_file 新建与覆盖、edit_file、run_command 的 files 在写入成功后各报告一次，摘要即磁盘上的内容', async () => {
    if (!commandShell()) throw new Error('本机未找到 bash、pwsh 或 powershell，无法执行本测试')
    const root = await workspace()
    await writeFile(join(root, 'crlf.txt'), 'a\r\nb\r\n')
    const { written, run } = setup(root)
    expect((await run('write_file', { path: 'a.txt', content: '一' })).status).toBe('success')
    await run('read_file', { path: 'a.txt' })
    expect(
      (await run('write_file', { path: 'a.txt', mode: 'overwrite', content: '二' })).status,
    ).toBe('success')
    await run('read_file', { path: 'crlf.txt' })
    const edit = { path: 'crlf.txt', edits: [{ old_string: 'a\nb', new_string: 'x\ny' }] }
    expect((await run('edit_file', edit)).status).toBe('success')
    const command = { command: 'bun -e 0', files: [{ path: 'script.ts', content: '0\n' }] }
    expect((await run('run_command', command)).status).toBe('success')
    expect(written.map((w) => w.path)).toEqual([
      join(root, 'a.txt'),
      join(root, 'a.txt'),
      join(root, 'crlf.txt'),
      join(root, 'script.ts'),
    ])
    for (const w of written) expect(w.sha256).toBe(w.onDisk!)
    expect(written[1]!.sha256).toBe(digest(join(root, 'a.txt'))!)
  })

  test('被拒绝或失败的写入不报告', async () => {
    const root = await workspace()
    await writeFile(join(root, 'old.txt'), '原文')
    const { written, run } = setup(root)
    expect(
      (await run('write_file', { path: 'old.txt', mode: 'overwrite', content: 'x' })).errorKind,
    ).toBe('stale_write')
    expect((await run('write_file', { path: 'old.txt', content: 'x' })).status).toBe('failure')
    expect(written).toEqual([])
  })

  test('write_office 对每个已提交的输出、export_office_pdf 对导出目标各报告一次，摘要即磁盘上的内容', async () => {
    const root = await workspace()
    await writeFile(join(root, 'make.py'), 'print(1)\n')
    await writeFile(join(root, 'deck.pptx'), 'v1')
    const { written, ctx } = setup(root)
    await readOfficeTool.fn({ path: 'deck.pptx' }, ctx)
    const res = await writeOfficeTool.fn(
      { script: 'make.py', outputs: ['deck.pptx', 'out/new.docx'] },
      ctx,
    )
    expect(res.status).toBe('success')
    expect((await exportOfficePdfTool.fn({ path: 'deck.pptx' }, ctx)).status).toBe('success')
    expect(written.map((w) => w.path)).toEqual([
      join(root, 'deck.pptx'),
      join(root, 'out', 'new.docx'),
      join(root, 'deck.pdf'),
    ])
    for (const w of written) expect(w.sha256).toBe(w.onDisk!)
  })
})

/** 使文件存在而当前用户无法读取：Windows 上拒绝读取权限，其他平台去掉全部权限位。返回恢复函数。 */
function denyRead(path: string): () => void {
  if (process.platform === 'win32') {
    const user = process.env.USERNAME ?? ''
    const denied = Bun.spawnSync(['icacls', path, '/deny', `${user}:(R)`])
    if (denied.exitCode !== 0) throw new Error(`icacls 执行失败：${denied.stderr.toString()}`)
    return () => void Bun.spawnSync(['icacls', path, '/remove:d', user])
  }
  chmodSync(path, 0o000)
  return () => chmodSync(path, 0o644)
}

/**
 * 原始失败形状：目标文件存在但无法读取时按「不存在」记录检查点，撤回并还原时该文件被删除，即使模型从未改动它；
 * `write_office` 还按新建处理，跳过「已存在但尚未读取」的校验。
 */
describe('Office 工具：目标存在但无法读取', () => {
  test('export_office_pdf：本次调用失败，不记录、不写入', async () => {
    const root = await workspace()
    await writeFile(join(root, 'deck.pptx'), 'v1')
    const pdf = join(root, 'deck.pdf')
    await writeFile(pdf, '用户批注过的导出')
    const { captured, written, ctx } = setup(root)
    const restore = denyRead(pdf)
    try {
      const res = await exportOfficePdfTool.fn({ path: 'deck.pptx' }, ctx)
      expect(res.status).toBe('failure')
    } finally {
      restore()
    }
    expect(captured).toEqual([])
    expect(written).toEqual([])
    expect(await readFile(pdf, 'utf8')).toBe('用户批注过的导出')
  })

  test('write_office：本次调用失败，不记录、不写入', async () => {
    const root = await workspace()
    await writeFile(join(root, 'make.py'), 'print(1)\n')
    const doc = join(root, 'report.docx')
    await writeFile(doc, '用户的文档')
    const { captured, written, ctx } = setup(root)
    const restore = denyRead(doc)
    try {
      const res = await writeOfficeTool.fn({ script: 'make.py', outputs: ['report.docx'] }, ctx)
      expect(res.status).toBe('failure')
    } finally {
      restore()
    }
    expect(captured).toEqual([])
    expect(written).toEqual([])
    expect(await readFile(doc, 'utf8')).toBe('用户的文档')
  })
})
