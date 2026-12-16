/**
 * 覆盖 `http-headers.ts` 的 `headerProblem`：与 fetch 构造请求头的结论一致。
 * 原始失败形状：设置页与配置校验放行名称带空格或值含中文的请求头，此后该接口的每次请求在构造请求头时抛出。
 */
import { expect, test } from 'bun:test'
import { headerProblem } from './http-headers.ts'

const SAMPLES: [string, string][] = [
  ['user-agent', 'codex_cli_rs/0.20.0'],
  ['x-trace', 'café'],
  ['x-trace', 'a\tb'],
  ["x~a!#$%&'*+.^_`|", 'v'],
  ['User Agent', 'v'],
  ['user-agent:', 'v'],
  ['x(a)', 'v'],
  ['xé', 'v'],
  ['', 'v'],
  ['user-agent', '我的客户端'],
  ['x-trace', 'a\nb'],
  ['x-trace', 'a\rb'],
  ['x-trace', 'a\u0000b'],
  ['x-trace', '\u{1F600}'],
]

test('判定与 fetch 构造请求头的结论一致', () => {
  for (const [name, value] of SAMPLES) {
    let accepted = true
    try {
      new Headers({ [name]: value })
    } catch {
      accepted = false
    }
    expect({ name, value, rejected: headerProblem(name, value) !== null }).toEqual({
      name,
      value,
      rejected: !accepted,
    })
  }
})

test('名称与值的问题分别指明', () => {
  expect(headerProblem('User Agent', 'v')).toBe('请求头名称「User Agent」含有空格或不允许的字符')
  expect(headerProblem('user-agent', '我的客户端')).toBe(
    '请求头「user-agent」的值含有换行、中文等不允许的字符',
  )
  expect(headerProblem('user-agent', 'codex_cli_rs/0.20.0')).toBeNull()
})
