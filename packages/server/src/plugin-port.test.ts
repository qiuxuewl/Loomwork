/**
 * 覆盖范围：`plugin-port.ts`（`install_plugin` 的服务端实现）。
 *
 * auto 下模型自行安装的插件不能取得 `process:exec`：该权限授予 `--allow-child-process`，插件启动的子进程
 * 不经命令判定，也不在内核沙箱中。`full` 下照常安装。全局数据目录为测试预载设置的隔离目录。
 */

import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { globalPluginsDir } from '@qywork/runtime'
import { makePluginPort } from './plugin-port.ts'

async function workspaceWith(
  id: string,
  permissions: string[],
  effect: 'read' | 'execute',
): Promise<string> {
  const ws = await mkdtemp(join(tmpdir(), 'qywork-plugin-port-'))
  const dir = join(ws, 'p')
  await mkdir(dir)
  await writeFile(
    join(dir, 'qywork.plugin.json'),
    JSON.stringify({
      manifestVersion: 1,
      id,
      name: 'p',
      version: '1.0.0',
      description: 'd',
      main: 'index.mjs',
      permissions,
      contributes: {
        tools: [
          {
            name: 't',
            description: 'd',
            parameters: { type: 'object', properties: {} },
            permissionEffect: effect,
          },
        ],
      },
    }),
  )
  await writeFile(join(dir, 'index.mjs'), '')
  return ws
}

describe('install_plugin 的权限上限', () => {
  /** 原始失败形状：auto 下安装声明 process:exec 的插件成功，插件工具随即以不经判定的子进程写入全局数据目录。 */
  test('auto 下拒绝声明 process:exec 的清单，不写入插件目录', async () => {
    const ws = await workspaceWith('exec-auto', ['process:exec'], 'execute')
    const done = await makePluginPort({ workspaceRoot: ws }).install('p', {
      replace: false,
      unrestricted: false,
    })
    expect(done.ok).toBe(false)
    expect(done.error).toContain('process:exec')
    expect(existsSync(join(globalPluginsDir(), 'exec-auto'))).toBe(false)
  })

  test('full 下照常安装声明 process:exec 的插件', async () => {
    const ws = await workspaceWith('exec-full', ['process:exec'], 'execute')
    const done = await makePluginPort({ workspaceRoot: ws }).install('p', {
      replace: false,
      unrestricted: true,
    })
    expect(done.ok).toBe(true)
    expect(existsSync(join(globalPluginsDir(), 'exec-full'))).toBe(true)
  })

  test('auto 下不声明 process:exec 的插件照常安装', async () => {
    const ws = await workspaceWith('read-auto', ['workspace:read'], 'read')
    const done = await makePluginPort({ workspaceRoot: ws }).install('p', {
      replace: false,
      unrestricted: false,
    })
    expect(done.ok).toBe(true)
    expect(existsSync(join(globalPluginsDir(), 'read-auto'))).toBe(true)
  })
})
