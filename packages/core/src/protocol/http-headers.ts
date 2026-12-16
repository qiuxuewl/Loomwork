/**
 * 配置中自定义请求头的判定，规则与 fetch 构造请求头相同：不合规的名称或值在每次请求构造请求头时抛出。
 * 配置校验（runtime 的 `diagnoseConfig`）与设置页的请求头解析共用本函数，不要在别处另写规则：
 * 两处分别定义时，设置页可以保存一个每次请求都失败的请求头。
 */

/** 请求头名称：RFC 9110 的 token。 */
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** 值中的字符能否发送：码位不大于 0xFF（fetch 按 ByteString 转换），且不是 NUL、LF、CR。 */
function sendable(char: string): boolean {
  const code = char.codePointAt(0) ?? 0
  return code <= 0xff && code !== 0x00 && code !== 0x0a && code !== 0x0d
}

/** 一条请求头的问题；能构造为请求头时为 null。 */
export function headerProblem(name: string, value: string): string | null {
  if (!TOKEN.test(name)) return `请求头名称「${name}」含有空格或不允许的字符`
  if (![...value].every(sendable)) return `请求头「${name}」的值含有换行、中文等不允许的字符`
  return null
}
