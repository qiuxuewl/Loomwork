/**
 * 网页的内容安全策略（CSP）：取自桌面外壳 `tauri.conf.json` 的 `app.security.csp`，写为响应头的格式。
 *
 * 构建时写入产物的 `content-security-policy.txt`（`apps/web/vite.config.ts`），sidecar 返回 HTML 时以它为响应头
 * （`packages/server/src/http-util.ts` 的 `WEB_CSP_FILE`）。策略只有 `tauri.conf.json` 这一个来源：
 * 在 sidecar 中另写一份时，两份分别修改后不一致，经局域网或浏览器打开的界面与桌面外壳受到的限制不同。
 */

import { readFileSync } from 'node:fs'

export function cspOf(tauriConfPath: string): string {
  const csp = JSON.parse(readFileSync(tauriConfPath, 'utf8')).app.security.csp as unknown
  if (!csp || typeof csp !== 'object' || Array.isArray(csp)) {
    throw new Error(`${tauriConfPath} 的 app.security.csp 须为按指令列出的对象`)
  }
  return Object.entries(csp as Record<string, string>)
    .map(([name, value]) => `${name} ${value}`)
    .join('; ')
}
