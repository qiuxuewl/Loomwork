/**
 * 覆盖范围：`http-util.ts` 的本机名称 `hostLabel`、网页构建产物来源（`directoryAssets`、
 * `embeddedAssets`）、`serveStatic`（含 HTML 响应的 CSP，`WEB_CSP_FILE`）、网页来源 `fileSource`，
 * 以及 `server.ts` 经 `web` 选项提供页面的路径。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QyConfig } from '@qywork/runtime'
import { Store } from '@qywork/store'
import {
  directoryAssets,
  embeddedAssets,
  fileSource,
  hostLabel,
  serveStatic,
  WEB_CSP_FILE,
} from './http-util.ts'
import { serve } from './server.ts'

const INDEX = '<!doctype html><title>qywork</title>'
const SCRIPT = 'console.log(1)'
const CSP = "default-src 'self'; script-src 'self'"

let dir = ''
/** 模拟编译产物中的嵌入文件：路径不带原扩展名，`Bun.file` 无法据此推断类型。 */
let embedded: Record<string, string> = {}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'qywork-http-util-'))
  await mkdir(join(dir, 'dist', 'assets'), { recursive: true })
  await writeFile(join(dir, 'dist', 'index.html'), INDEX)
  await writeFile(join(dir, 'dist', 'assets', 'app.js'), SCRIPT)
  await writeFile(join(dir, 'dist', WEB_CSP_FILE), `${CSP}\n`)
  await writeFile(join(dir, 'index-blob'), INDEX)
  await writeFile(join(dir, 'app-blob'), SCRIPT)
  await writeFile(join(dir, 'csp-blob'), `${CSP}\n`)
  embedded = {
    'index.html': join(dir, 'index-blob'),
    'assets/app.js': join(dir, 'app-blob'),
    [WEB_CSP_FILE]: join(dir, 'csp-blob'),
  }
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
})

test('本机名称取系统主机名，进程环境中没有 COMPUTERNAME 与 HOSTNAME 时同样如此', () => {
  const saved = { COMPUTERNAME: process.env.COMPUTERNAME, HOSTNAME: process.env.HOSTNAME }
  delete process.env.COMPUTERNAME
  delete process.env.HOSTNAME
  try {
    expect(hostLabel()).toBe(hostname())
    expect(hostLabel()).not.toBe('qywork')
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v
  }
})

test('嵌入的构建产物按相对路径的扩展名带 Content-Type', async () => {
  const web = embeddedAssets(embedded)
  const script = await serveStatic(web, '/assets/app.js')
  expect(script?.headers.get('content-type')).toStartWith('text/javascript')
  expect(await script?.text()).toBe(SCRIPT)
  const page = await serveStatic(web, '/')
  expect(page?.headers.get('content-type')).toStartWith('text/html')
})

test('未知路径回退到 index.html，供前端路由处理', async () => {
  for (const web of [embeddedAssets(embedded), directoryAssets(join(dir, 'dist'))]) {
    const res = await serveStatic(web, '/m')
    expect(res?.headers.get('content-type')).toStartWith('text/html')
    expect(await res?.text()).toBe(INDEX)
  }
})

test('assets/ 下不存在的文件返回 404，不回退到 index.html，没有 index.html 时同样如此', async () => {
  for (const web of [
    embeddedAssets(embedded),
    directoryAssets(join(dir, 'dist')),
    directoryAssets(join(dir, 'missing')),
  ]) {
    const res = await serveStatic(web, '/assets/app-0ld.js')
    expect(res?.status).toBe(404)
    expect(res?.headers.get('content-type')).not.toStartWith('text/html')
  }
})

/**
 * 原始失败形状：经局域网或浏览器打开的界面没有 CSP，模型正文中的外部图片在渲染时即被请求；桌面外壳的 CSP 不允许。
 */
test('HTML 响应带构建产物中的 CSP，其他文件不带；产物中没有 CSP 文件时不返回 HTML', async () => {
  for (const web of [embeddedAssets(embedded), directoryAssets(join(dir, 'dist'))]) {
    for (const path of ['/', '/index.html', '/m']) {
      const page = await serveStatic(web, path)
      expect([path, page?.headers.get('content-security-policy')]).toEqual([path, CSP])
      expect(page?.headers.get('content-type')).toStartWith('text/html')
    }
    const script = await serveStatic(web, '/assets/app.js')
    expect(script?.headers.get('content-security-policy')).toBeNull()
  }
  const { [WEB_CSP_FILE]: _csp, ...withoutCsp } = embedded
  await expect(serveStatic(embeddedAssets(withoutCsp), '/')).rejects.toThrow(WEB_CSP_FILE)
  expect(await serveStatic(embeddedAssets(withoutCsp), '/assets/app.js')).not.toBeNull()
})

test('含 .. 的路径不读取任何文件', async () => {
  expect(await serveStatic(directoryAssets(join(dir, 'dist')), '/../index-blob')).toBeNull()
})

test('没有 index.html 时返回 null', async () => {
  expect(await serveStatic(embeddedAssets({}), '/m')).toBeNull()
  expect(await serveStatic(directoryAssets(join(dir, 'missing')), '/m')).toBeNull()
})

test('服务按 web 选项向手机入口 /m 返回页面', async () => {
  const store = new Store({ path: join(dir, 'a.sqlite3') })
  const config: QyConfig = { providers: {}, mode: 'auto' }
  const handle = serve({
    store,
    config,
    workspaceRoot: dir,
    port: 0,
    host: '127.0.0.1',
    web: fileSource(embeddedAssets(embedded)),
  })
  try {
    const page = await fetch(`http://127.0.0.1:${handle.port}/m`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toStartWith('text/html')
    expect(await page.text()).toBe(INDEX)
    const script = await fetch(`http://127.0.0.1:${handle.port}/assets/app.js`)
    expect(script.headers.get('content-type')).toStartWith('text/javascript')
  } finally {
    await handle.stop()
    store.close()
  }
})
