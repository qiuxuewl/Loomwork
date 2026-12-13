/**
 * 钩子的配置形状、校验与匹配。全局配置（`config.json` 的 `hooks`）的校验、执行时的匹配与设置页共用本文件。
 *
 * 钩子只写在全局配置中，不读取工作区中的文件：工作区文件中的钩子等于从仓库取得一条命令并在本机执行，
 * 与项目层 MCP 配置需经用户确认是同一个理由，而钩子在每次工具调用时执行，没有可以插入确认的位置。
 */

/** 钩子的时机。名称是配置与标准输入中的取值，不要改名：已落盘的配置按名称读取。 */
export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop'] as const
export type HookEvent = (typeof HOOK_EVENTS)[number]

/** 按工具名匹配的时机：只有这两个时机有工具名。 */
export const TOOL_HOOK_EVENTS: readonly HookEvent[] = ['PreToolUse', 'PostToolUse']

/** 超时的缺省值与上限，单位秒。上限与 `run_command` 单条命令的时长上限相同（600 秒）。 */
export const HOOK_TIMEOUT_DEFAULT = 60
export const HOOK_TIMEOUT_MAX = 600

export interface HookEntry {
  event: HookEvent
  /** 在 shell 中执行的命令，shell 的选择与 `run_command` 相同。 */
  command: string
  /**
   * 按工具名匹配的正则表达式，整名匹配（`run_command|write_file`）。只用于 PreToolUse 与 PostToolUse；
   * 缺省或空串匹配全部工具。
   */
  matcher?: string
  /** 超时，单位秒，缺省 `HOOK_TIMEOUT_DEFAULT`。 */
  timeout?: number
  /** 只有 `false` 表示停用。 */
  enabled?: boolean
}

const ENTRY_KEYS = new Set(['event', 'command', 'matcher', 'timeout', 'enabled'])

/**
 * `hooks` 字段的不合格项。字段缺省时没有不合格项；返回非空时配置写接口以 422 拒绝且不落盘。
 *
 * 不认识的键同样拒绝：拼错的 `timout` 落盘后不生效，且没有任何提示。
 */
export function hookProblems(hooks: unknown): string[] {
  if (hooks === undefined) return []
  if (!Array.isArray(hooks)) return ['hooks 必须是数组']
  const problems: string[] = []
  hooks.forEach((raw, i) => {
    const at = `钩子第 ${i + 1} 项`
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      problems.push(`${at}必须是对象`)
      return
    }
    const h = raw as Record<string, unknown>
    for (const key of Object.keys(h)) {
      if (!ENTRY_KEYS.has(key)) problems.push(`${at}含不支持的字段 ${key}`)
    }
    if (!HOOK_EVENTS.includes(h.event as HookEvent)) {
      problems.push(`${at}的 event 必须是 ${HOOK_EVENTS.join('、')} 之一`)
    }
    if (typeof h.command !== 'string' || !h.command.trim()) {
      problems.push(`${at}的 command 不能为空`)
    }
    if (h.matcher !== undefined) {
      if (typeof h.matcher !== 'string') {
        problems.push(`${at}的 matcher 必须是字符串`)
      } else if (!TOOL_HOOK_EVENTS.includes(h.event as HookEvent) && h.matcher !== '') {
        // 其余时机没有工具名，写了匹配规则也不生效。
        problems.push(`${at}的 matcher 只适用于 ${TOOL_HOOK_EVENTS.join('、')}`)
      } else {
        const why = matcherProblem(h.matcher)
        if (why) problems.push(`${at}的 matcher 不是合法的正则表达式：${why}`)
      }
    }
    if (
      h.timeout !== undefined &&
      (typeof h.timeout !== 'number' ||
        !Number.isInteger(h.timeout) ||
        h.timeout < 1 ||
        h.timeout > HOOK_TIMEOUT_MAX)
    ) {
      problems.push(`${at}的 timeout 必须是 1 至 ${HOOK_TIMEOUT_MAX} 之间的整数（秒）`)
    }
    if (h.enabled !== undefined && typeof h.enabled !== 'boolean') {
      problems.push(`${at}的 enabled 必须是 true 或 false`)
    }
  })
  return problems
}

/** 匹配规则编译失败的原因；合法时为 null。 */
export function matcherProblem(matcher: string): string | null {
  try {
    new RegExp(`^(?:${matcher})$`)
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/**
 * 某一时机下应执行的钩子，按配置顺序。停用的不计；`toolName` 只在工具时机传入，按匹配规则整名匹配。
 *
 * 匹配规则不合法的条目计入，由执行方报告为出错（`matcherProblem`）：配置写入时已校验，只有手工编辑后
 * 未经写接口的配置会出现这种条目，不计入时该钩子从不执行且没有任何提示。
 */
export function hooksFor(
  hooks: readonly HookEntry[] | undefined,
  event: HookEvent,
  toolName?: string,
): HookEntry[] {
  return (hooks ?? []).filter((h) => {
    if (h.event !== event || h.enabled === false) return false
    if (toolName === undefined || !h.matcher) return true
    if (matcherProblem(h.matcher) !== null) return true
    return new RegExp(`^(?:${h.matcher})$`).test(toolName)
  })
}
