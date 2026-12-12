import type { Migration } from './shared.ts'

export const migration094: Migration = {
  id: 94,
  name: 'usage_kind_goal_check',
  /**
   * 账本的 kind 允许 `goal_check`：目标评估的花费单独记账，不计入任何轮次。
   *
   * 重建而不是 ALTER，做法同迁移 64：SQLite 无法修改 CHECK 约束，且 `kind` 被唯一索引的条件引用，不能删除该列。
   * 列顺序与当前表一致，`INSERT … SELECT *` 的列才能一一对应。
   */
  sql: `
CREATE TABLE usage_ledger_new (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('run','summary','team','classifier','media','goal_check')),
  run_id          TEXT,
  conversation_id TEXT,
  workspace_id    TEXT,
  model           TEXT NOT NULL,
  provider        TEXT NOT NULL,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  cached_tokens   INTEGER,
  cache_write_tokens INTEGER,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cost            REAL NOT NULL DEFAULT 0,
  occurred_at     INTEGER NOT NULL,
  currency        TEXT NOT NULL DEFAULT 'USD'
);
INSERT INTO usage_ledger_new SELECT * FROM usage_ledger;
DROP TABLE usage_ledger;
ALTER TABLE usage_ledger_new RENAME TO usage_ledger;
CREATE INDEX idx_usage_time ON usage_ledger(occurred_at);
CREATE INDEX idx_usage_ws ON usage_ledger(workspace_id, occurred_at);
CREATE INDEX idx_usage_model ON usage_ledger(model, occurred_at);
CREATE UNIQUE INDEX uq_usage_run ON usage_ledger(run_id) WHERE run_id IS NOT NULL AND kind = 'run';
`,
}
