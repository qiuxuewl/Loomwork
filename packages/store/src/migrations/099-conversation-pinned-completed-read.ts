import type { Migration } from './shared.ts'

export const migration099: Migration = {
  id: 99,
  name: 'conversation_pinned_completed_read',
  /**
   * 会话列表中的三项标记：置顶、已完成、已读。均为时间戳，NULL 表示未标记。
   *
   * `read_at` 为 NULL 表示未读（「标记为未读」写入 NULL），新建会话写入创建时间。
   * 已有的行一律写入本迁移执行的时间：不写入时升级之后每条旧会话都显示为未读。
   * 不要改为写入 `updated_at`：该列在用户发送消息时更新，早于本轮结束的时间，写入它时有过轮次的旧会话同样显示为未读。
   */
  sql: `
ALTER TABLE conversations ADD COLUMN pinned_at INTEGER;
ALTER TABLE conversations ADD COLUMN completed_at INTEGER;
ALTER TABLE conversations ADD COLUMN read_at INTEGER;
`,
  apply: (db) => {
    db.query('UPDATE conversations SET read_at = ?').run(Date.now())
  },
}
