import type { Migration } from './shared.ts'

export const migration093: Migration = {
  id: 93,
  name: 'provider_request_purpose_goal_check',
  /**
   * 逐请求记录的用途增加 `goal_check`（一轮结束之后的目标评估请求）。
   *
   * SQLite 无法修改 CHECK 约束。该约束是列级约束，且没有索引引用该列，因此不重建整张表：
   * 新增一列承接取值后删除旧列并改名。重建 `provider_requests` 须复制全部明细，账本较大时耗时以秒计。
   */
  sql: `
ALTER TABLE provider_requests ADD COLUMN purpose_next TEXT NOT NULL DEFAULT 'turn'
  CHECK (purpose_next IN ('turn','summary','goal_check'));
UPDATE provider_requests SET purpose_next = purpose;
ALTER TABLE provider_requests DROP COLUMN purpose;
ALTER TABLE provider_requests RENAME COLUMN purpose_next TO purpose;
`,
}
