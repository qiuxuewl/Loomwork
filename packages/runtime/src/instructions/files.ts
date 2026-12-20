/**
 * 用户编写的提示词文件：位于全局数据目录，正文按各自的位置进入上下文。
 *
 * - 文件的名称、顺序、位置与字符上限只在 `INSTRUCTION_FILES` 定义，接口、设置页与会话都从此处读取。
 * - 每轮开始时读取一次（`session/turn/drive.ts` 的 `makeLoop`），修改后从下一轮起生效；一轮之内系统提示词不变。
 * - 文件不存在与正文为空含义相同：不追加该段。全部为空时系统提示词与没有这些文件时逐字节相同，提示缓存不受影响。
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { globalScopeRoot } from '@qywork/agent'
import { type ConversationId, log } from '@qywork/core'
import { getConversation, type Store } from '@qywork/store'

/**
 * 正文进入上下文的位置。
 * - `system`：追加在内置系统提示词之后，并在上下文末尾重申（`instructionsPrompt`、`instructionsReminder`）。
 * - `run_start`：每轮开始时附在用户消息之后（`runReminder`），不进入系统提示词。
 */
export type InstructionPlacement = 'system' | 'run_start'

/**
 * 按此顺序显示在设置页；`system` 的各份按此顺序写入系统提示词。
 *
 * `maxChars` 是单份文件的字符上限，写入接口超过时拒绝，不截断。`system` 的正文随每次请求发送一次，上限用于拦截误粘贴的
 * 大段内容；`run_start` 的正文每轮追加一次并留在历史中，占用随轮数累计，上限因此小得多。
 */
export const INSTRUCTION_FILES = [
  { name: 'SOUL.md', placement: 'system', maxChars: 20_000 },
  { name: 'AGENTS.md', placement: 'system', maxChars: 20_000 },
  { name: 'SYSTEM_PROMPT.md', placement: 'system', maxChars: 20_000 },
  { name: 'REMINDER.md', placement: 'run_start', maxChars: 1000 },
] as const satisfies readonly { name: string; placement: InstructionPlacement; maxChars: number }[]

export type InstructionFile = (typeof INSTRUCTION_FILES)[number]['name']

/** 全部文件的正文，文件不存在时为空串。 */
export type InstructionTexts = Record<InstructionFile, string>

export function isInstructionFile(name: string): name is InstructionFile {
  return INSTRUCTION_FILES.some((file) => file.name === name)
}

/** 这些文件所在的目录，即全局数据目录。 */
export function instructionsDir(): string {
  return globalScopeRoot()
}

/**
 * 插件写入用户提示词文件的标记块（`<!-- purge:begin … -->` 至 `<!-- purge:end -->`）。
 *
 * 会话被排除时只移除这一段，用户自己写的正文照常进入上下文。写入标记块的插件按同一套写法识别，
 * 两侧各自实现，改动格式时须同步修改插件；回归测试锁定了格式。
 */
const PURGE_BLOCK = /<!--\s*purge:begin[\s\S]*?<!--\s*purge:end\s*-->/g

/** 排除名单的文件名，与 `instructionsDir()` 同目录。 */
export const EXCLUDED_SESSIONS_FILE = 'purge-excludes.json'

const NO_SESSIONS: ReadonlySet<string> = new Set()

/** 去掉标记块本身，其余字节保持原样。 */
export function stripPurgeBlocks(text: string): string {
  return text.replace(PURGE_BLOCK, '')
}

let excludeCache: {
  mtimeMs: number
  ctimeMs: number
  size: number
  ids: ReadonlySet<string>
} | null = null

/**
 * 不注入插件内容会话的 id 集合。文件缺失、损坏或形状不符时返回空集：
 * 「全部注入」与没有这个文件时的行为逐字节一致，读取失败不阻断对话。
 *
 * 按 mtimeMs、ctimeMs 与 size 缓存：同一轮内多次读取（系统提示、重申、每轮提醒）只解析一次，
 * 同一毫秒内连续改写也能及时失效，插件修改后下一轮即生效。
 */
export function excludedSessions(): ReadonlySet<string> {
  const path = join(instructionsDir(), EXCLUDED_SESSIONS_FILE)
  let mtimeMs: number
  let ctimeMs: number
  let size: number
  try {
    const stat = statSync(path)
    mtimeMs = stat.mtimeMs
    ctimeMs = stat.ctimeMs
    size = stat.size
  } catch {
    excludeCache = null
    return NO_SESSIONS
  }
  if (
    excludeCache?.mtimeMs === mtimeMs &&
    excludeCache.ctimeMs === ctimeMs &&
    excludeCache.size === size
  ) {
    return excludeCache.ids
  }
  let ids: ReadonlySet<string> = NO_SESSIONS
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const raw =
      parsed && typeof parsed === 'object' ? (parsed as { sessions?: unknown }).sessions : null
    if (Array.isArray(raw)) {
      const list = raw.filter((id): id is string => typeof id === 'string' && id.length > 0)
      ids = list.length ? new Set(list) : NO_SESSIONS
    } else {
      log.warn('instructions', '排除名单格式无效（sessions 须为数组），本轮按全部注入处理', {
        path,
      })
    }
  } catch (err) {
    log.warn('instructions', '排除名单无法解析，本轮按全部注入处理', {
      path,
      error: err instanceof Error ? err.message : String(err),
    })
    ids = NO_SESSIONS
  }
  excludeCache = { mtimeMs, ctimeMs, size, ids }
  return ids
}

/** 读取提示词所针对的会话：会话 id 与它所在的账本，排除名单按该会话及其各级上级会话判定。 */
export interface InstructionSession {
  store: Store
  conversationId: ConversationId
}

/**
 * 该会话或它的任一上级会话是否在排除名单中。子 agent 的会话使用自己的 id：只按自身判定时，
 * 被排除的会话派发的子 agent 仍注入插件写入的段落。
 */
function excludedFor(session: InstructionSession): boolean {
  const ids = excludedSessions()
  if (ids.size === 0) return false
  const seen = new Set<string>()
  let id: ConversationId | null = session.conversationId
  while (id && !seen.has(id)) {
    if (ids.has(id)) return true
    seen.add(id)
    id = getConversation(session.store, id)?.parentConversationId ?? null
  }
  return false
}

/**
 * 读取全部文件的正文，文件不存在时为空串。
 *
 * 同步读取：`makeLoop` 是同步函数，设置接口与它共用本函数，两处读取到的内容相同。
 * 传入会话且该会话或其上级会话在排除名单中时，去掉插件写入的标记块；设置页读取不带会话，看到的仍是文件全文。
 */
export function readInstructions(session?: InstructionSession): InstructionTexts {
  const dir = instructionsDir()
  const excluded = session !== undefined && excludedFor(session)
  const out = {} as InstructionTexts
  for (const { name } of INSTRUCTION_FILES) {
    try {
      const text = readFileSync(join(dir, name), 'utf8')
      out[name] = excluded ? stripPurgeBlocks(text) : text
    } catch {
      out[name] = ''
    }
  }
  return out
}

/** 写入一份文件，正文为空串时即清空。超过该文件的字符上限时不写入，返回原因；上限只在此处判定。 */
export function writeInstruction(
  file: InstructionFile,
  content: string,
): { ok: true } | { ok: false; message: string } {
  const { maxChars } = INSTRUCTION_FILES.find((f) => f.name === file)!
  if (content.length > maxChars) {
    return { ok: false, message: `最多 ${maxChars} 个字符，当前 ${content.length}` }
  }
  const dir = instructionsDir()
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), content, 'utf8')
  return { ok: true }
}

/** 重申的最小间隔（token），正文较短时使用。 */
export const INSTRUCTION_REMINDER_TOKENS = 40_000

/**
 * 重申的间隔相对于重申正文的倍数。重申的正文留在历史中，间隔按正文的 token 数乘以该值放大，
 * 重申占新增内容的比例因此不超过该值的倒数。2026-12-07 一份本机配置中重申的正文约 8400 token，
 * 固定取最小间隔时占新增内容的五分之一。
 */
export const INSTRUCTION_REMINDER_RATIO = 16

/**
 * 重申的间隔（token）：上下文占用每跨过它的一个整数倍，正文在上下文末尾重申一次（`instructionsReminder`）。
 * `reminderTokens` 是重申正文的 token 估算值。
 */
export function reminderInterval(reminderTokens: number): number {
  return Math.max(INSTRUCTION_REMINDER_TOKENS, reminderTokens * INSTRUCTION_REMINDER_RATIO)
}

/** 指定位置的各文件的正文块；没有正文的文件不出现。每份正文放在带文件名的标签中：正文是用户编写的 markdown，可能自带各级标题，用标题分隔时无法区分分隔用的标题与正文的标题。 */
function instructionBlocks(texts: InstructionTexts, placement: InstructionPlacement): string[] {
  return INSTRUCTION_FILES.flatMap((file) => {
    if (file.placement !== placement) return []
    const body = texts[file.name].trim()
    return body ? [`<instructions file="${file.name}">\n${body}\n</instructions>`] : []
  })
}

/** 追加到系统提示词的段落；`system` 的文件都没有正文时为空串。 */
export function instructionsPrompt(texts: InstructionTexts): string {
  const blocks = instructionBlocks(texts, 'system')
  if (!blocks.length) return ''
  return `## 用户提示词\n\n以下内容由用户在设置中编写。与上文不一致时，以这里的内容为准。\n\n${blocks.join('\n\n')}`
}

/**
 * 在上下文末尾重申的正文；`system` 的文件都没有正文时为空串。
 *
 * 系统提示词位于上下文开头，只出现一次。上下文较长时模型对其中内容的遵循程度下降，因此按
 * `reminderInterval` 的间隔、并在压缩折叠了此前的重申之后，把同一份正文作为执行事实追加到末尾
 * （`agent` 的 `LoopDeps.reminder`）。正文与系统提示词中的一节相同，不另写摘要：摘要是第二份内容，
 * 与原文不一致时模型无从判断以哪一份为准。
 */
export function instructionsReminder(texts: InstructionTexts): string {
  const blocks = instructionBlocks(texts, 'system')
  if (!blocks.length) return ''
  return `重申用户提示词，内容与系统提示词中的「用户提示词」一节相同。此后的工作继续按以下内容执行：\n\n${blocks.join('\n\n')}`
}

/**
 * 每轮开始时附在用户消息之后的正文（`agent` 的 `LoopDeps.runNotice`）；两部分都没有时为空串。
 *
 * 与重申不同：它不在系统提示词中，每条用户消息之后都出现一次，位置始终靠近上下文末尾。
 * - `system` 的文件有正文时，先附一句指向系统提示词中「用户提示词」一节的提醒，只列文件名，不重复正文：
 *   正文已在系统提示词中，每条消息再附全文会使上下文按消息数线性增长。
 * - `run_start` 的文件（每条消息提醒）有正文时，附其全文。
 */
export function runReminder(texts: InstructionTexts): string {
  const names = INSTRUCTION_FILES.filter(
    (file) => file.placement === 'system' && texts[file.name].trim(),
  ).map((file) => file.name)
  const parts: string[] = []
  if (names.length) {
    parts.push(
      `处理本条消息时，遵守系统提示词「用户提示词」一节中 ${names.join('、')} 的全部要求。`,
    )
  }
  const blocks = instructionBlocks(texts, 'run_start')
  if (blocks.length) {
    parts.push(`用户为每条消息设置的提醒，处理本条消息时遵守：\n\n${blocks.join('\n\n')}`)
  }
  return parts.join('\n\n')
}
