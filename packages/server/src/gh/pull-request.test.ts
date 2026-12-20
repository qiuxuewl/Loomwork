/**
 * 覆盖 `gh/pull-request.ts`：仓库没有远程或 gh 不可用时的形状、`gh pr view` 输出的解析（检查分档）、当前分支没有 PR 时
 * 能否创建（默认分支上不能）、其他错误原样返回、`gh pr create` 的参数与输出解析，以及 gh 所用环境保留登录信息的位置。
 *
 * gh 一律由注入的执行函数代替，不访问 GitHub；判定分支的部分使用临时 git 仓库。
 */

import { expect, mock, test } from 'bun:test'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as agent from '@qywork/agent'
import type { QyConfig } from '@qywork/runtime'
import { gitEnv, type RunResult } from '../git.ts'
import { createPullRequest, type GhRun, pullRequestState } from './pull-request.ts'

// 环境取自 `process.env`：Windows 上 `currentEnv` 另读注册表，测试设置的变量无法单独验证。
mock.module('@qywork/agent', () => ({ ...agent, currentEnv: () => ({ ...process.env }) }))

const CONFIG: QyConfig = { providers: {} }

const ok = (out = ''): RunResult => ({ code: 0, out, err: '' })
const fail = (err: string): RunResult => ({ code: 1, out: '', err })

/** 按子命令应答的 gh，记录每次调用的参数。 */
function fakeGh(answers: Record<string, RunResult>): GhRun & { calls: string[][] } {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    const answer = answers[args.slice(0, 2).join(' ')]
    if (!answer) throw new Error(`未预期的调用：gh ${args.join(' ')}`)
    return answer
  }
  return Object.assign(run, { calls })
}

async function repoOn(branch: string, originHead: string | null, remote = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qy-gh-'))
  const sh = (...args: string[]) => Bun.spawnSync(['git', ...args], { cwd: dir })
  sh('init', '-q', '-b', branch, '.')
  if (remote) sh('remote', 'add', 'origin', 'https://example.com/team/repo.git')
  if (originHead)
    sh('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${originHead}`)
  return dir
}

/** 原始失败形状：没有远程的仓库中 gh 以「no git remotes found」失败，PR 一栏显示这条错误。 */
test('仓库没有远程时返回不可用，不调用 gh', async () => {
  const gh = fakeGh({})
  expect(await pullRequestState(await repoOn('main', null, false), CONFIG, gh)).toEqual({
    available: false,
  })
  expect(gh.calls).toEqual([])
})

test('gh 未登录或未安装时只返回不可用，不再调用其他子命令', async () => {
  const gh = fakeGh({
    'auth status': { code: 1, out: '', err: 'You are not logged into any GitHub hosts.' },
  })
  expect(await pullRequestState(await repoOn('main', null), CONFIG, gh)).toEqual({
    available: false,
  })
  expect(gh.calls).toEqual([['auth', 'status']])

  const missing = fakeGh({ 'auth status': { code: null, out: '', err: 'Executable not found' } })
  expect(await pullRequestState(await repoOn('main', null), CONFIG, missing)).toEqual({
    available: false,
  })
})

test('当前分支的 PR：状态与各项检查按分档归一', async () => {
  const view = {
    number: 12,
    title: '增加 Git 面板',
    url: 'https://github.example.com/o/r/pull/12',
    state: 'OPEN',
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: 'build',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        detailsUrl: 'https://ci.example.com/1',
      },
      {
        __typename: 'CheckRun',
        name: 'test',
        status: 'IN_PROGRESS',
        conclusion: '',
        detailsUrl: '',
      },
      { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
      { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED' },
      { __typename: 'StatusContext', context: 'ci/legacy', state: 'PENDING', targetUrl: '' },
      {
        __typename: 'StatusContext',
        context: 'ci/deploy',
        state: 'ERROR',
        targetUrl: 'https://ci.example.com/2',
      },
    ],
  }
  const gh = fakeGh({ 'auth status': ok(), 'pr view': ok(JSON.stringify(view)) })
  expect(await pullRequestState(await repoOn('feat', 'main'), CONFIG, gh)).toEqual({
    available: true,
    canCreate: false,
    pr: {
      number: 12,
      title: '增加 Git 面板',
      url: 'https://github.example.com/o/r/pull/12',
      state: 'open',
      checks: [
        { name: 'build', state: 'pass', url: 'https://ci.example.com/1' },
        { name: 'test', state: 'pending', url: null },
        { name: 'lint', state: 'fail', url: null },
        { name: 'docs', state: 'skipped', url: null },
        { name: 'ci/legacy', state: 'pending', url: null },
        { name: 'ci/deploy', state: 'fail', url: 'https://ci.example.com/2' },
      ],
    },
  })
})

test('当前分支没有 PR：功能分支上可以创建，origin 的默认分支上不能', async () => {
  const none = fail('no pull requests found for branch "x"')
  const answers = { 'auth status': ok(), 'pr view': none }
  expect(await pullRequestState(await repoOn('feat', 'main'), CONFIG, fakeGh(answers))).toEqual({
    available: true,
    pr: null,
    canCreate: true,
  })
  expect(await pullRequestState(await repoOn('main', 'main'), CONFIG, fakeGh(answers))).toEqual({
    available: true,
    pr: null,
    canCreate: false,
  })
})

test('其他错误原样返回，不当作没有 PR', async () => {
  const gh = fakeGh({
    'auth status': ok(),
    'pr view': fail(
      'none of the git remotes configured for this repository point to a known GitHub host',
    ),
  })
  expect(await pullRequestState(await repoOn('feat', null), CONFIG, gh)).toEqual({
    available: true,
    error: 'none of the git remotes configured for this repository point to a known GitHub host',
  })
})

test('创建 PR：标题为空时由 gh 按提交填写，给出标题时连同正文传入；返回输出中的地址', async () => {
  const url = 'https://github.example.com/o/r/pull/13'
  const fill = fakeGh({ 'pr create': { code: 0, out: `\n${url}\n`, err: 'Creating pull request' } })
  expect(await createPullRequest('.', { title: '', body: '' }, fill)).toEqual({ ok: true, url })
  expect(fill.calls).toEqual([['pr', 'create', '--fill']])

  const titled = fakeGh({ 'pr create': ok(`${url}\n`) })
  await createPullRequest('.', { title: '标题', body: '' }, titled)
  expect(titled.calls).toEqual([['pr', 'create', '--title', '标题', '--body', '']])
})

test('创建 PR 失败时原样返回 gh 的输出', async () => {
  const gh = fakeGh({
    'pr create': fail('aborted: you must first push the current branch to a remote'),
  })
  expect(await createPullRequest('.', { title: '', body: '' }, gh)).toEqual({
    ok: false,
    message: 'aborted: you must first push the current branch to a remote',
  })
})

/**
 * gh 的环境以 `gitEnv` 为基础。登录信息所在位置的变量必须保留，否则已经 `gh auth login` 的用户也不显示 PR 一栏；
 * `GH_TOKEN` 的明文不进入子进程。
 */
test('gh 所用的环境保留配置目录的位置，剥离 GH_TOKEN', () => {
  const keys = ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'APPDATA', 'GH_TOKEN'] as const
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  process.env.GH_CONFIG_DIR = join(tmpdir(), 'gh-config')
  process.env.XDG_CONFIG_HOME = join(tmpdir(), 'xdg')
  process.env.APPDATA = join(tmpdir(), 'appdata')
  process.env.GH_TOKEN = 'gho_test_token_value'
  try {
    const env = gitEnv(CONFIG)
    expect(env.GH_CONFIG_DIR).toBe(join(tmpdir(), 'gh-config'))
    expect(env.XDG_CONFIG_HOME).toBe(join(tmpdir(), 'xdg'))
    expect(env.APPDATA).toBe(join(tmpdir(), 'appdata'))
    expect(env.GH_TOKEN).toBeUndefined()
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
})

test('gh pr view 退出码为 0 但输出不是有效 JSON 对象时返回错误而不是抛异常', async () => {
  const dir = await repoOn('feat', null)
  const badJson = fakeGh({ 'auth status': ok(), 'pr view': ok('not json') })
  expect(await pullRequestState(dir, CONFIG, badJson)).toEqual({
    available: true,
    error: 'gh 返回的 PR 信息无法解析',
  })
  const arrayJson = fakeGh({ 'auth status': ok(), 'pr view': ok('[]') })
  expect(await pullRequestState(dir, CONFIG, arrayJson)).toEqual({
    available: true,
    error: 'gh 返回的 PR 信息无法解析',
  })
})
