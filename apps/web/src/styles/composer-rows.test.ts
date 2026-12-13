/**
 * 覆盖 `tokens.css` 与 `app/composer.css`：输入框上方的整轮状态条、目标行、等待队列行及其行内按钮的高度
 * 随字体大小设置（`--font-scale`）等比例缩放，并取整到整数像素。
 * 测试环境的 DOM 不计算 `round()`，因此按样式表中的声明求值：展开 `var()`、代入比例后计算。
 */
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
const tokens = read('./tokens.css')
const composer = read('./app/composer.css')

/** 比例为 1 时各规则的高度，即字体大小为默认值时的设计尺寸。 */
const BASE_HEIGHTS: Record<string, number> = {
  '.changes-chip': 28,
  '.goal-line': 36,
  '.followup-card': 36,
  '.goal-label': 24,
  '.goal-act': 24,
  '.followup-actions': 24,
  '.followup-act': 24,
}

function token(name: string): string {
  const value = new RegExp(`${name}:\\s*([^;]+);`).exec(tokens)?.[1]
  if (value === undefined) throw new Error(`tokens.css 中没有 ${name}`)
  return value.trim()
}

function ruleHeight(selector: string): string {
  const escaped = selector.replace(/[.]/g, '\\.')
  const body = new RegExp(`^${escaped} \\{([^}]*)\\}`, 'm').exec(composer)?.[1]
  const height = body && /(?:^|\n)\s*height:\s*([^;]+);/.exec(body)?.[1]
  if (!height) throw new Error(`composer.css 中 ${selector} 没有 height 声明`)
  return height.trim()
}

/** 只支持本文件涉及的两种写法：固定像素，与 `round(calc(<像素> * <比例>), 1px)`。 */
function pixels(expr: string, scale: number): number {
  const resolved = expr.replace(/var\((--[\w-]+)\)/g, (_, name: string) =>
    name === '--font-scale' ? String(scale) : token(name),
  )
  if (resolved.includes('var(')) return pixels(resolved, scale)
  const fixed = /^([\d.]+)px$/.exec(resolved)
  if (fixed) return Number(fixed[1])
  const rounded = /^round\(calc\(([\d.]+)px \* ([\d.]+)\), 1px\)$/.exec(resolved)
  if (rounded) return Math.round(Number(rounded[1]) * Number(rounded[2]))
  throw new Error(`无法求值：${resolved}`)
}

test('输入框上方各行与行内按钮的高度随字体大小设置等比例缩放', () => {
  for (const [selector, base] of Object.entries(BASE_HEIGHTS)) {
    const expr = ruleHeight(selector)
    expect([selector, pixels(expr, 1)]).toEqual([selector, base])
    expect([selector, pixels(expr, 2)]).toEqual([selector, base * 2])
    const scaled = pixels(expr, 1.15)
    expect([selector, Number.isInteger(scaled), Math.abs(scaled - base * 1.15) <= 0.5]).toEqual([
      selector,
      true,
      true,
    ])
  }
})
