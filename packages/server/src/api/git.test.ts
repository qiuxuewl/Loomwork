/**
 * 覆盖 `api/git.ts` 的 Git 面板路由：状态的返回形状、提交的入参校验与提交后清单清空、
 * 经远程访问时差异与提交拒绝凭证文件而普通文件的提交与推送照常执行、未安装 gh 时 PR 一栏的形状。
 *
 * 状态解析、差异、提交与推送的 git 行为见 `git.test.ts`；gh 的输出解析见 `gh/pull-request.test.ts`。
 */

import { expect, mock, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as agent from '@qywork/agent'
import { handleGitApi } from './git.ts'
import type { ApiCaller, ApiRequestDeps } from './types.ts'

// 子进程的 PATH 取自 `process.env`：Windows 上 `currentEnv` 另读注册表中的 Path，指向空目录时仍能找到 gh。
mock.module('@qywork/agent', () => ({ ...agent, currentEnv: () => ({ ...process.env }) }))

function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], { cwd })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}：${r.stderr.toString()}`)
  return r.stdout.toString()
}

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qy-git-api-'))
  sh(dir, 'init', '-q', '-b', 'main', '.')
  sh(dir, 'config', 'user.email', 't@t')
  sh(dir, 'config', 'user.name', 't')
  await Bun.write(join(dir, 'a.txt'), 'a')
  sh(dir, 'add', '.')
  sh(dir, 'commit', '-qm', 'init')
  return dir
}

async function call(
  root: string,
  path: string,
  init: RequestInit = {},
  caller: ApiCaller = 'local',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = new URL(`http://x${path}`)
  const deps = {
    caller,
    config: { providers: {} },
    workspaceRoot: root,
    workspaceId: 'w',
    bus: { publish: () => {} },
  }
  const res = await handleGitApi(
    url,
    new Request(url.href, init),
    deps as unknown as ApiRequestDeps,
  )
  if (!res) throw new Error(`未处理：${path}`)
  return { status: res.status, body: (await res.json()) as Record<string, unknown> }
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) })

test('状态只含界面使用的字段；不是仓库时为 null', async () => {
  const dir = await repo()
  await Bun.write(join(dir, 'a.txt'), 'b')
  await Bun.write(join(dir, 'n.txt'), 'n')
  expect((await call(dir, '/api/git/status')).body).toEqual({
    status: {
      branch: 'main',
      push: null,
      files: [
        { path: 'a.txt', kind: 'modified' },
        { path: 'n.txt', kind: 'untracked' },
      ],
    },
  })
  const plain = await mkdtemp(join(tmpdir(), 'qy-git-api-plain-'))
  expect((await call(plain, '/api/git/status')).body).toEqual({ status: null })
})

test('提交：说明为空返回 422；路径已没有改动返回 409；提交后清单清空', async () => {
  const dir = await repo()
  await Bun.write(join(dir, 'a.txt'), 'b')
  expect(
    (await call(dir, '/api/git/commit', post({ message: '  ', paths: ['a.txt'] }))).status,
  ).toBe(422)
  const stale = await call(dir, '/api/git/commit', post({ message: 'x', paths: ['gone.txt'] }))
  expect(stale.status).toBe(409)
  expect(stale.body.message).toContain('gone.txt')

  expect(
    (await call(dir, '/api/git/commit', post({ message: '修改 a', paths: ['a.txt'] }))).body,
  ).toEqual({ ok: true })
  expect(((await call(dir, '/api/git/status')).body.status as { files: unknown[] }).files).toEqual(
    [],
  )
  expect(sh(dir, 'log', '-1', '--format=%s').trim()).toBe('修改 a')
})

test('经远程访问：凭证文件的差异与提交被拒绝，本机界面照常查看', async () => {
  const dir = await repo()
  await Bun.write(join(dir, '.npmrc'), '//registry.example.com/:_authToken=secret-value')
  await Bun.write(join(dir, 'a.txt'), 'b')

  const remoteDiff = await call(dir, '/api/git/diff?path=.npmrc', {}, 'remote')
  expect(remoteDiff.status).toBe(403)
  expect(JSON.stringify(remoteDiff.body)).not.toContain('secret-value')
  const localDiff = await call(dir, '/api/git/diff?path=.npmrc')
  expect(localDiff.status).toBe(200)
  expect(localDiff.body.diff).toContain('secret-value')

  const remoteCommit = await call(
    dir,
    '/api/git/commit',
    post({ message: '带凭证', paths: ['a.txt', '.npmrc'] }),
    'remote',
  )
  expect(remoteCommit.status).toBe(403)
  expect(sh(dir, 'log', '--format=%s').trim()).toBe('init')
})

test('经远程访问：普通文件的提交与推送照常执行', async () => {
  const bare = await mkdtemp(join(tmpdir(), 'qy-git-api-bare-'))
  sh(bare, 'init', '-q', '--bare', '-b', 'main', '.')
  const dir = await repo()
  sh(dir, 'remote', 'add', 'origin', bare)
  await Bun.write(join(dir, 'a.txt'), 'b')

  const status = (await call(dir, '/api/git/status', {}, 'remote')).body.status as {
    push: unknown
  }
  expect(status.push).toEqual({ ahead: null })
  expect(
    (await call(dir, '/api/git/commit', post({ message: '远程提交', paths: ['a.txt'] }), 'remote'))
      .body,
  ).toEqual({ ok: true })
  expect((await call(dir, '/api/git/push', post({}), 'remote')).body).toEqual({ ok: true })
  expect(sh(bare, 'log', '-1', '--format=%s', 'main').trim()).toBe('远程提交')
  const after = (await call(dir, '/api/git/status')).body.status as { push: unknown }
  expect(after.push).toEqual({ ahead: 0 })
})

test('未安装 gh 时 PR 一栏为不可用', async () => {
  const dir = await repo()
  const empty = await mkdtemp(join(tmpdir(), 'qy-git-api-nopath-'))
  const prev = process.env.PATH
  process.env.PATH = empty
  try {
    expect((await call(dir, '/api/git/pr')).body).toEqual({ available: false })
  } finally {
    process.env.PATH = prev
  }
})
