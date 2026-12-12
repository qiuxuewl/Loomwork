/**
 * `qy exec "/goal <条件>"`。覆盖范围：`goal/exec.ts`（解析、目标循环、写目标）与 `index.ts` 的 `runExec` 中目标的接入
 * （每轮之后评估、JSONL 输出评估与目标变更、按目标的终态给出退出码）。
 * 判定规则本身由 `server/src/goal-loop.test.ts` 覆盖，两处调用同一份规则（`runtime/goal/rules.ts`）。
 *
 * 测试启动真实的 CLI 进程，模型由假接口按脚本应答：执行目标的请求取 `script`，评估请求取 `verdicts`。
 */

import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execGoalOf } from './exec.ts'

const CLI = join(import.meta.dir, '..', 'index.ts')

function sse(events: { type: string; [k: string]: unknown }[]): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`
}

const usage = () => ({
  input_tokens: 10,
  output_tokens: 5,
  input_tokens_details: { cached_tokens: 0 },
})

function textTurn(text: string): string {
  return sse([
    { type: 'response.created', response: { id: 'resp_text' } },
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: { id: 'resp_text', status: 'completed', usage: usage() },
    },
  ])
}

function callTurn(name: string): string {
  return sse([
    { type: 'response.created', response: { id: 'resp_tool' } },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_0', call_id: `call_${name}`, name },
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: 'fc_0',
      delta: '{}',
    },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call' } },
    {
      type: 'response.completed',
      response: { id: 'resp_tool', status: 'completed', usage: usage() },
    },
  ])
}

const verdict = (v: string, reason: string) => textTurn(JSON.stringify({ verdict: v, reason }))

let script: string[] = []
let verdicts: string[] = []
let bodies: string[] = []
let evalBodies: string[] = []
const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = await req.text()
    const evaluating = body.includes('你是目标评估器')
    ;(evaluating ? evalBodies : bodies).push(body)
    const next = evaluating ? verdicts.shift() : script.shift()
    // 脚本用完时返回 401（鉴权失败，不重发）：目标转为 blocked，循环立即结束。
    if (!next) return new Response('脚本已用完', { status: 401 })
    return new Response(next, { headers: { 'content-type': 'text/event-stream' } })
  },
})

afterAll(async () => {
  await provider.stop(true)
})

async function exec(prompt: string) {
  const home = await mkdtemp(join(tmpdir(), 'qywork-exec-goal-'))
  const ws = await mkdtemp(join(tmpdir(), 'qywork-exec-goal-ws-'))
  const config = {
    active: { provider: 'fake', model: 'deepseek-v4-flash' },
    providers: {
      fake: {
        kind: 'openai_responses',
        apiKey: 'sk-fake',
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: { 'deepseek-v4-flash': {} },
      },
    },
    mode: 'auto',
  }
  await writeFile(join(home, 'config.json'), JSON.stringify(config), 'utf8')
  const proc = Bun.spawn([process.execPath, CLI, 'exec', '--cwd', ws, '--json', prompt], {
    env: { ...process.env, QYWORK_HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  const events = out
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; [k: string]: unknown })
  return { events, err, code }
}

test('任务描述的解析：/goal 带条件为目标，不带条件与清除写法报错，其余为普通任务', () => {
  expect(execGoalOf('/goal 让 bun test 全部通过')).toEqual({ objective: '让 bun test 全部通过' })
  expect(execGoalOf('/goal')).toMatchObject({ error: expect.stringContaining('缺少完成条件') })
  expect(execGoalOf('/goal clear')).toMatchObject({ error: expect.any(String) })
  expect(execGoalOf('把 README 补上')).toBeNull()
  expect(execGoalOf('/goalkeeper 是什么')).toBeNull()
})

test('qy exec "/goal …"：逐轮执行并评估，评估为已满足时目标完成，退出码为 0', async () => {
  script = [textTurn('先看一下。'), callTurn('read_goal'), textTurn('测试全部通过。')]
  verdicts = [verdict('not_met', '还没有展示测试结果'), verdict('met', '测试输出显示全部通过')]
  bodies = []
  evalBodies = []

  const r = await exec('/goal 让测试全部通过')
  expect(r.code).toBe(0)
  // 两轮：第一轮一个请求，第二轮为工具调用与收尾；两次评估。
  expect(bodies).toHaveLength(3)
  expect(evalBodies).toHaveLength(2)
  expect(bodies[0]).toContain('[自动继续]')
  expect(bodies[0]).toContain('让测试全部通过')
  const checks = r.events.filter((e) => e.type === 'goal.check')
  expect(checks.map((e) => (e.check as { verdict: string }).verdict)).toEqual(['not_met', 'met'])
  const goals = r.events
    .filter((e) => e.type === 'goal')
    .map((e) => (e.goal as { status: string }).status)
  expect(goals).toEqual(['active', 'completed'])
}, 30_000)

test('qy exec "/goal …"：需要用户处理的错误使目标受阻，退出码为 1', async () => {
  script = []
  verdicts = []
  bodies = []
  evalBodies = []

  const r = await exec('/goal 做一件事')
  expect(r.code).toBe(1)
  expect(evalBodies).toHaveLength(0)
  const last = r.events.filter((e) => e.type === 'goal').at(-1)?.goal as {
    status: string
    blockedCode: string
  }
  expect(last).toMatchObject({ status: 'blocked', blockedCode: 'auth_failed' })
}, 30_000)

test('qy exec "/goal" 缺少条件时不执行，退出码为 2', async () => {
  bodies = []
  const r = await exec('/goal')
  expect(r.code).toBe(2)
  expect(r.err).toContain('缺少完成条件')
  expect(bodies).toEqual([])
}, 30_000)
