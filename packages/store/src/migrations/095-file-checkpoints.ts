import type { Migration } from './shared.ts'

export const migration095: Migration = {
  id: 95,
  name: 'file_checkpoints',
  /**
   * 文件检查点：文件工具在一轮的一段中首次修改一个路径之前，该路径的原内容。撤回时可据此把文件还原到撤回点之前。
   *
   * 原内容存入正文库，本表只存内容哈希；`content_hash` 为 null 表示修改之前该路径不存在。正文按哈希去重，
   * 回收的引用集合包含本列（`referencedContentHashes`）。
   *
   * 按轮次而不是按会话与用户消息存储：轮次行已记录会话与发起它的用户消息，再存一份即两份账；
   * 子 agent 的轮次属于子会话，撤回父会话时经派发关系逐层找到的是轮次。记录随轮次经外键级联删除，
   * 撤回与删除会话都不留孤儿行。
   *
   * `segment` 是记录时该轮中最近一条注入的用户输入的 seq，没有时为 0：撤回到注入点时只取该点之后的段，
   * 还原到注入那一刻的内容，而不是该轮开始时的内容。主键 (run_id, segment, path)：每段只保留首次修改之前的内容。
   * `path` 为文件工具解析后的绝对路径，与 `file_reads.path` 同一口径。
   */
  sql: /* sql */ `
CREATE TABLE file_checkpoints (
  run_id       TEXT    NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  segment      INTEGER NOT NULL,
  path         TEXT    NOT NULL,
  content_hash TEXT,
  captured_at  INTEGER NOT NULL,
  PRIMARY KEY (run_id, segment, path)
);
`,
}
