/**
 * 覆盖 `transcript/tools/QuestionCard.tsx` 及其在 `ToolCard.tsx` 与 `lib/render-items.ts` 中的登记、`QuestionChip.tsx`、
 * `lib/store/questions.ts`，以及 `store/actions.ts` 的
 * `sendMessage` 在等待回答时的乐观呈现：问题卡片的作答（单选、多选、文字、提交的指令），结束后的只读记录
 * （卡片作答、输入框作答、停止），参数不合法时退回通用卡片，输入区上方的待回答提示。
 *
 * DOM 在本文件内注册、用后注销，使用动态 import 的理由同 `settings/LoadState.test.tsx`。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ClientCommand } from '@qywork/core'

beforeAll(() => {
  GlobalRegistrator.register({ url: 'http://localhost/' })
})
afterAll(async () => {
  const store = await import('../../../lib/store/index.ts')
  store.setState({ activeConversation: null, busyConversations: [], views: {}, followUps: [] })
  await GlobalRegistrator.unregister()
})

const DB = {
  question: '用哪种数据库？',
  options: [
    { label: 'SQLite', description: '单文件，无需服务' },
    { label: 'PostgreSQL', description: '需要单独部署' },
  ],
  multi_select: false,
}
const FEATURES = {
  question: '首版包含哪些功能？',
  options: [
    { label: '登录', description: '' },
    { label: '导出', description: '' },
    { label: '统计', description: '' },
  ],
  multi_select: true,
}

type Item = Record<string, unknown>

function askItem(extra: Item = {}): Item {
  return {
    id: 'st_ask',
    kind: 'tool',
    text: '',
    toolName: 'ask_user',
    args: { questions: [DB, FEATURES] },
    action: { kind: 'query', head: '意见征询', verb: '询问', object: '2 个问题', target: null },
    status: 'running',
    ...extra,
  }
}

/** 把条目放入会话 `cv` 的视图并设为当前会话；`busy` 为真时该会话在运行。 */
async function seed(items: Item[], busy = true) {
  const store = await import('../../../lib/store/index.ts')
  store.setState({
    activeConversation: 'cv',
    busyConversations: busy ? ['cv'] : [],
    views: {},
    followUps: [],
    notice: null,
  })
  store.openView('cv')
  store.setState('views', 'cv', 'transcript', items as never)
  return store
}

/** 记录发出的指令，不打开连接。 */
async function captureSend() {
  const { client } = await import('../../../lib/store/index.ts')
  const sent: ClientCommand[] = []
  const before = client.send
  client.send = (cmd) => {
    sent.push(cmd)
    return true
  }
  return {
    sent,
    restore: () => {
      ;(client as unknown as { send: typeof before }).send = before
    },
  }
}

async function mountCard(item: Item) {
  const store = await seed([item])
  const { render } = await import('solid-js/web')
  // 经工具卡片表渲染：`ask_user` 须在 `TOOL_CARDS` 中登记为问题卡片。
  const { ToolCard } = await import('./ToolCard.tsx')
  // 挂到文档上：Solid 的点击与输入经文档上的委托监听分派。
  const host = document.createElement('div')
  document.body.append(host)
  const stop = render(
    () => <ToolCard item={store.state.views.cv!.transcript[0]!} />,
    host as unknown as HTMLElement,
  )
  const dispose = () => {
    stop()
    host.remove()
  }
  const options = (q: number) =>
    [
      ...host.querySelectorAll('.question')[q]!.querySelectorAll('.question-option'),
    ] as HTMLElement[]
  return { host, dispose, store, options }
}

describe('作答', () => {
  test('单选再次点击另一项时替换，多选逐项切换，每题作答之前不能提交；提交发出按选项序号的回答', async () => {
    const { host, dispose, options } = await mountCard(askItem())
    const sent = await captureSend()
    try {
      expect([...host.querySelectorAll('.question-title')].map((e) => e.textContent)).toEqual([
        '用哪种数据库？',
        '首版包含哪些功能？',
      ])
      const submit = host.querySelector('.question-submit') as HTMLButtonElement
      expect(submit.disabled).toBe(true)

      options(0)[0]!.click()
      options(0)[1]!.click()
      expect(options(0).map((o) => o.getAttribute('aria-pressed'))).toEqual(['false', 'true'])
      expect(submit.disabled).toBe(true)

      options(1)[2]!.click()
      options(1)[0]!.click()
      expect(options(1).map((o) => o.getAttribute('aria-pressed'))).toEqual([
        'true',
        'false',
        'true',
      ])
      const text = host.querySelectorAll('.question-text')[1] as HTMLInputElement
      text.value = ' 另加暗色主题 '
      text.dispatchEvent(new Event('input', { bubbles: true }))
      expect(submit.disabled).toBe(false)

      ;(host.querySelector('form') as HTMLFormElement).requestSubmit()
      expect(sent.sent).toEqual([
        {
          type: 'question.answer',
          conversationId: 'cv' as never,
          stepId: 'st_ask',
          answers: [{ selected: [1] }, { selected: [0, 2], text: '另加暗色主题' }],
        },
      ])
      // 已发出：等待结果期间不能再次提交或修改。
      expect(submit.disabled).toBe(true)
      expect(options(0)[0]!.hasAttribute('disabled')).toBe(true)
    } finally {
      sent.restore()
      dispose()
    }
  })

  test('只输入文字也可以提交', async () => {
    const { host, dispose } = await mountCard(askItem({ args: { questions: [DB] } }))
    const sent = await captureSend()
    try {
      const text = host.querySelector('.question-text') as HTMLInputElement
      text.value = 'MySQL'
      text.dispatchEvent(new Event('input', { bubbles: true }))
      ;(host.querySelector('form') as HTMLFormElement).requestSubmit()
      expect(sent.sent).toMatchObject([{ answers: [{ selected: [], text: 'MySQL' }] }])
    } finally {
      sent.restore()
      dispose()
    }
  })
})

describe('只读记录', () => {
  test('卡片作答之后：标出所选的选项与文字，不再有输入与提交', async () => {
    const { host, dispose, options } = await mountCard(
      askItem({
        status: 'success',
        outcome: {
          status: 'success',
          executed: true,
          message: '用户的回答：…',
          data: {
            answers: [
              { question: '用哪种数据库？', selected: ['PostgreSQL'] },
              { question: '首版包含哪些功能？', selected: ['登录', '统计'], text: '另加暗色主题' },
            ],
          },
        },
      }),
    )
    try {
      expect(host.querySelector('form')).toBeNull()
      expect(host.querySelector('input')).toBeNull()
      expect(host.querySelector('.question-card.pending')).toBeNull()
      expect(options(0).map((o) => o.classList.contains('chosen'))).toEqual([false, true])
      expect(options(1).map((o) => o.classList.contains('chosen'))).toEqual([true, false, true])
      expect([...host.querySelectorAll('.question-reply')].map((e) => e.textContent)).toEqual([
        '另加暗色主题',
      ])
    } finally {
      dispose()
    }
  })

  test('输入框作答之后：显示回复正文，没有选中的选项', async () => {
    const { host, dispose } = await mountCard(
      askItem({
        status: 'success',
        outcome: {
          status: 'success',
          executed: true,
          message: '…',
          data: { message: '存 JSON 文件' },
        },
      }),
    )
    try {
      expect(host.querySelector('.question-reply')?.textContent).toBe('存 JSON 文件')
      expect(host.querySelectorAll('.question-option.chosen')).toHaveLength(0)
    } finally {
      dispose()
    }
  })

  test('等待作答时停止：问题与选项保留，状态为已中断而不是结果不明', async () => {
    const { host, dispose } = await mountCard(
      askItem({
        status: 'failure',
        outcome: {
          status: 'failure',
          executed: true,
          message: '执行期间被中断，结果未知',
          errorKind: 'interrupted',
          resultState: 'unknown',
        },
      }),
    )
    try {
      expect(host.querySelector('form')).toBeNull()
      expect(host.querySelectorAll('.question-title')).toHaveLength(2)
      expect(host.querySelector('.question-state')?.textContent).toBe('已中断')
    } finally {
      dispose()
    }
  })

  test('参数不合法（工具未提问）时显示通用卡片', async () => {
    const { host, dispose } = await mountCard(
      askItem({
        args: { questions: [{ ...DB, options: [DB.options[0]] }] },
        status: 'failure',
        outcome: { status: 'failure', executed: false, message: '问题未发出：…' },
      }),
    )
    try {
      expect(host.querySelector('.question-card')).toBeNull()
      expect(host.querySelector('.fold')).not.toBeNull()
    } finally {
      dispose()
    }
  })
})

test('问题卡片独立成行，不并入前后的工具组', async () => {
  const { buildRenderItems } = await import('../../../lib/render-items.ts')
  const tool = (id: string, toolName: string) =>
    ({ id, kind: 'tool', text: '', toolName, status: 'success' }) as never
  const items = buildRenderItems([
    tool('a', 'list_dir'),
    tool('b', 'read_file'),
    tool('c', 'ask_user'),
    tool('d', 'list_dir'),
  ])
  expect(items.map((i) => i.kind)).toEqual(['group', 'tool', 'tool'])
  expect(items[1]!.id).toBe('c')
})

describe('输入区', () => {
  test('当前会话有等待回答的问题时显示待回答提示，点击滚动到问题卡片；问题结束后提示消失', async () => {
    const store = await seed([askItem()])
    const { render } = await import('solid-js/web')
    const { QuestionChip } = await import('../../QuestionChip.tsx')
    const host = document.createElement('div')
    document.body.append(host)
    const card = document.createElement('div')
    card.id = store.questionAnchor('st_ask')
    let scrolled = 0
    card.scrollIntoView = () => {
      scrolled += 1
    }
    document.body.append(card)
    const dispose = render(() => <QuestionChip />, host as unknown as HTMLElement)
    try {
      const jump = host.querySelector('.question-jump') as HTMLButtonElement
      expect(jump.textContent).toBe('待回答的问题')
      jump.click()
      expect(scrolled).toBe(1)
      store.setState('views', 'cv', 'transcript', 0, 'status', 'success')
      expect(host.querySelector('.question-chip')).toBeNull()
    } finally {
      dispose()
      host.remove()
      card.remove()
    }
  })

  test('等待回答时发送的消息不乐观插入队列卡片；没有等待回答的问题时照常插入', async () => {
    let store = await seed([askItem()])
    const sent = await captureSend()
    try {
      expect(store.sendMessage('存 JSON 文件')).toBe(true)
      expect(sent.sent.map((c) => c.type)).toEqual(['message.send'])
      expect(store.state.followUps).toEqual([])

      store = await seed([askItem({ status: 'success' })])
      expect(store.sendMessage('再加一个导出')).toBe(true)
      expect(store.state.followUps.map((f) => f.content)).toEqual(['再加一个导出'])
    } finally {
      sent.restore()
    }
  })
})
