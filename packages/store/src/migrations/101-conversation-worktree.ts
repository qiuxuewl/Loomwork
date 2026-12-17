import type { Migration } from './shared.ts'

export const migration101: Migration = {
  id: 101,
  name: 'conversation_worktree',
  /**
   * 在独立 git 工作树中执行的子 agent：工作区根目录与派发时项目仓库 HEAD 的提交。两列同时写入或同时为 NULL；
   * NULL 表示以所属项目的根目录执行，已有的行均为此值。
   */
  sql: `
ALTER TABLE conversations ADD COLUMN worktree_root TEXT;
ALTER TABLE conversations ADD COLUMN worktree_base TEXT;
`,
}
