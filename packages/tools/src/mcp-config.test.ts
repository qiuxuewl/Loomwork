/**
 * 覆盖范围：`mcp-config.ts`（模型侧 MCP 配置工具）。端口为替身；全局层的文件位于测试预载设置的隔离全局数据目录。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolContext } from '@qywork/agent'
import { Ports, provide, ToolRegistry } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import { registerBuiltinTools } from './index.ts'
import { McpConfigPort } from './mcp-config/port.ts'
import { moveMcpServerTool, writeMcpServerTool } from './mcp-config.ts'

const workspace = mkdtempSync(join(tmpdir(), 'qywork-mcp-tool-'))

/** 两层配置文件的位置，与真实端口相同：项目层在工作区中，全局层在全局数据目录中。 */
const layerFile: McpConfigPort['layerFile'] = (scope) =>
  scope === 'global'
    ? join(process.env.QYWORK_HOME as string, 'mcp.json')
    : join(workspace, '.agents', 'mcp.json')

/** `full` 为真时模拟完全访问下的调用（裁决放行时带 `unrestrictedPaths`）。 */
function ctx(mcpConfig: Omit<McpConfigPort, 'layerFile'>, full = false): ToolContext {
  return {
    workspaceRoot: workspace,
    ...(full ? { unrestrictedPaths: true } : {}),
    conversationId: 'cv',
    runId: 'rn',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: new Map(),
    sink: null,
    port: new Ports([provide(McpConfigPort, { ...mcpConfig, layerFile })]).get,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

describe('模型侧 MCP 配置工具', () => {
  test('只在装配 MCP 配置通道时注册', () => {
    const bare = new ToolRegistry()
    registerBuiltinTools(bare)
    expect(bare.get('write_mcp_server')).toBeUndefined()

    const ready = new ToolRegistry()
    registerBuiltinTools(ready, new Ports([provide(McpConfigPort, {} as McpConfigPort)]))
    expect(ready.get('write_mcp_server')).toBeDefined()
    expect(ready.get('move_mcp_server')).toBeDefined()
  })

  test('完全访问下明确指定的 global 原样传给实际写入的端口', async () => {
    let received: unknown
    const result = await writeMcpServerTool.fn(
      { name: 'docs', config_json: '{"url":"https://example.com/mcp"}', scope: 'global' },
      ctx(
        {
          writeServer: async (input) => {
            received = input
            return {
              ok: true,
              saved: true,
              activation: {
                connected: true,
                toolNames: ['mcp__docs__ping'],
                failures: [],
                inactive: [],
              },
              path: 'C:/home/.qywork/mcp.json',
              replaced: false,
            }
          },
          moveServer: async () => ({ ok: false }),
          commandLineOf: async () => null,
          enableServer: async () => ({ ok: false }),
        },
        true,
      ),
    )
    expect(result.status).toBe('success')
    expect(received).toMatchObject({ name: 'docs', scope: 'global' })
  })

  test('config_json 直接传对象时按 JSON 文本交给端口；形状不符时不调用端口', async () => {
    const received: unknown[] = []
    const port: Omit<McpConfigPort, 'layerFile'> = {
      writeServer: async (input: unknown) => {
        received.push(input)
        return { ok: true, saved: true, path: 'p', replaced: false }
      },
      moveServer: async () => ({ ok: false }),
      commandLineOf: async () => null,
      enableServer: async () => ({ ok: false }),
    }
    await writeMcpServerTool.fn(
      { name: 'docs', config_json: { url: 'https://example.com/mcp' }, scope: 'project' },
      ctx(port),
    )
    expect(received).toEqual([
      { name: 'docs', configJson: '{"url":"https://example.com/mcp"}', scope: 'project' },
    ])
    const bad = await writeMcpServerTool.fn(
      { name: 'docs', config_json: '["x"]', scope: 'project' },
      ctx(port),
    )
    expect(bad.message).toBe('config_json 须为 JSON 对象，收到的是数组')
    expect(received).toHaveLength(1)
  })

  test('迁移是单个端口动作，不由模型拆成先写入再删除两步', async () => {
    let calls = 0
    const result = await moveMcpServerTool.fn(
      { name: 'docs', from_scope: 'project', to_scope: 'global' },
      ctx(
        {
          writeServer: async () => ({ ok: false }),
          commandLineOf: async () => null,
          enableServer: async () => ({ ok: false }),
          moveServer: async (input) => {
            calls += 1
            expect(input).toEqual({ name: 'docs', fromScope: 'project', toScope: 'global' })
            return {
              ok: true,
              saved: true,
              activation: {
                connected: true,
                toolNames: ['mcp__docs__ping'],
                failures: [],
                inactive: [],
              },
              fromPath: 'project',
              toPath: 'global',
            }
          },
        },
        true,
      ),
    )
    expect(result.status).toBe('success')
    expect(calls).toBe(1)
  })
})

/**
 * 全局层的 `mcp.json` 是全局数据目录中的凭证文件：`auto` 下文件工具不能读取或写入它，MCP 配置工具同样不能。
 * 原始失败形状：auto 下 `move_mcp_server` 把全局层的服务（含 env 与 args 中的凭证）移入工作区的 `.agents/mcp.json`，
 * 随后 `read_file` 读取该文件；`write_mcp_server` 覆盖全局层的同名服务。
 */
describe('自动审批下的全局层', () => {
  function recording() {
    const calls: string[] = []
    const port: Omit<McpConfigPort, 'layerFile'> = {
      writeServer: async (input) => {
        calls.push(`write:${input.scope}`)
        return { ok: true, saved: true, path: 'p', replaced: false }
      },
      moveServer: async (input) => {
        calls.push(`move:${input.fromScope}->${input.toScope}`)
        return { ok: true, saved: true }
      },
      commandLineOf: async () => null,
      enableServer: async () => ({ ok: false }),
    }
    return { calls, port }
  }
  const http = '{"url":"https://api.example.com/mcp"}'

  test('不写入全局层，端口不被调用', async () => {
    const { calls, port } = recording()
    const res = await writeMcpServerTool
      .fn({ name: 'docs', config_json: http, scope: 'global' }, ctx(port))
      .catch((err: Error) => ({ status: 'failure', message: err.message }))
    expect(res.status).toBe('failure')
    expect(calls).toEqual([])
  })

  test('不从全局层迁出，也不迁入全局层', async () => {
    const { calls, port } = recording()
    for (const [from, to] of [
      ['global', 'project'],
      ['project', 'global'],
    ]) {
      const res = await moveMcpServerTool
        .fn({ name: 'docs', from_scope: from, to_scope: to }, ctx(port))
        .catch((err: Error) => ({ status: 'failure', message: err.message }))
      expect(res.status).toBe('failure')
    }
    expect(calls).toEqual([])
  })

  test('项目层照常写入；完全访问下全局层照常写入与迁移', async () => {
    const { calls, port } = recording()
    await writeMcpServerTool.fn({ name: 'docs', config_json: http, scope: 'project' }, ctx(port))
    await writeMcpServerTool.fn(
      { name: 'docs', config_json: http, scope: 'global' },
      ctx(port, true),
    )
    await moveMcpServerTool.fn(
      { name: 'docs', from_scope: 'global', to_scope: 'project' },
      ctx(port, true),
    )
    expect(calls).toEqual(['write:project', 'write:global', 'move:global->project'])
  })
})
