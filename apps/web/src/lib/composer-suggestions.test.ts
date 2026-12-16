import { describe, expect, test } from 'bun:test'
import { matchesMention, mentionQuery, replaceMention } from './composer-suggestions.ts'

describe('输入区引用', () => {
  test('# 检索技能，@ 检索调用目标', () => {
    expect(mentionQuery('#')).toEqual({ kind: 'skill', sigil: '#', query: '', start: 0 })
    expect(mentionQuery('请按 #release')).toEqual({
      kind: 'skill',
      sigil: '#',
      query: 'release',
      start: 3,
    })
    expect(mentionQuery('让@reviewer')).toEqual({
      kind: 'target',
      sigil: '@',
      query: 'reviewer',
      start: 1,
    })
  })

  test('邮箱地址、语言名与已结束的引用不弹出面板', () => {
    expect(mentionQuery('name@example.com')).toBeNull()
    expect(mentionQuery('这段代码用 C#')).toBeNull()
    expect(mentionQuery('把它改写成 F#')).toBeNull()
    expect(mentionQuery('使用 #release 发版')).toBeNull()
    expect(mentionQuery('普通正文')).toBeNull()
  })

  /** 原始失败形状：链接末尾的 `/@user`、`/#install` 弹出候选，按 Esc 关闭候选时这一段被删去。 */
  test('链接中的 @ 与 # 不弹出面板；空白与中文之后仍可触发', () => {
    expect(mentionQuery('看 https://www.youtube.com/@channel')).toBeNull()
    expect(mentionQuery('https://example.com/docs/#install')).toBeNull()
    expect(mentionQuery('https://example.com/?q=#x')).toBeNull()
    expect(mentionQuery('https://example.com/a?b=1&c=@d')).toBeNull()
    expect(mentionQuery('链接后 @rev')).toMatchObject({ kind: 'target', query: 'rev', start: 4 })
    expect(mentionQuery('第一行\n#rel')).toMatchObject({ kind: 'skill', query: 'rel', start: 4 })
    expect(mentionQuery('请，@rev')).toMatchObject({ kind: 'target', query: 'rev', start: 2 })
  })

  test('选中只替换末尾引用，保留前文', () => {
    const query = mentionQuery('请用 #rel')!
    expect(replaceMention('请用 #rel', query, 'release')).toBe('请用 #release ')
  })

  test('名称、说明和来源都可命中且忽略大小写', () => {
    expect(matchesMention('GIT', 'mcp__github__search', '搜索仓库', 'MCP · github')).toBe(true)
    expect(matchesMention('仓库', 'mcp__github__search', '搜索仓库', 'MCP · github')).toBe(true)
    expect(matchesMention('figma', 'render', '渲染设计', '插件 · figma')).toBe(true)
    expect(matchesMention('mail', 'render', '渲染设计', '插件 · figma')).toBe(false)
  })
})
