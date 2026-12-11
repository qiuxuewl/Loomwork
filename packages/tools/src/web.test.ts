import { describe, expect, mock, test } from 'bun:test'
import { batchRemaining, chargeBatchBudget, openBatchBudget, type ToolContext } from '@qywork/agent'
import { DEFAULT_DENSITY } from '@qywork/ai'
import * as netSafety from './net-safety.ts'
import { htmlToText, webFetchTool } from './web.ts'

/**
 * 访问本文件启动的回环服务时放行 127.0.0.1：SSRF 防护默认拒绝回环地址，web 工具使用默认策略。
 * 只在 `loopback` 包裹的调用期间放行，其余用例照常经过默认策略。
 */
let allowLoopback = false
/** 非空时替换请求超时，供超时用例在毫秒级内触发。 */
let timeoutMs: number | undefined
const realSafeFetch = netSafety.safeFetch
mock.module('./net-safety.ts', () => ({
  ...netSafety,
  safeFetch: (raw: string, opts: Parameters<typeof realSafeFetch>[1] = {}) =>
    realSafeFetch(raw, {
      ...opts,
      ...(allowLoopback ? { allowHosts: ['127.0.0.1'] } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    }),
}))

async function loopback<T>(fn: () => Promise<T>): Promise<T> {
  allowLoopback = true
  try {
    return await fn()
  } finally {
    allowLoopback = false
  }
}

function ctx(): ToolContext {
  return {
    workspaceRoot: '/tmp',
    conversationId: 'cv',
    runId: 'rn',
    model: 'test',
    contextWindow: 200_000,
    density: DEFAULT_DENSITY,
    vision: null,
    state: openBatchBudget(new Map(), Number.POSITIVE_INFINITY, 0),
    sink: null,
    port: () => null,
    signal: new AbortController().signal,
    emit: () => {},
    requestPermission: async () => ({ allowed: true }),
  }
}

describe('HTML 转纯文本', () => {
  test('去除 script/style 的内容：它们不是正文', () => {
    const out = htmlToText('<p>正文</p><script>var evil = 1</script><style>.a{color:red}</style>')
    expect(out).toBe('正文')
    expect(out).not.toContain('evil')
    expect(out).not.toContain('color')
  })

  test('块级标签替换为换行：否则整页合并为一行', () => {
    expect(htmlToText('<p>第一段</p><p>第二段</p>')).toBe('第一段\n\n第二段')
  })

  test('列表项加前缀', () => {
    expect(htmlToText('<ul><li>甲</li><li>乙</li></ul>')).toContain('- 甲')
  })

  test('&amp; 最后替换：否则 &amp;lt; 会经两步还原为标签', () => {
    // 页面上要显示的是字面量 "&lt;"，而不是 < 号。
    expect(htmlToText('<p>&amp;lt;script&amp;gt;</p>')).toBe('&lt;script&gt;')
  })

  test('常见实体还原', () => {
    expect(htmlToText('<p>a&nbsp;b &quot;c&quot; &#39;d&#39;</p>')).toBe('a b "c" \'d\'')
  })

  test('注释被去除', () => {
    expect(htmlToText('<p>见<!-- 内部备注 -->正文</p>')).toBe('见正文')
  })

  test('多余空行压缩为两个', () => {
    expect(htmlToText('<p>a</p><br><br><br><br><p>b</p>')).toBe('a\n\nb')
  })
})

describe('抓取的用量记账', () => {
  /**
   * 摘录受本次决策的剩余额度约束，且投递量如实记账：
   * 不记账时，同一决策中后续的读取工具会按不存在的余额准入。
   */
  test('摘录按剩余额度收窄并记账', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response('甲'.repeat(200_000), { headers: { 'content-type': 'text/plain' } }),
    })
    try {
      const c = ctx()
      openBatchBudget(c.state, 1000, 25_000)
      expect(chargeBatchBudget(c, 800).ok).toBe(true)
      expect(batchRemaining(c)).toBe(200)

      const r = await loopback(() =>
        webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/` }, c),
      )

      expect(r.status).toBe('success')
      // 8 KB 默认摘录约 2700 个中文字；余额只有 200 token，摘录必须按余额收窄。
      expect((r.data as { content: string }).content.length).toBeLessThan(500)
      expect(batchRemaining(c)).toBeLessThan(200)
      expect(chargeBatchBudget(c, 200).ok).toBe(false)
    } finally {
      await server.stop(true)
    }
  })
})

/** 原始失败形状：请求超时与断开、无法连接同记为 `network_error`，工具行显示「失败」而不是「超时」。 */
test('请求超时记为 timeout，工具行据此显示「超时」', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Promise(() => {}) })
  timeoutMs = 100
  try {
    const r = await loopback(() =>
      webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/` }, ctx()),
    )
    expect(r.status).toBe('failure')
    expect(r.errorKind).toBe('timeout')
  } finally {
    timeoutMs = undefined
    await server.stop(true)
  }
})

test('HTTP 失败写明状态码名称，与模型请求和生成的报错写法一致', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response('slow down', { status: 429 }),
  })
  try {
    const r = await loopback(() =>
      webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/` }, ctx()),
    )
    expect(r.status).toBe('failure')
    expect(r.message).toBe('HTTP 429 请求过多')
  } finally {
    await server.stop(true)
  }
})

describe('web_fetch 的安全检查', () => {
  test('内网地址被拦截，且说明是哪条规则', async () => {
    const r = await webFetchTool.fn({ url: 'http://169.254.169.254/latest/meta-data/' }, ctx())
    expect(r.status).toBe('failure')
    expect(r.errorKind).toBe('blocked_by_policy')
    // 只返回「失败」时，模型会原地重试同一个地址。
    expect(r.message).toContain('cloud_metadata')
  })

  test('回环地址被拦截', async () => {
    const r = await webFetchTool.fn({ url: 'http://127.0.0.1:8080/admin' }, ctx())
    expect(r.errorKind).toBe('blocked_by_policy')
  })

  test('file:// 被拦截', async () => {
    const r = await webFetchTool.fn({ url: 'file:///etc/passwd' }, ctx())
    expect(r.errorKind).toBe('blocked_by_policy')
  })

  /** 原始失败形状：完全访问模式下 `run_command` 可以访问的地址，`web_fetch` 以 blocked_by_policy 拒绝。 */
  test('完全访问下回环地址不被拦截，自动审批下同一地址被拦截', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('内部页面', { headers: { 'content-type': 'text/plain' } }),
    })
    try {
      const url = `http://127.0.0.1:${server.port}/`
      const denied = await webFetchTool.fn({ url }, ctx())
      expect(denied.errorKind).toBe('blocked_by_policy')

      const r = await webFetchTool.fn({ url }, { ...ctx(), unrestrictedPaths: true })
      expect(r.status).toBe('success')
      expect((r.data as { content: string }).content).toBe('内部页面')
    } finally {
      await server.stop(true)
    }
  })

  test('完全访问下 file:// 仍被拦截', async () => {
    const r = await webFetchTool.fn(
      { url: 'file:///etc/passwd' },
      { ...ctx(), unrestrictedPaths: true },
    )
    expect(r.errorKind).toBe('blocked_by_policy')
  })

  test('缺少 url 时直接失败', async () => {
    expect((await webFetchTool.fn({}, ctx())).status).toBe('failure')
  })

  test('声明为网络访问副作用：需经过权限检查', () => {
    expect(webFetchTool.permissionEffect).toBe('network')
  })
})

describe('抓取内容的完整性', () => {
  /** 超过读取上限时，保存与投递的都只是开头：说明与 data 中都要写明，不当作完整的远端正文。 */
  test('响应超过读取上限时标明只取得开头', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response('a'.repeat(4 * 1024 * 1024 + 10), {
          headers: { 'content-type': 'text/plain' },
        }),
    })
    try {
      const r = await loopback(() =>
        webFetchTool.fn({ url: `http://127.0.0.1:${server.port}/` }, ctx()),
      )
      expect(r.status).toBe('success')
      expect(r.message).toContain('只取得开头')
      expect((r.data as { acquisition?: string }).acquisition).toBe('partial')
    } finally {
      await server.stop(true)
    }
  })
})

/**
 * 原始失败形状：正文一律按 UTF-8 解码，GBK 编码的网页每个汉字都变为 U+FFFD；二进制响应同样按文本解码为乱码。
 * 编码依次取 `Content-Type` 的 charset 与 HTML 的 meta 声明。
 */
describe('响应正文的编码', () => {
  // 「中文网页」的 GBK 字节
  const GBK = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xcd, 0xf8, 0xd2, 0xb3])
  const serve = (routes: Record<string, { type: string; body: Uint8Array }>) =>
    Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) => {
        const route = routes[new URL(req.url).pathname]
        return route
          ? new Response(route.body, { headers: { 'content-type': route.type } })
          : new Response('', { status: 404 })
      },
    })

  test('按 Content-Type 的 charset 与 HTML 的 meta 声明解码；不是文本时不读取', async () => {
    const html = (head: string) =>
      Buffer.concat([Buffer.from(`<html><head>${head}</head><body><p>`), GBK, Buffer.from('</p>')])
    const server = serve({
      '/header': { type: 'text/plain; charset=GBK', body: GBK },
      '/meta': { type: 'text/html', body: html('<meta charset="gb2312">') },
      '/equiv': {
        type: 'text/html',
        body: html('<meta http-equiv="Content-Type" content="text/html; charset=gbk">'),
      },
      '/png': {
        type: 'image/png',
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]),
      },
    })
    try {
      const fetchPath = (path: string) =>
        loopback(() => webFetchTool.fn({ url: `http://127.0.0.1:${server.port}${path}` }, ctx()))
      for (const path of ['/header', '/meta', '/equiv']) {
        const r = await fetchPath(path)
        expect(r.status).toBe('success')
        expect(String(r.data?.content)).toBe('中文网页')
      }
      const png = await fetchPath('/png')
      expect(png.status).toBe('failure')
      expect(png.message).toContain('不是文本')
      expect(png.data?.content).toBeUndefined()
    } finally {
      await server.stop(true)
    }
  })
})
