/**
 * 覆盖 `tokens.css` 与界面的全部样式和源码：字号令牌取固定像素，任何位置都不再按比例放大文字（`--font-scale`）。
 * 界面缩放由桌面外壳缩放整个页面（`lib/store/appearance/zoom.ts`）；只放大文字时，固定像素的方框与行高容纳不下放大后的文字。
 */
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = join(import.meta.dir, '..')

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return files(path)
    return /\.(css|tsx?)$/.test(entry.name) && path !== import.meta.path ? [path] : []
  })
}

test('字号令牌都是固定像素', () => {
  const tokens = readFileSync(join(import.meta.dir, 'tokens.css'), 'utf8')
  const sizes = [...tokens.matchAll(/^\s*(--fs-[\w-]+):\s*([^;]+);/gm)].map((m) => [m[1], m[2]])
  expect(sizes.length).toBeGreaterThan(0)
  expect(sizes.filter(([, value]) => !/^[\d.]+px$/.test(value ?? ''))).toEqual([])
})

test('样式与源码中不再出现按比例放大文字的变量', () => {
  const hits = files(SRC).filter((path) => readFileSync(path, 'utf8').includes('--font-scale'))
  expect(hits).toEqual([])
})
