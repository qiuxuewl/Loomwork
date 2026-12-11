import type { Migration } from './shared.ts'

export const migration091: Migration = {
  id: 91,
  name: 'message_origin_goal',
  /**
   * 目标自动继续发起的一轮，消息行的 `origin` 增加取值 `goal`：该消息由服务端生成，不是用户输入，
   * 界面不把它渲染为用户气泡，待办清单沿用上一轮。表重建的理由与做法同迁移 74（SQLite 无法修改 CHECK 约束）。
   *
   * 存量行按正文前缀回填：该前缀只由服务端的目标轮次提示生成（`server/run-control.ts` 的 `goalRoundPrompt`）。
   */
  sql: `
CREATE TABLE messages_new (
  id              TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role = 'user'),
  content         TEXT NOT NULL DEFAULT '',
  attachments     TEXT,
  created_at      INTEGER NOT NULL,
  origin          TEXT CHECK (origin IN ('subagent','workflow','command','goal'))
);
INSERT INTO messages_new (id, conversation_id, role, content, attachments, created_at, origin)
  SELECT id, conversation_id, role, content, attachments, created_at,
    CASE WHEN origin IS NULL AND content LIKE '[自动继续] 本消息由系统发出%' THEN 'goal' ELSE origin END
  FROM messages;
DROP TABLE messages;
ALTER TABLE messages_new RENAME TO messages;
CREATE INDEX idx_msg_conv ON messages(conversation_id, id);
`,
}
