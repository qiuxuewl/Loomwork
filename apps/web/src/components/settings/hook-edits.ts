/**
 * 「钩子」页对配置的修改：新增、替换、删除一条钩子。均为 `replaceConfig` 的编辑函数，写入前在服务端的最新配置上重新计算。
 *
 * 钩子没有编号，按在 `hooks` 中的位置定位。位置在打开页面之后可能改变（另一处保存了配置），因此替换与删除先核对
 * 该位置上的条目仍是打开时看到的那一条，不一致时抛出，由 `replaceConfig` 显示原因：按位置直接写入会修改另一条钩子。
 */

import type { HookEntry } from '@qywork/core'
import type { RedactedConfig } from '../../lib/store/index.ts'

/** 钩子已在其他位置修改时的报错。 */
export const HOOK_CHANGED = '钩子已在其他位置修改，请重新打开后再编辑'

function same(a: HookEntry | undefined, b: HookEntry): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b)
}

export function addHook(hook: HookEntry): (cur: RedactedConfig) => RedactedConfig {
  return (cur) => ({ ...cur, hooks: [...(cur.hooks ?? []), hook] })
}

/** 把位置 `index` 上的 `original` 替换为 `next`；`next` 为 null 时删除。删除最后一条时保留空数组：省略字段时服务端保留原值。 */
export function replaceHook(
  index: number,
  original: HookEntry,
  next: HookEntry | null,
): (cur: RedactedConfig) => RedactedConfig {
  return (cur) => {
    const hooks = cur.hooks ?? []
    if (!same(hooks[index], original)) throw new Error(HOOK_CHANGED)
    return {
      ...cur,
      hooks:
        next === null
          ? hooks.filter((_, i) => i !== index)
          : hooks.map((h, i) => (i === index ? next : h)),
    }
  }
}

/** 启用时删除 `enabled` 字段：缺省即启用，只写入 `false`。 */
export function withEnabled(hook: HookEntry, on: boolean): HookEntry {
  const { enabled: _enabled, ...rest } = hook
  return on ? rest : { ...rest, enabled: false }
}
