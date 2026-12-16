/**
 * 覆盖章节在界面上的呈现：会话流中的分隔线（`transcript/tools/ChapterCard.tsx`，经 `ToolCard` 的卡片表与
 * `lib/render-items.ts` 的独立成行），会话索引中的章节条目（`ConversationIndex.tsx`），以及点击尚未加载的章节时
 * 经 `transcript/conversation-scroll.ts` 的 `reveal` 加载更早一页并定位到该分隔线。
 *
 * DOM 在本文件中注册、用后注销，使用动态 import 的原因同 `settings/LoadState.test.tsx`。
 */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { until } from '@qywork/core/until.test-helper'

const CV = 'cv_chapters'

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
  // happy-dom 不提供 ResizeObserver，而会话流的底部跟随依赖它。
  ;(globalThis as Record<string, unknown>).ResizeObserver = class {
    observe() {}
    disconnect() {}
  }
  const { delegateEvents } = await import('solid-js/web')
  delegateEvents(['click'])
})

afterAll(async () => {
  const store = await import('../lib/store/index.ts')
  store.setState({ activeConversation: null, busyConversations: [], views: {} } as never)
  await GlobalRegistrator.unregister()
})

const chapterAction = (title: string) => ({
  kind: 'write',
  head: '章节管理',
  verb: '创建',
  object: title,
  target: null,
})

test('章节调用显示为带标题的分隔线，摘要在悬停 title 中；失败的调用按通用卡片显示，不并入工具组', async () => {
  const { render } = await import('solid-js/web')
  const { TranscriptRows } = await import('./transcript/TranscriptRows.tsx')
  const read = (id: string, path: string) => ({
    id,
    kind: 'tool',
    text: '',
    toolName: 'read_file',
    status: 'success',
    action: { kind: 'read', head: '文件读写', verb: '读取', object: path, target: path },
  })
  const items = [
    { id: 'ms_1', kind: 'user', text: '修复登录' },
    read('st_r1', 'a.ts'),
    read('st_r2', 'b.ts'),
    {
      id: 'st_c1',
      kind: 'tool',
      text: '',
      toolName: 'mark_chapter',
      status: 'success',
      args: { title: '登录缺陷修复', summary: '修改校验逻辑' },
      action: chapterAction('登录缺陷修复'),
    },
    read('st_r3', 'c.ts'),
    {
      id: 'st_c2',
      kind: 'tool',
      text: '',
      toolName: 'mark_chapter',
      status: 'failure',
      args: { title: '已中断' },
      action: chapterAction('已中断'),
      outcome: { status: 'failure', executed: false, message: '用户已停止' },
    },
  ]
  const host = document.createElement('div')
  const dispose = render(() => <TranscriptRows items={items as never} />, host)
  try {
    const dividers = [...host.querySelectorAll<HTMLElement>('.row.chapter')]
    expect(dividers).toHaveLength(1)
    expect(dividers[0]!.dataset.turn).toBe('st_c1')
    expect(dividers[0]!.textContent).toBe('登录缺陷修复')
    expect(dividers[0]!.getAttribute('title')).toBe('修改校验逻辑')
    // 分隔线位于两组工具之间，自身不是折叠条目。
    expect(dividers[0]!.previousElementSibling?.classList.contains('fold')).toBe(true)
    expect(dividers[0]!.querySelector('.fold')).toBeNull()
    // 失败的调用不显示为分隔线，以通用卡片显示开头与失败状态。
    const labels = [...host.querySelectorAll('.fold-label')].map((el) => el.textContent)
    expect(labels).toContain('章节管理')
  } finally {
    dispose()
  }
})

test('会话索引列出早期与已加载的章节；点击尚未加载的章节时加载更早一页并定位到该分隔线', async () => {
  const store = await import('../lib/store/index.ts')
  const apiBefore = store.client.api
  const calls: string[] = []
  ;(store.client as unknown as { api: (path: string) => Promise<unknown> }).api = async (path) => {
    calls.push(path)
    if (!path.includes('/history')) throw new Error('本用例只提供会话历史')
    return {
      messages: [
        {
          id: 'ms_old',
          conversationId: CV,
          role: 'user',
          content: '调查登录失败',
          attachments: [],
          origin: null,
          createdAt: 1,
        },
      ],
      runs: [
        {
          id: 'rn_old',
          userMessageId: 'ms_old',
          status: 'done',
          stopReason: 'completed',
          createdAt: 2,
          finishedAt: 3,
          usage: null,
          errorMessage: null,
        },
      ],
      steps: [
        {
          id: 'st_old_chapter',
          runId: 'rn_old',
          seq: 0,
          kind: 'tool_action',
          toolName: 'mark_chapter',
          status: 'success',
          createdAt: 2,
          durationMs: 1,
          content: null,
          payload: {
            kind: 'tool_result',
            args: { title: '代码调查', summary: '阅读入口与调用链' },
            action: chapterAction('代码调查'),
            outcome: { status: 'success', executed: true, message: '已标记章节「代码调查」' },
          },
        },
      ],
      todos: [],
      workflowStarts: [],
      goalChecks: [],
      earlierTurns: [],
      nextCursor: null,
      live: { runId: null, seq: 0, request: null },
    }
  }
  store.setState({
    activeConversation: CV,
    busyConversations: [],
    views: {
      [CV]: {
        history: {
          loading: null,
          nextCursor: 'ms_new',
          earlierTurns: [
            { kind: 'user', id: 'ms_old', text: '调查登录失败', reply: '' },
            {
              kind: 'chapter',
              id: 'st_old_chapter',
              title: '代码调查',
              summary: '阅读入口与调用链',
            },
          ],
          error: null,
        },
        changes: null,
        runUserMessageId: null,
        runStartedAt: null,
        runId: null,
        liveSeq: 0,
        runSeq: 0,
        usage: null,
        generatingToolCall: false,
        request: null,
        error: null,
        transcript: [
          { id: 'ms_new', kind: 'user', text: '修复登录' },
          {
            id: 'st_new_chapter',
            kind: 'tool',
            text: '',
            toolName: 'mark_chapter',
            status: 'success',
            args: { title: '登录缺陷修复' },
            action: chapterAction('登录缺陷修复'),
          },
          { id: 'st_text', kind: 'text', text: '已修复' },
        ],
      },
    },
  } as never)

  const { render } = await import('solid-js/web')
  const { ConversationStream } = await import('./Transcript.tsx')
  const host = document.createElement('div')
  document.body.append(host)
  const rect = HTMLElement.prototype.getBoundingClientRect
  const dispose = render(
    () => (
      <ConversationStream
        conversationId={CV}
        items={store.viewOf(CV).transcript}
        live={() => false}
        closed={() => true}
        variant="main"
      />
    ),
    host as unknown as HTMLElement,
  )
  try {
    const ticks = [...host.querySelectorAll<HTMLElement>('.turn-tick')]
    expect(ticks.map((t) => t.dataset.turn)).toEqual([
      'ms_old',
      'st_old_chapter',
      'ms_new',
      'st_new_chapter',
    ])
    const chapters = ticks.filter((t) => t.classList.contains('chapter'))
    expect(chapters.map((t) => t.getAttribute('aria-label'))).toEqual(['代码调查', '登录缺陷修复'])

    // 摘要卡显示章节的标题与摘要。
    const old = chapters[0]!
    old.dispatchEvent(new Event('focus'))
    expect(host.querySelector('.turn-index-title')?.textContent).toBe('代码调查')
    expect(host.querySelector('.turn-index-reply')?.textContent).toBe('阅读入口与调用链')

    /*
     * 布局替身：分隔线位于内容顶端以下 500px，视口顶边为 0。定位的目标是分隔线的顶边留出 16px，
     * 即滚动到 484。分隔线不在 DOM 中时（未被定位逻辑识别）滚动位置不变。
     */
    const scroller = host.querySelector<HTMLElement>('.conversation-scroll')!
    scroller.scrollTop = 900
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const top = this.dataset.turn === 'st_old_chapter' ? 500 - scroller.scrollTop : 0
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top } as DOMRect
    }
    expect(host.querySelector('[data-turn="st_old_chapter"].row')).toBeNull()
    old.click()
    await until(
      () => host.querySelector('.row.chapter[data-turn="st_old_chapter"]') !== null,
      '更早一页中的章节显示为分隔线',
    )
    expect(calls).toEqual([`/api/conversations/${CV}/history?limit=10&before=ms_new`])
    await until(() => scroller.scrollTop === 484, '定位到章节分隔线')
    // 章节已加载后，索引中的条目与顺序不变。
    expect(
      [...host.querySelectorAll<HTMLElement>('.turn-tick')].map((t) => t.dataset.turn),
    ).toEqual(['ms_old', 'st_old_chapter', 'ms_new', 'st_new_chapter'])
  } finally {
    HTMLElement.prototype.getBoundingClientRect = rect
    dispose()
    host.remove()
    ;(store.client as unknown as { api: typeof apiBefore }).api = apiBefore
  }
})
