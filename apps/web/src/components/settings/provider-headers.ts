/**
 * 接口请求头的文本表示。设置页以「每行一条 `名称: 值`」编辑：请求头是键值对清单，
 * 一行一个的写法与 curl、浏览器开发者工具中复制的形式一致，不需要用户写 JSON。
 *
 * 第三方接口按客户端标识（`user-agent`）白名单放行时，这里就是填写该标识的入口。
 */

import { headerProblem } from '@qywork/core'

/** 把已保存的请求头写成多行文本。名称保持原样，值中的冒号不需要转义（只按第一个冒号分隔）。 */
export function formatHeaders(headers: Record<string, string> | undefined): string {
  return Object.entries(headers ?? {})
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n')
}

/**
 * 解析多行文本。空行忽略；每行按第一个冒号拆分为名称与值，两侧空白去掉。
 *
 * 解析失败时返回错误，不按推测补全：写错一行而静默丢弃时，请求照常发出，
 * 端点按放行名单拒绝，错误信息只有端点的 403，无法追溯到这里的输入。
 * 名称与值按配置校验的同一个 `headerProblem` 判定：fetch 无法构造的请求头在此报错，不落盘。
 */
export function parseHeaders(
  text: string,
): { headers: Record<string, string> } | { error: string } {
  const headers: Record<string, string> = {}
  const lines = text.split(/\r?\n/)
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim()
    if (!line) continue
    const colon = line.indexOf(':')
    if (colon < 0) return { error: `第 ${i + 1} 行缺少「名称: 值」中的冒号` }
    const name = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    if (!name) return { error: `第 ${i + 1} 行的名称为空` }
    if (!value) return { error: `第 ${i + 1} 行「${name}」的值为空` }
    const problem = headerProblem(name, value)
    if (problem) return { error: `第 ${i + 1} 行：${problem}` }
    // 请求头名称不区分大小写：重复的写法合并为一条，否则发送时其中一条会被静默覆盖。
    const existing = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase())
    if (existing !== undefined) delete headers[existing]
    headers[name] = value
  }
  return { headers }
}
