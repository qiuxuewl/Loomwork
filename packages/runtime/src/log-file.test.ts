/** 覆盖 `log-file.ts`：追加、轮转与改名失败时的继续写入、不镜像时不写入 stderr。 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LogRecord } from '@qywork/core'
import { fileLogSink } from './log-file.ts'

const record = (message: string): LogRecord => ({
  at: Date.UTC(2026, 8, 12),
  level: 'info',
  scope: 't',
  message,
})

describe('fileLogSink', () => {
  test('每条日志追加为一行，目录不存在时创建', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-log-'))
    const sink = fileLogSink(join(root, 'logs'), { mirror: false })
    sink(record('one'))
    sink(record('two'))
    sink.close()
    expect(readFileSync(sink.path, 'utf8').split('\n')).toEqual([
      '2026-09-12T00:00:00.000Z INFO  [t] one',
      '2026-09-12T00:00:00.000Z INFO  [t] two',
      '',
    ])
  })

  test('超过上限时重命名为 .1 并重新打开，只保留一份旧日志', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-log-'))
    const sink = fileLogSink(root, { mirror: false, maxBytes: 60 })
    sink(record('first'))
    sink(record('second'))
    sink(record('third'))
    sink.close()
    const current = readFileSync(sink.path, 'utf8')
    const previous = readFileSync(`${sink.path}.1`, 'utf8')
    expect(current).toContain('third')
    expect(current).not.toContain('second')
    expect(previous).toContain('second')
    expect(previous).not.toContain('first')
    expect(existsSync(`${sink.path}.2`)).toBe(false)
  })

  /** 原始失败形状：改名失败后句柄已关闭、大小未归零，此后每次写入都以 EBADF 失败，日志文件不再增长。 */
  test('改名失败时继续写入当前文件；障碍移除后下一条完成轮转', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-log-'))
    const sink = fileLogSink(root, { mirror: false, maxBytes: 60 })
    // `.1` 处的非空目录使改名失败。
    mkdirSync(`${sink.path}.1`)
    writeFileSync(join(`${sink.path}.1`, 'x'), 'x')
    sink(record('first'))
    sink(record('second'))
    sink(record('third'))
    expect(readFileSync(sink.path, 'utf8')).toContain('third')
    rmSync(`${sink.path}.1`, { recursive: true })
    sink(record('fourth'))
    sink.close()
    const previous = readFileSync(`${sink.path}.1`, 'utf8')
    expect(['first', 'second', 'third'].every((m) => previous.includes(m))).toBe(true)
    expect(readFileSync(sink.path, 'utf8')).toContain('fourth')
    expect(readFileSync(sink.path, 'utf8')).not.toContain('third')
  })

  test('重新打开时从已有文件的大小继续计算', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qy-log-'))
    const first = fileLogSink(root, { mirror: false, maxBytes: 60 })
    first(record('first'))
    first.close()
    const second = fileLogSink(root, { mirror: false, maxBytes: 60 })
    second(record('second'))
    second.close()
    expect(readFileSync(second.path, 'utf8')).toContain('second')
    expect(readFileSync(`${second.path}.1`, 'utf8')).toContain('first')
  })
})
