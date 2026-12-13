/**
 * 会话全文搜索。覆盖范围：迁移 96（`migrations/096-conversation-search.ts`）的表、触发器与分批补建，
 * `db.ts` 中分批迁移的打开时部分与落盘的起点（`migrateInBackground`、`migrationState`），`search/query.ts` 的查询与片段。
 */

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConversationId, RunId, WorkspaceId } from '@qywork/core'
import { ContentStore } from '../content.ts'
import { Store } from '../db.ts'
import { forkConversation } from '../fork/conversation.ts'
import {
  archiveConversation,
  createConversation,
  deleteConversation,
  setConversationTitle,
} from '../repos/conversations.ts'
import { rewindConversation } from '../repos/history-edit.ts'
import { appendMessage } from '../repos/messages.ts'
import { createRun, finishRun } from '../repos/runs.ts'
import { appendStep, appendTextToStep } from '../repos/steps.ts'
import { removeWorkspace, upsertWorkspace } from '../repos/workspaces.ts'
import { searchConversations, searchIndexState, snippetOf } from './query.ts'

function fresh() {
  const store = new Store({ path: ':memory:' })
  const ws = upsertWorkspace(store, '/tmp/search-ws', 'ws')
  return { store, ws }
}

function conversation(store: Store, workspaceId: WorkspaceId, title = '') {
  return createConversation(store, { workspaceId, provider: 'p', model: 'm', title })
}

/** 一轮：用户消息、它发起的 run、按片段流式写入的回复；`finish` 为 false 时 run 停在运行中。 */
function turn(
  store: Store,
  conversationId: ConversationId,
  workspaceId: WorkspaceId,
  question: string,
  reply: string[],
  finish = true,
) {
  const message = appendMessage(store, { conversationId, role: 'user', content: question })
  const run = createRun(store, {
    conversationId,
    workspaceId,
    provider: 'p',
    model: 'm',
    clientRequestId: crypto.randomUUID(),
    userMessageId: message.id,
    messageIdUpperBound: message.id,
    contextSnapshot: [],
  })
  const step = appendStep(store, { runId: run.id, seq: 1, kind: 'text', content: '' })
  for (const delta of reply) appendTextToStep(store, step.id, delta)
  if (finish) finishRun(store, run.id, { status: 'done', stopReason: 'completed' })
  return { message, run, step }
}

const ids = (store: Store, query: string, workspaceId?: WorkspaceId) =>
  searchConversations(store, { query, limit: 20, workspaceId: workspaceId ?? null }).map(
    (h) => h.conversationId,
  )

describe('索引与查询', () => {
  test('标题、用户消息与模型正文都能命中，返回命中位置、片段与高亮；中文与英文、大小写不敏感', () => {
    const { store, ws } = fresh()
    try {
      const a = conversation(store, ws.id, '数据库迁移方案')
      const t = turn(store, a.id, ws.id, 'How do I configure busy_timeout in SQLite?', [
        '可以通过 PRAGMA ',
        'busy_timeout 设置等待上限，',
        '单位是毫秒。',
      ])

      const [title] = searchConversations(store, { query: '迁移方案', limit: 5 })
      expect(title).toMatchObject({
        conversationId: a.id,
        title: '数据库迁移方案',
        workspace: { id: ws.id, name: 'ws' },
        kind: 'title',
        messageId: null,
        stepId: null,
        snippet: '数据库迁移方案',
        highlights: [[3, 7]],
      })

      const [message] = searchConversations(store, { query: 'sqlite CONFIGURE', limit: 5 })
      expect(message).toMatchObject({ kind: 'message', messageId: t.message.id, stepId: null })
      expect(message!.highlights.map(([s, e]) => message!.snippet.slice(s, e))).toEqual([
        'configure',
        'SQLite',
      ])

      const [reply] = searchConversations(store, { query: '等待上限', limit: 5 })
      expect(reply).toMatchObject({ kind: 'step', messageId: t.message.id, stepId: t.step.id })
      expect(reply!.snippet).toContain('等待上限')
      expect(reply!.highlights.map(([s, e]) => reply!.snippet.slice(s, e))).toEqual(['等待上限'])
    } finally {
      store.close()
    }
  })

  test('两个字的词可以查询，包括位于正文末尾的两个字；单字不查询；多个词须出现在同一条记录中', () => {
    const { store, ws } = fresh()
    try {
      const a = conversation(store, ws.id)
      turn(store, a.id, ws.id, '帮我看一下部署', ['好的，scripts 目录'])
      const b = conversation(store, ws.id)
      turn(store, b.id, ws.id, '索引怎么建', ['UI 部分不改'])

      // 「部署」只在消息末尾出现。
      expect(ids(store, '部署')).toEqual([a.id])
      expect(ids(store, 'ui')).toEqual([b.id])
      expect(ids(store, '部')).toEqual([])
      expect(ids(store, '一下 部署')).toEqual([a.id])
      // 「部署」在消息中、「scripts」在回复中：不是同一条记录。
      expect(ids(store, '部署 scripts')).toEqual([])
      expect(ids(store, '部署 索引')).toEqual([])
      // 单字的词被忽略，其余的词照常查询。
      expect(ids(store, '部 索引')).toEqual([b.id])
      expect(ids(store, '鲲鹏')).toEqual([])
    } finally {
      store.close()
    }
  })

  test('流式写入的正文在该 step 结束时进入索引：下一条 step 插入，或 run 进入终态', () => {
    const { store, ws } = fresh()
    try {
      const a = conversation(store, ws.id)
      const t = turn(store, a.id, ws.id, '问题', ['第一段回复的正文'], false)
      expect(ids(store, '第一段回复')).toEqual([])

      appendStep(store, {
        runId: t.run.id,
        seq: 2,
        kind: 'tool_action',
        toolName: 'read_file',
        payload: { kind: 'tool_call', args: { path: 'a.md' } } as never,
      })
      expect(ids(store, '第一段回复')).toEqual([a.id])

      const last = appendStep(store, { runId: t.run.id, seq: 3, kind: 'text', content: '' })
      appendTextToStep(store, last.id, '最后一段')
      appendTextToStep(store, last.id, '回复正文')
      expect(ids(store, '最后一段回复')).toEqual([])
      finishRun(store, t.run.id, { status: 'interrupted', stopReason: 'aborted' } as never)
      expect(ids(store, '最后一段回复')).toEqual([a.id])
    } finally {
      store.close()
    }
  })

  test('运行中追加的用户输入可以命中，回执与执行事实不收录；子 agent 的会话不收录', () => {
    const { store, ws } = fresh()
    try {
      const a = conversation(store, ws.id)
      const t = turn(store, a.id, ws.id, '开始', ['好的'], false)
      const injected = appendStep(store, {
        runId: t.run.id,
        seq: 2,
        kind: 'user',
        content: '顺便检查一下日志轮转',
        payload: { kind: 'user' },
      })
      appendStep(store, {
        runId: t.run.id,
        seq: 3,
        kind: 'user',
        content: '子 agent 回执：已完成压缩包校验',
        payload: { kind: 'user', origin: 'subagent' },
      })
      appendStep(store, {
        runId: t.run.id,
        seq: 4,
        kind: 'user',
        content: '执行事实：接口拒绝了图片输入',
        payload: { kind: 'user', notice: true },
      })
      appendMessage(store, {
        conversationId: a.id,
        role: 'user',
        content: '后台命令回执：构建产物已上传',
        origin: 'command',
      })
      const child = createConversation(store, {
        workspaceId: ws.id,
        provider: 'p',
        model: 'm',
        title: '子任务的标题',
        source: 'temp',
        parentConversationId: a.id,
      })
      turn(store, child.id, ws.id, '子任务正文', ['子任务的回复'])

      const [hit] = searchConversations(store, { query: '日志轮转', limit: 5 })
      expect(hit).toMatchObject({ conversationId: a.id, kind: 'step', stepId: injected.id })
      expect(hit!.messageId).toBe(t.message.id)
      expect(ids(store, '压缩包校验')).toEqual([])
      expect(ids(store, '拒绝了图片')).toEqual([])
      expect(ids(store, '构建产物')).toEqual([])
      expect(ids(store, '子任务')).toEqual([])
    } finally {
      store.close()
    }
  })

  test('删除会话、撤回、改名之后索引同步：不再命中，索引行一并删除', async () => {
    const { store, ws } = fresh()
    try {
      const a = conversation(store, ws.id, '旧的标题')
      turn(store, a.id, ws.id, '第一问：缓存命中率', ['回复一'])
      await Bun.sleep(2)
      const second = turn(store, a.id, ws.id, '第二问：连接池大小', ['回复二：连接池默认十个'])
      const b = conversation(store, ws.id, '另一条会话')
      turn(store, b.id, ws.id, '这里也有缓存命中率', ['回复三'])

      setConversationTitle(store, a.id, '新的标题')
      expect(ids(store, '旧的标题')).toEqual([])
      expect(ids(store, '新的标题')).toEqual([a.id])

      rewindConversation(store, a.id, second.message.id)
      expect(ids(store, '连接池')).toEqual([])
      expect(ids(store, '缓存命中率').sort()).toEqual([a.id, b.id].sort())

      expect(deleteConversation(store, a.id)).toBe(true)
      expect(ids(store, '缓存命中率')).toEqual([b.id])
      expect(ids(store, '新的标题')).toEqual([])
      const rows = (sql: string) =>
        store.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${sql}`).get()?.n
      // 剩下的是 b 的标题、消息与回复。
      expect(rows('search_docs')).toBe(3)
    } finally {
      store.close()
    }
  })

  test('分支复制的会话可以命中，不重复写入索引', () => {
    const { store, ws } = fresh()
    try {
      const a = conversation(store, ws.id, '原会话')
      turn(store, a.id, ws.id, '向量检索的召回率', ['召回率取决于索引参数'])
      const fork = forkConversation(store, a.id, '分支')
      expect(ids(store, '召回率').sort()).toEqual([a.id, fork.id].sort())
      const docs = store.db
        .query<{ kind: string; n: number }, [string]>(
          'SELECT kind, COUNT(*) AS n FROM search_docs WHERE conversation_id = ? GROUP BY kind ORDER BY kind',
        )
        .all(fork.id)
      expect(docs).toEqual([
        { kind: 'message', n: 1 },
        { kind: 'step', n: 1 },
        { kind: 'title', n: 1 },
      ])
    } finally {
      store.close()
    }
  })

  test('默认范围是全部项目，可按项目筛选；已归档的会话与已移除的项目不列出', () => {
    const { store, ws } = fresh()
    try {
      const other = upsertWorkspace(store, '/tmp/search-other', 'other')
      const a = conversation(store, ws.id)
      turn(store, a.id, ws.id, '证书过期了', ['重新签发'])
      const b = conversation(store, other.id)
      turn(store, b.id, other.id, '证书链不完整', ['补上中间证书'])
      const c = conversation(store, ws.id)
      turn(store, c.id, ws.id, '证书放在哪里', ['放在 certs 目录'])

      expect(ids(store, '证书').sort()).toEqual([a.id, b.id, c.id].sort())
      expect(ids(store, '证书', other.id)).toEqual([b.id])
      archiveConversation(store, c.id)
      expect(ids(store, '证书').sort()).toEqual([a.id, b.id].sort())
      removeWorkspace(store, other.id)
      expect(ids(store, '证书')).toEqual([a.id])
    } finally {
      store.close()
    }
  })

  test('每个会话只返回最相关的一处命中；会话按相关度排列，相同时较新的在前；limit 截断', async () => {
    const { store, ws } = fresh()
    try {
      // 标题恰为查询词的会话最相关（bm25 偏向短文档）。
      const exact = conversation(store, ws.id, '内存泄漏')
      const many = conversation(store, ws.id)
      turn(store, many.id, ws.id, '内存泄漏排查', [
        '内存泄漏通常来自缓存',
        '，另一处内存泄漏在监听器',
      ])
      const older = conversation(store, ws.id)
      turn(store, older.id, ws.id, '同样的正文：内存泄漏的线索', ['无'])
      await Bun.sleep(2)
      const newer = conversation(store, ws.id)
      turn(store, newer.id, ws.id, '同样的正文：内存泄漏的线索', ['无'])

      const hits = searchConversations(store, { query: '内存泄漏', limit: 10 })
      expect(hits.map((h) => h.conversationId)[0]).toBe(exact.id)
      expect(new Set(hits.map((h) => h.conversationId)).size).toBe(hits.length)
      expect(hits.findIndex((h) => h.conversationId === newer.id)).toBeLessThan(
        hits.findIndex((h) => h.conversationId === older.id),
      )
      expect(searchConversations(store, { query: '内存泄漏', limit: 2 })).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  test('片段：从第一处命中之前截取，截断处标出省略号，空白合并，不拆开代理对', () => {
    const body = `${'前'.repeat(60)}\n\n关键字  在这里${'后'.repeat(200)}`
    const { snippet, highlights } = snippetOf(body, ['关键字'])
    expect(snippet.startsWith('…')).toBe(true)
    expect(snippet.endsWith('…')).toBe(true)
    expect(snippet).toContain('关键字 在这里')
    expect(highlights.map(([s, e]) => snippet.slice(s, e))).toEqual(['关键字'])

    const emoji = snippetOf(`${'😀'.repeat(30)}目标`, ['目标'])
    expect(emoji.snippet).not.toMatch(/[\uDC00-\uDFFF]$|^…[\uDC00-\uDFFF]/)
    expect(emoji.highlights.map(([s, e]) => emoji.snippet.slice(s, e))).toEqual(['目标'])

    // 重叠的词标出较长的一个。
    const overlap = snippetOf('数据库连接', ['数据', '数据库'])
    expect(overlap.highlights.map(([s, e]) => overlap.snippet.slice(s, e))).toEqual(['数据库'])
  })

  test('完整迁移后的库中有迁移 96 的全部触发器', () => {
    const { store } = fresh()
    try {
      const names = store.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'search\\_%' ESCAPE '\\' ORDER BY name",
        )
        .all()
        .map((r) => r.name)
      expect(names).toEqual([
        'search_message_delete',
        'search_message_insert',
        'search_run_end',
        'search_step_close',
        'search_step_delete',
        'search_step_insert',
        'search_title_delete',
        'search_title_insert',
        'search_title_update',
      ])
    } finally {
      store.close()
    }
  })
})

describe('查询耗时', () => {
  /** 由固定词表与固定种子生成的中英文混合正文，结果可复现。 */
  const WORDS = [
    '数据库',
    '迁移',
    '连接',
    '超时',
    '索引',
    '会话',
    '工作区',
    '配置',
    '缓存',
    '日志',
    '部署',
    '接口',
    '权限',
    '文件',
    '目录',
    '测试',
    '构建',
    '版本',
    '模型',
    '请求',
    '的',
    '是',
    '在',
    '和',
    '了',
    'timeout',
    'config',
    'server',
    'retry',
    'cache',
    'query',
    'index',
    'error',
    'build',
    'test',
  ]
  function prose(random: () => number, words: number): string {
    let text = ''
    for (let i = 0; i < words; i++) text += WORDS[Math.floor(random() * WORDS.length)]!
    return text
  }

  test('3000 条用户消息与 6000 段回复（约 4 MB 正文，词表很小，几乎每条记录都命中）上，查询在 1 秒内返回', () => {
    const { store, ws } = fresh()
    try {
      let seed = 7
      const random = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff
        return seed / 0x7fffffff
      }
      const started = performance.now()
      store.tx(() => {
        for (let c = 0; c < 150; c++) {
          const cv = conversation(store, ws.id, prose(random, 4))
          for (let t = 0; t < 20; t++) {
            const r = turn(store, cv.id, ws.id, prose(random, 30), [prose(random, 120)], false)
            const second = appendStep(store, { runId: r.run.id, seq: 2, kind: 'text', content: '' })
            appendTextToStep(store, second.id, prose(random, 120))
            finishRun(store, r.run.id, { status: 'done', stopReason: 'completed' })
          }
        }
      })
      const built = performance.now() - started
      const docs = store.db
        .query<{ n: number }, []>('SELECT COUNT(*) AS n FROM search_docs')
        .get()?.n
      expect(docs).toBe(150 + 3000 + 6000)

      const timings: Record<string, number> = {}
      for (const query of [
        '数据库',
        'timeout',
        '迁移',
        '连接 超时',
        'retry 缓存',
        '不存在的词语',
      ]) {
        const runs: number[] = []
        for (let i = 0; i < 3; i++) {
          const t0 = performance.now()
          searchConversations(store, { query, limit: 20 })
          runs.push(performance.now() - t0)
        }
        timings[query] = Math.round(runs.sort((a, b) => a - b)[1]! * 10) / 10
      }
      const bytes = store.db
        .query<{ n: number }, []>(
          `SELECT (SELECT SUM(length(CAST(content AS BLOB))) FROM messages)
                + (SELECT SUM(length(CAST(content AS BLOB))) FROM steps) AS n`,
        )
        .get()?.n
      console.log('查询耗时（毫秒，三次的中位数）', timings, {
        records: docs,
        textMB: Math.round(((bytes ?? 0) / 1048576) * 10) / 10,
        writeMs: Math.round(built),
      })
      // 上限按并行测试时的负载放宽；单独运行时实测为 20–90 毫秒。超过上限说明查询退化为逐行扫描。
      for (const ms of Object.values(timings)) expect(ms).toBeLessThan(1000)
      expect(searchConversations(store, { query: '连接 超时', limit: 20 })).toHaveLength(20)
    } finally {
      store.close()
    }
  }, 60_000)
})

describe('存量记录的补建', () => {
  /**
   * 迁移 96 之前已有记录的账本：建库写入记录后删除迁移 96 的表、触发器与起点，
   * 与升级前只执行到之前各迁移的账本相同。
   */
  function legacyLedger(path: string, conversations: number) {
    const store = new Store({ path })
    const ws = upsertWorkspace(store, '/tmp/search-legacy', 'legacy')
    const made: { id: ConversationId; run: RunId }[] = []
    store.tx(() => {
      for (let i = 0; i < conversations; i++) {
        const cv = conversation(store, ws.id, `存量会话 ${i}`)
        // 每条回复约 2 KB，使补建分为多批（每批 64 KB）。
        const t = turn(store, cv.id, ws.id, `第 ${i} 号问题：编号${i}号`, [
          `编号${i}号的回复。`,
          '填充正文。'.repeat(140),
        ])
        made.push({ id: cv.id, run: t.run.id })
      }
    })
    for (const { name } of store.db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'search%'",
      )
      .all()) {
      store.db.run(`DROP TRIGGER ${name}`)
    }
    store.db.run('DROP TABLE search_vocab')
    store.db.run('DROP TABLE search_fts')
    store.db.run('DROP TABLE search_docs')
    store.db.run('DELETE FROM _migration_cursors WHERE id = 96')
    store.db.run('DELETE FROM _migrations WHERE id = 96')
    store.close()
    return { ws, made }
  }

  test('打开时只建表；补建分批执行，中断后从落盘的起点继续，完成后全部可搜索且每条只写入一次', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qywork-search-backfill-'))
    const path = join(dir, 'ledger.sqlite3')
    try {
      const { ws, made } = legacyLedger(path, 150)
      const content = new ContentStore(':memory:')

      let store = new Store({ path })
      // 打开时建表与触发器，不补建：存量记录尚不能命中，进度为 0。
      expect(ids(store, '存量会话')).toEqual([])
      expect(searchIndexState(store)).toEqual({ complete: false, progress: 0 })
      // 打开之后的新写入即时进入索引。
      const fresh = conversation(store, ws.id, '升级之后的新会话')
      expect(ids(store, '升级之后')).toEqual([fresh.id])

      // 先完成之前的分批迁移（它们没有待迁移的行），再执行两批迁移 96。
      const cursor = () =>
        store.db
          .query<{ after: number }, []>('SELECT after FROM _migration_cursors WHERE id = 96')
          .get()?.after
      while (cursor() === 0) store.migrateInBackground(content)
      store.migrateInBackground(content)
      const interrupted = cursor()!
      const partial = searchIndexState(store)
      expect(partial.complete).toBe(false)
      expect(partial.progress).toBeGreaterThan(0)
      expect(partial.progress).toBeLessThan(1)
      const indexedBefore = store.db
        .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM search_docs WHERE kind = 'step'")
        .get()?.n
      expect(indexedBefore).toBeGreaterThan(0)
      expect(indexedBefore).toBeLessThan(made.length)
      store.close()

      // 重启：从落盘的起点继续，不从头扫描。
      store = new Store({ path })
      expect(cursor()).toBe(interrupted)
      while (store.migrateInBackground(content)) {}
      expect(cursor()).toBeUndefined()
      expect(searchIndexState(store)).toEqual({ complete: true, progress: 1 })
      expect(store.db.query('SELECT 1 FROM _migrations WHERE id = 96').get()).toBeTruthy()

      // 每个会话的标题、消息、回复各一行；任一会话的编号都能查到。
      const count = (kind: string) =>
        store.db
          .query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM search_docs WHERE kind = ?')
          .get(kind)?.n
      expect([count('title'), count('message'), count('step')]).toEqual([
        made.length + 1,
        made.length,
        made.length,
      ])
      expect(ids(store, '存量会话', ws.id)).toHaveLength(20)
      for (const i of [0, 77, 149]) {
        expect(ids(store, `编号${i}号`)).toEqual([made[i]!.id])
      }
      store.close()
      content.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
