/**
 * 覆盖 `app/shell.css`：窄屏断点内不隐藏窗口按钮。桌面窗口拖窄或界面缩放后页面宽度低于断点，
 * 隐藏时窗口没有关闭与最小化按钮。
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

test('窄屏断点内不隐藏窗口按钮', () => {
  const css = readFileSync(new URL('./app/shell.css', import.meta.url), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  )
  const narrow = [...css.matchAll(/@media \(max-width: 820px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1])
  expect(narrow.length).toBeGreaterThan(0)
  for (const block of narrow) expect(block).not.toMatch(/\.win-controls\s*\{[^}]*display:\s*none/)
})
