/**
 * `qy exec` 不注册 `ask_user`：覆盖 `index.ts` 的 `runExec` 装配的端口中没有提问端口。
 *
 * 失败形状：非交互执行中模型调用提问工具，没有界面可以作答，本轮停在等待处直到进程被终止。
 * 测试启动真实的 CLI 进程，模型由假接口应答，检查发给模型的工具表与系统提示词。
 */

import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CLI = join(import.meta.dir, 'index.ts')

const sse = (events: { type: string; [k: string]: unknown }[]) =>
  `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`

const bodies: string[] = []
const provider = Bun.serve({
  port: 0,
  async fetch(req) {
    bodies.push(await req.text())
    return new Response(
      sse([
        { type: 'response.created', response: { id: 'resp_text' } },
        { type: 'response.output_text.delta', delta: '完成。' },
        {
          type: 'response.completed',
          response: {
            id: 'resp_text',
            status: 'completed',
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        },
      ]),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  },
})

afterAll(async () => {
  await provider.stop(true)
})

test('qy exec 发给模型的工具表与系统提示词中没有 ask_user', async () => {
  const home = await mkdtemp(join(tmpdir(), 'qywork-exec-ask-'))
  const ws = await mkdtemp(join(tmpdir(), 'qywork-exec-ask-ws-'))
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
  const proc = Bun.spawn([process.execPath, CLI, 'exec', '--cwd', ws, '--json', '选一个方案'], {
    env: { ...process.env, QYWORK_HOME: home },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(await proc.exited).toBe(0)
  expect(bodies).toHaveLength(1)
  const body = JSON.parse(bodies[0]!) as { tools?: { name?: string }[]; instructions?: string }
  const names = (body.tools ?? []).map((t) => t.name)
  // 对照：同一份工具表中有其他内置工具，确认读取的是完整的工具表。
  expect(names).toContain('write_todos')
  expect(names).not.toContain('ask_user')
  expect(bodies[0]).not.toContain('向用户提问')
}, 60_000)
