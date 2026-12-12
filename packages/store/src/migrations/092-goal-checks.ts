import type { Migration } from './shared.ts'

export const migration092: Migration = {
  id: 92,
  name: 'goal_checks',
  /**
   * 目标评估的记录：每一轮结束之后对当前目标的一次评估，一次一行。
   *
   * 与 `goal_events` 分开：目标的状态只在评估结论改变它时才变化（已满足、不可能满足），
   * 而「未满足」的评估每轮一次，写入 `goal_events` 会使 revision 每轮递增，排队中的下一轮因此被判定为陈旧。
   *
   * 用量列记录评估请求本身的花费：它不计入被评估轮次的 usage。逐请求明细仍在 `provider_requests`
   * （`purpose='goal_check'`，挂在被评估的一轮之下）。两个外键列都建索引，级联删除依赖它们。
   */
  sql: /* sql */ `
CREATE TABLE goal_checks (
  id              TEXT PRIMARY KEY,
  goal_id         TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  run_id          TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  verdict         TEXT NOT NULL CHECK (verdict IN ('not_met','met','impossible','failed')),
  reason          TEXT NOT NULL,
  provider        TEXT NOT NULL,
  model           TEXT NOT NULL,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  cached_tokens   INTEGER,
  cost            REAL NOT NULL DEFAULT 0,
  currency        TEXT NOT NULL DEFAULT 'USD',
  created_at      INTEGER NOT NULL
);
CREATE INDEX idx_goal_checks_conv ON goal_checks(conversation_id, goal_id);
CREATE INDEX idx_goal_checks_run ON goal_checks(run_id);
`,
}
