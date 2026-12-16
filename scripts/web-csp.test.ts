/**
 * 覆盖范围：网页入口与内容安全策略（CSP）的约定。
 * - `apps/web` 的 HTML 入口没有内联脚本：sidecar 返回 HTML 时带桌面外壳的 CSP（`script-src` 不含 `'unsafe-inline'`），
 *   桌面外壳在构建时为内联脚本补哈希，sidecar 不补，内联脚本只在经局域网或浏览器打开的界面中被拒绝执行。
 * - 构建产物中的 CSP 文件（`web-csp.ts`，由 `apps/web/vite.config.ts` 的 `contentSecurityPolicy` 写出）与 `tauri.conf.json` 的策略逐条一致。
 */

import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cspOf } from './web-csp.ts'

const WEB = join(import.meta.dir, '..', 'apps', 'web')
const TAURI_CONF = join(import.meta.dir, '..', 'apps', 'desktop', 'src-tauri', 'tauri.conf.json')

/** 不带 src 的 script 元素。 */
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>/gi

test('网页的 HTML 入口没有内联脚本', () => {
  const pages = [
    ...readdirSync(WEB).filter((f) => f.endsWith('.html')),
    ...readdirSync(join(WEB, 'public'))
      .filter((f) => f.endsWith('.html'))
      .map((f) => join('public', f)),
  ]
  expect(pages).toContain('index.html')
  for (const page of pages) {
    const inline = readFileSync(join(WEB, page), 'utf8').match(INLINE_SCRIPT) ?? []
    expect({ page, inline }).toEqual({ page, inline: [] })
  }
})

test('sidecar 使用的 CSP 由 tauri.conf.json 逐条生成', () => {
  const csp = JSON.parse(readFileSync(TAURI_CONF, 'utf8')).app.security.csp as Record<
    string,
    string
  >
  const directives = cspOf(TAURI_CONF).split('; ')
  expect(directives).toEqual(Object.entries(csp).map(([name, value]) => `${name} ${value}`))
  expect(directives.find((d) => d.startsWith('script-src '))).not.toContain("'unsafe-inline'")
})
