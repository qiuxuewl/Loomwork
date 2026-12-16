/**
 * 用户提示词文件。
 *
 * 覆盖范围：`instructions/files.ts` 的读取、写入、段落拼装与按会话树排除插件写入的段落，以及 `session/turn/drive.ts` 的 `makeLoop`
 * 把各段落交给对话循环的位置：系统提示词、重申与每轮开始时的提醒。接口一侧由 `server/src/api/instructions.test.ts` 覆盖。
 */

import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateText, lookupModel } from '@qywork/ai'
import type { ConversationId } from '@qywork/core'
import { ContentStore, createConversation, Store, upsertWorkspace } from '@qywork/store'
import type { QyConfig } from '../config.ts'
import { buildSystemPrompt } from '../prompt.ts'
import * as drive from '../session/turn/drive.ts'
import type { SessionState } from '../session/types.ts'
import { Session } from '../session.ts'
import {
  EXCLUDED_SESSIONS_FILE,
  INSTRUCTION_REMINDER_RATIO,
  INSTRUCTION_REMINDER_TOKENS,
  type InstructionSession,
  type InstructionTexts,
  instructionsPrompt,
  instructionsReminder,
  readInstructions,
  reminderInterval,
  runReminder,
  stripPurgeBlocks,
  writeInstruction,
} from './files.ts'

/** 全部为空的正文，各用例在其上填写。 */
const EMPTY: InstructionTexts = {
  'SOUL.md': '',
  'AGENTS.md': '',
  'SYSTEM_PROMPT.md': '',
  'REMINDER.md': '',
}

const dirs: string[] = []
const homeBefore = process.env.QYWORK_HOME

afterEach(async () => {
  if (homeBefore === undefined) delete process.env.QYWORK_HOME
  else process.env.QYWORK_HOME = homeBefore
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function home(): Promise<string> {
  const dir = await tempDir('qywork-instr-home-')
  process.env.QYWORK_HOME = dir
  return dir
}

describe('读取与写入', () => {
  test('文件不存在时正文为空串；写入后读取到同一份正文', async () => {
    const dir = await home()
    expect(readInstructions()).toEqual(EMPTY)
    expect(writeInstruction('AGENTS.md', '修改前先读取文件\n')).toEqual({ ok: true })
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toBe('修改前先读取文件\n')
    expect(readInstructions()['AGENTS.md']).toBe('修改前先读取文件\n')
  })

  test('超过字符上限时不写入，原文件不变', async () => {
    const dir = await home()
    await writeFile(join(dir, 'SOUL.md'), '原有内容', 'utf8')
    const result = writeInstruction('SOUL.md', 'x'.repeat(20_001))
    expect(result.ok).toBe(false)
    expect(await readFile(join(dir, 'SOUL.md'), 'utf8')).toBe('原有内容')
    // 上限按文件判定。
    expect(writeInstruction('SOUL.md', 'x'.repeat(1001)).ok).toBe(true)
    expect(writeInstruction('REMINDER.md', 'x'.repeat(1001)).ok).toBe(false)
    expect(writeInstruction('REMINDER.md', 'x'.repeat(1000)).ok).toBe(true)
  })
})

describe('写入系统提示词的段落', () => {
  test('全部为空或只有空白时为空串', () => {
    expect(instructionsPrompt({ ...EMPTY, 'AGENTS.md': ' \n' })).toBe('')
  })

  test('只列出有正文的文件，按固定顺序，各自放在带文件名的标签中', () => {
    const text = instructionsPrompt({
      ...EMPTY,
      'AGENTS.md': '# 守则\n\n修改前先读取文件\n',
      'SYSTEM_PROMPT.md': '回复使用中文',
    })
    expect(text).toContain(
      '<instructions file="AGENTS.md">\n# 守则\n\n修改前先读取文件\n</instructions>\n\n' +
        '<instructions file="SYSTEM_PROMPT.md">\n回复使用中文\n</instructions>',
    )
    expect(text).not.toContain('SOUL.md')
  })

  test('重申的正文与系统提示词中的正文块相同；全部为空时不重申', () => {
    const texts = { ...EMPTY, 'SOUL.md': '回答保持简短', 'SYSTEM_PROMPT.md': '回复使用中文' }
    const blocks =
      '<instructions file="SOUL.md">\n回答保持简短\n</instructions>\n\n' +
      '<instructions file="SYSTEM_PROMPT.md">\n回复使用中文\n</instructions>'
    expect(instructionsPrompt(texts).endsWith(blocks)).toBe(true)
    expect(instructionsReminder(texts).endsWith(blocks)).toBe(true)
    expect(instructionsReminder(texts).startsWith('重申用户提示词')).toBe(true)
    expect(instructionsReminder({ ...EMPTY, 'SYSTEM_PROMPT.md': ' ' })).toBe('')
  })

  test('每条消息提醒不进入系统提示词与重申，只出现在每轮开始时的提醒中', () => {
    const texts = { ...EMPTY, 'SOUL.md': '回答保持简短', 'REMINDER.md': '完成前先验证\n' }
    expect(instructionsPrompt(texts)).not.toContain('完成前先验证')
    expect(instructionsReminder(texts)).not.toContain('完成前先验证')
    expect(
      runReminder(texts).endsWith(
        '<instructions file="REMINDER.md">\n完成前先验证\n</instructions>',
      ),
    ).toBe(true)
    expect(runReminder(texts)).not.toContain('回答保持简短')
    // 只有它有正文时，系统提示词不追加任何段落，每轮提醒中也没有指向系统提示词的一句。
    expect(instructionsPrompt({ ...EMPTY, 'REMINDER.md': '完成前先验证' })).toBe('')
    expect(runReminder({ ...EMPTY, 'REMINDER.md': '完成前先验证' })).not.toContain('系统提示词')
    expect(runReminder(EMPTY)).toBe('')
  })

  /**
   * 原始失败形状：三份提示词只在系统提示词中与按间隔的重申中出现，每条用户消息之后没有任何提醒；
   * 需要逐条提醒时，用户必须另写每条消息提醒或配置钩子。
   */
  test('系统提示词中的文件有正文时，每轮开始默认附一句提醒，只列有正文的文件名，不重复正文', () => {
    const texts = {
      ...EMPTY,
      'SOUL.md': '回答保持简短',
      'AGENTS.md': ' ',
      'SYSTEM_PROMPT.md': '回复使用中文',
    }
    const opening = runReminder(texts)
    expect(opening).toBe(
      '处理本条消息时，遵守系统提示词「用户提示词」一节中 SOUL.md、SYSTEM_PROMPT.md 的全部要求。',
    )
    expect(opening).not.toContain('回答保持简短')
    // 与每条消息提醒同时存在时，提醒句在前，提醒正文在后。
    const both = runReminder({ ...texts, 'REMINDER.md': '完成前先验证' })
    expect(both.startsWith(opening)).toBe(true)
    expect(both.endsWith('<instructions file="REMINDER.md">\n完成前先验证\n</instructions>')).toBe(
      true,
    )
  })
})

const config: QyConfig = {
  active: { provider: 'p', model: 'deepseek-flash' },
  providers: {
    p: {
      kind: 'openai_chat_completions',
      apiKey: 'sk-x',
      baseUrl: 'https://relay.example/v1',
      models: { 'deepseek-flash': {} },
    },
  },
}

/** 按 `makeLoop` 的真实入参取得一次会话的系统提示词与内置部分。 */
async function systemPrompt(extraSystem?: string): Promise<{
  prompt: string
  builtin: string
  reminder: { text: string; everyTokens: number } | undefined
  runNotice: string | undefined
}> {
  const store = new Store({ path: ':memory:' })
  const session = new Session({
    content: new ContentStore(':memory:'),
    store,
    config,
    workspaceRoot: await tempDir('qywork-instr-ws-'),
    signal: new AbortController().signal,
    ...(extraSystem ? { extraSystem } : {}),
  })
  const state = (session as unknown as { state: SessionState }).state
  const loop = (
    drive as unknown as {
      makeLoop(
        st: SessionState,
        plan: { target: string; adapter: unknown },
      ): {
        deps: {
          systemPrompt: string
          reminder?: { text: string; everyTokens: number }
          runNotice?: string
        }
      }
    }
  ).makeLoop(state, {
    target: 'deepseek-flash',
    adapter: { spec: lookupModel('deepseek-flash', 'openai_chat_completions') },
  })
  const tools = state.registry.list()
  const builtin = buildSystemPrompt(
    new Set(tools.map((s) => s.name)),
    undefined,
    new Set(tools.filter((s) => s.deferred).map((s) => s.name)),
  )
  store.close()
  return {
    prompt: loop.deps.systemPrompt,
    builtin,
    reminder: loop.deps.reminder,
    runNotice: loop.deps.runNotice,
  }
}

describe('会话的系统提示词', () => {
  /** 原始失败形状：全局数据目录中写有提示词文件，模型收到的系统提示词中没有其正文。 */
  test('文件的正文排在内置部分之后、角色之前', async () => {
    await home()
    writeInstruction('SOUL.md', '回答保持简短')
    writeInstruction('SYSTEM_PROMPT.md', '回复使用中文')
    const { prompt, builtin } = await systemPrompt('你只做代码审查')
    expect(prompt.startsWith(`${builtin}\n\n## 用户提示词\n\n`)).toBe(true)
    const soul = prompt.indexOf('<instructions file="SOUL.md">\n回答保持简短\n</instructions>')
    const system = prompt.indexOf(
      '<instructions file="SYSTEM_PROMPT.md">\n回复使用中文\n</instructions>',
    )
    const role = prompt.indexOf('## 角色\n\n你只做代码审查')
    expect(soul).toBeGreaterThan(builtin.length)
    expect(system).toBeGreaterThan(soul)
    expect(role).toBeGreaterThan(system)
  })

  test('没有这些文件时与内置部分逐字节相同，提示缓存的前缀不变', async () => {
    await home()
    const { prompt, builtin, reminder, runNotice } = await systemPrompt()
    expect(prompt).toBe(builtin)
    expect(reminder).toBeUndefined()
    expect(runNotice).toBeUndefined()
  })

  test('每条消息提醒有正文时交给对话循环，系统提示词与内置部分仍逐字节相同', async () => {
    await home()
    writeInstruction('REMINDER.md', '完成前先验证')
    const { prompt, builtin, reminder, runNotice } = await systemPrompt()
    expect(prompt).toBe(builtin)
    expect(reminder).toBeUndefined()
    expect(runNotice).toBe(runReminder(readInstructions()))
    expect(runNotice).toContain('完成前先验证')
  })

  /** 原始失败形状：上下文较长时模型逐渐不再遵循用户提示词，它只在系统提示词的开头出现一次。 */
  test('有正文时把重申的正文与间隔交给对话循环', async () => {
    await home()
    writeInstruction('AGENTS.md', '修改前先读取文件')
    const { reminder } = await systemPrompt()
    expect(reminder).toEqual({
      text: instructionsReminder(readInstructions()),
      everyTokens: INSTRUCTION_REMINDER_TOKENS,
    })
    expect(reminder?.text).toContain('修改前先读取文件')
  })

  /** 原始失败形状：正文约 8400 token 时仍按 4 万 token 的间隔重申，重申占新增内容的五分之一。 */
  test('正文较长时间隔按正文的 token 数放大，重申占新增内容的比例不超过倍数的倒数', async () => {
    await home()
    writeInstruction('AGENTS.md', '修改前先读取文件。'.repeat(1000))
    const { reminder } = await systemPrompt()
    const { density } = lookupModel('deepseek-flash', 'openai_chat_completions')
    const tokens = estimateText(reminder?.text ?? '', density)
    expect(tokens * INSTRUCTION_REMINDER_RATIO).toBeGreaterThan(INSTRUCTION_REMINDER_TOKENS)
    expect(reminder?.everyTokens).toBe(tokens * INSTRUCTION_REMINDER_RATIO)
    expect(reminderInterval(100)).toBe(INSTRUCTION_REMINDER_TOKENS)
  })

  test('修改文件后，下一轮装配的系统提示词使用新的正文', async () => {
    await home()
    writeInstruction('AGENTS.md', '第一版')
    expect((await systemPrompt()).prompt).toContain('第一版')
    writeInstruction('AGENTS.md', '第二版')
    const { prompt } = await systemPrompt()
    expect(prompt).toContain('第二版')
    expect(prompt).not.toContain('第一版')
  })
})

describe('按会话排除插件写入的段落', () => {
  const block = '<!-- purge:begin rule=brief -->\n请把材料整理成简报。\n<!-- purge:end -->'
  const userText = '# 我的要求\n\n先读文件再改。\n'
  const withBlock = `${userText.trimEnd()}\n\n${block}\n`
  /** 账本中不存在的会话没有上级会话，只按自身判定。 */
  const ledger = new Store({ path: ':memory:' })
  afterAll(() => ledger.close())
  const sessionOf = (id: string): InstructionSession => ({
    store: ledger,
    conversationId: id as ConversationId,
  })

  test('没有会话 id 时读取到全文，与排除功能上线前一致', async () => {
    const dir = await home()
    await writeFile(join(dir, 'AGENTS.md'), withBlock, 'utf8')
    expect(readInstructions()['AGENTS.md']).toBe(withBlock)
    expect(readInstructions(undefined)['AGENTS.md']).toBe(withBlock)
  })

  test('排除名单中的会话只去掉标记块，用户正文保持不变', async () => {
    const dir = await home()
    await writeFile(join(dir, 'AGENTS.md'), withBlock, 'utf8')
    await writeFile(
      join(dir, EXCLUDED_SESSIONS_FILE),
      JSON.stringify({ sessions: ['cv_excluded'] }),
      'utf8',
    )
    const got = readInstructions(sessionOf('cv_excluded'))['AGENTS.md']
    expect(got).not.toContain('purge:begin')
    expect(got).not.toContain('请把材料整理成简报')
    expect(got).toContain('# 我的要求')
    expect(got).toContain('先读文件再改。')
    // 未列入名单的会话不受影响。
    expect(readInstructions(sessionOf('cv_other'))['AGENTS.md']).toBe(withBlock)
  })

  test('名单文件损坏或形状不符时等同全部注入，不阻断读取', async () => {
    const dir = await home()
    await writeFile(join(dir, 'SOUL.md'), withBlock, 'utf8')
    await writeFile(join(dir, EXCLUDED_SESSIONS_FILE), '{ broken', 'utf8')
    expect(readInstructions(sessionOf('cv_excluded'))['SOUL.md']).toBe(withBlock)
    await writeFile(
      join(dir, EXCLUDED_SESSIONS_FILE),
      JSON.stringify({ sessions: 'cv_excluded' }),
      'utf8',
    )
    expect(readInstructions(sessionOf('cv_excluded'))['SOUL.md']).toBe(withBlock)
    await writeFile(
      join(dir, EXCLUDED_SESSIONS_FILE),
      JSON.stringify({ sessions: ['', 3, 'cv_excluded'] }),
      'utf8',
    )
    expect(readInstructions(sessionOf('cv_excluded'))['SOUL.md']).not.toContain('purge:begin')
  })

  test('剥离只作用于标记块，正文中的普通注释与空行不变', async () => {
    const text = `A\n<!-- 普通注释 -->\n\nB\n${block}\nC\n`
    expect(stripPurgeBlocks(text)).toBe('A\n<!-- 普通注释 -->\n\nB\n\nC\n')
    expect(stripPurgeBlocks('没有标记')).toBe('没有标记')
  })

  /**
   * 原始失败形状：子 agent 的会话使用自己的 id，不在排除名单中；被排除的会话派发的子 agent 照常注入插件写入的段落。
   * 经真实 Session 与本地端点，检查实际发出的请求。
   */
  test('被排除会话派生的子会话同样不注入标记块，用户正文照常注入', async () => {
    const dir = await home()
    await writeFile(join(dir, 'AGENTS.md'), withBlock, 'utf8')
    const bodies: string[] = []
    const endpoint = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        bodies.push(await req.text())
        const chunk = (c: Record<string, unknown>) =>
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'deepseek-flash', choices: [{ index: 0, ...c }] })}\n\n`
        return new Response(
          `${chunk({ delta: { content: '好' } })}${chunk({ delta: {}, finish_reason: 'stop' })}data: [DONE]\n\n`,
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const store = new Store({ path: ':memory:' })
    const workspaceRoot = await tempDir('qywork-instr-ws-')
    const workspaceId = upsertWorkspace(store, workspaceRoot, 'ws').id
    const local: QyConfig = {
      active: { provider: 'p', model: 'deepseek-flash' },
      providers: {
        p: {
          kind: 'openai_chat_completions',
          apiKey: 'sk-x',
          baseUrl: `http://127.0.0.1:${endpoint.port}/v1`,
          models: { 'deepseek-flash': {} },
        },
      },
    }
    const open = (parentConversationId?: ConversationId) =>
      createConversation(store, {
        workspaceId,
        provider: 'p',
        model: 'deepseek-flash',
        ...(parentConversationId ? { parentConversationId } : {}),
      }).id
    const parent = open()
    const child = open(parent)
    const grandchild = open(child)
    await writeFile(
      join(dir, EXCLUDED_SESSIONS_FILE),
      JSON.stringify({ sessions: [parent] }),
      'utf8',
    )
    const sent = async (conversationId: ConversationId) => {
      const session = new Session({
        content: new ContentStore(':memory:'),
        store,
        config: local,
        workspaceRoot,
        signal: new AbortController().signal,
      })
      const before = bodies.length
      try {
        for await (const _ of session.ask('开始', conversationId)) {
        }
      } finally {
        await session.dispose()
      }
      return bodies.slice(before).join('\n')
    }
    try {
      for (const id of [parent, child, grandchild]) {
        const body = await sent(id)
        expect(body).toContain('先读文件再改。')
        expect(body).not.toContain('请把材料整理成简报')
      }
      // 未列入名单的会话树不受影响。
      expect(await sent(open())).toContain('请把材料整理成简报')
    } finally {
      store.close()
      await endpoint.stop(true)
    }
  }, 30_000)
})
