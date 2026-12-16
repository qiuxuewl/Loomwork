import type { Migration } from './shared.ts'

export const migration097: Migration = {
  id: 97,
  name: 'file_checkpoint_after',
  /**
   * 文件检查点的写入后状态：`after_hash` 是文件工具在该段中最后一次成功写入的内容哈希（格式同正文库的 `content_hash`），
   * `written_at` 是该次写入的时刻。
   *
   * 撤回还原只覆盖或删除仍是模型写入内容的文件：当前内容与撤回范围内最后一次写入（按 `written_at`）不同，
   * 说明之后被用户、其他会话或命令修改过，该文件不还原。只存哈希不存正文：还原不写回这份内容，只用它判定。
   * 两列为 null 表示该段没有成功的写入，或记录早于本迁移；还原时按未记录处理，不覆盖也不删除该文件。
   */
  sql: /* sql */ `
ALTER TABLE file_checkpoints ADD COLUMN after_hash TEXT;
ALTER TABLE file_checkpoints ADD COLUMN written_at INTEGER;
`,
}
