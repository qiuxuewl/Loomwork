/**
 * 覆盖 `transcript/UserRow.tsx` 的附件行与 `AttachmentViewer.tsx`：已发送消息中的图片附件可以点击，在窗口中查看原图，
 * 关闭后撤销图片地址；其余附件不可点击。
 *
 * 测试 DOM 在本文件内注册，结束后注销，理由同 `LoadState.test.tsx`。
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { Attachment } from '@qywork/core'

/** happy-dom 没有 IntersectionObserver：替身在观察时立即报告相交，缩略图随即取图。 */
class ImmediateObserver {
  constructor(readonly callback: IntersectionObserverCallback) {}
  observe() {
    this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as never)
  }
  disconnect() {}
}

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  ;(globalThis as Record<string, unknown>).IntersectionObserver = ImmediateObserver
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
})

let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function waitFor(done: () => boolean, detail: () => string) {
  for (let i = 0; i < 200; i += 1) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`界面未在时限内更新：${detail()}`)
}

const attachment = (name: string, type: Attachment['type'], mime: string): Attachment => ({
  type,
  name,
  mime,
  size: 0,
  path: `C:/data/attachments/cv_1/${name}`,
})

/** 原始失败形状：已发送消息中的 PNG 附件点击后没有任何反应，无法查看原图。 */
test('已发送消息中的图片附件点击后在窗口中显示原图，关闭后撤销地址；其余附件不可点击', async () => {
  const store = await import('../../lib/store/index.ts')
  const client = store.client as unknown as { raw: (path: string) => Promise<Response> }
  const original = client.raw
  const requested: string[] = []
  client.raw = async (path: string) => {
    requested.push(path)
    return new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }))
  }
  const revoked: string[] = []
  const revoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url)
    revoke.call(URL, url)
  }
  try {
    const { render } = await import('solid-js/web')
    const { UserRow } = await import('./UserRow.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const png = attachment('截图.png', 'image', 'image/png')
    const pdf = attachment('报告.pdf', 'file', 'application/pdf')
    dispose = render(
      () => (
        <UserRow
          id="m1"
          item={{ kind: 'user', text: '为什么还要给目标？', attachments: [png, pdf] } as never}
        />
      ),
      host,
    )

    const chips = [...host.querySelectorAll('.attach-row.sent .attach-chip')]
    expect(chips.map((c) => c.tagName)).toEqual(['BUTTON', 'SPAN'])
    expect(chips[0]?.getAttribute('aria-label')).toBe('查看 截图.png')

    ;(chips[0] as HTMLButtonElement).click()
    const dialog = () => document.querySelector<HTMLDialogElement>('dialog.attachment-viewer')
    await waitFor(
      () => !!dialog()?.querySelector('img')?.getAttribute('src'),
      () => document.body.innerHTML,
    )
    const src = dialog()?.querySelector('img')?.getAttribute('src') ?? ''
    expect(src.startsWith('blob:')).toBe(true)
    expect(dialog()?.textContent).toContain('截图.png')
    expect(requested.filter((p) => p.includes(encodeURIComponent(png.path)))).not.toHaveLength(0)

    const close = [...(dialog()?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent?.trim() === '关闭',
    )
    close?.click()
    await waitFor(
      () => dialog() === null,
      () => document.body.innerHTML,
    )
    expect(revoked).toContain(src)
  } finally {
    client.raw = original
    URL.revokeObjectURL = revoke
  }
})
