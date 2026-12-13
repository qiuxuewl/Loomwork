import { expect, test } from 'bun:test'
import { HOOK_TIMEOUT_MAX, type HookEntry, hookProblems, hooksFor } from './hooks.ts'

test('合法的钩子没有不合格项；字段缺省时同样没有', () => {
  expect(hookProblems(undefined)).toEqual([])
  expect(
    hookProblems([
      { event: 'PreToolUse', command: 'check.sh', matcher: 'run_command|write_file', timeout: 30 },
      { event: 'PostToolUse', command: 'fmt.sh', enabled: false },
      { event: 'UserPromptSubmit', command: 'scan.sh' },
      { event: 'Stop', command: 'test.sh', timeout: HOOK_TIMEOUT_MAX },
    ]),
  ).toEqual([])
})

test('不合法的取值逐项报告：时机、命令、匹配规则、超时、启用与不认识的字段', () => {
  expect(hookProblems({})).toEqual(['hooks 必须是数组'])
  expect(
    hookProblems([
      { event: 'BeforeTool', command: 'x' },
      { event: 'Stop', command: '  ' },
      { event: 'PreToolUse', command: 'x', matcher: '(' },
      { event: 'Stop', command: 'x', matcher: 'run_command' },
      { event: 'Stop', command: 'x', timeout: 0 },
      { event: 'Stop', command: 'x', timeout: HOOK_TIMEOUT_MAX + 1 },
      { event: 'Stop', command: 'x', timeout: 1.5 },
      { event: 'Stop', command: 'x', enabled: 'no' },
      { event: 'Stop', command: 'x', timout: 10 },
      'Stop',
    ]),
  ).toEqual([
    '钩子第 1 项的 event 必须是 PreToolUse、PostToolUse、UserPromptSubmit、Stop 之一',
    '钩子第 2 项的 command 不能为空',
    expect.stringContaining('钩子第 3 项的 matcher 不是合法的正则表达式'),
    '钩子第 4 项的 matcher 只适用于 PreToolUse、PostToolUse',
    `钩子第 5 项的 timeout 必须是 1 至 ${HOOK_TIMEOUT_MAX} 之间的整数（秒）`,
    `钩子第 6 项的 timeout 必须是 1 至 ${HOOK_TIMEOUT_MAX} 之间的整数（秒）`,
    `钩子第 7 项的 timeout 必须是 1 至 ${HOOK_TIMEOUT_MAX} 之间的整数（秒）`,
    '钩子第 8 项的 enabled 必须是 true 或 false',
    '钩子第 9 项含不支持的字段 timout',
    '钩子第 10 项必须是对象',
  ])
})

test('匹配：按时机筛选，匹配规则整名匹配，缺省匹配全部工具，停用的不计，保持配置顺序', () => {
  const hooks: HookEntry[] = [
    { event: 'PreToolUse', command: 'a', matcher: 'write_file|run_command' },
    { event: 'PreToolUse', command: 'b' },
    { event: 'PreToolUse', command: 'c', enabled: false },
    { event: 'PostToolUse', command: 'd' },
    { event: 'PreToolUse', command: 'e', matcher: 'mcp__.*' },
  ]
  const commands = (event: HookEntry['event'], tool?: string) =>
    hooksFor(hooks, event, tool).map((h) => h.command)
  expect(commands('PreToolUse', 'write_file')).toEqual(['a', 'b'])
  expect(commands('PreToolUse', 'write')).toEqual(['b'])
  expect(commands('PreToolUse', 'mcp__github__search')).toEqual(['b', 'e'])
  expect(commands('PostToolUse', 'write_file')).toEqual(['d'])
  expect(commands('Stop')).toEqual([])
  expect(hooksFor(undefined, 'Stop')).toEqual([])
})

test('不合法的匹配规则仍计入，由执行方报告出错', () => {
  const broken: HookEntry = { event: 'PreToolUse', command: 'x', matcher: '(' }
  expect(hooksFor([broken], 'PreToolUse', 'read_file')).toEqual([broken])
})
