import type { Migration } from './shared.ts'

export const migration100: Migration = {
  id: 100,
  name: 'permission_mode_plan',
  /**
   * 权限模式增加取值 `plan`（计划模式），会话行与定时任务行的 CHECK 约束随之放宽。
   *
   * SQLite 无法修改 CHECK 约束。两列都是列级约束，且没有索引与触发器引用它们，做法同迁移 93：
   * 新增一列承接取值后删除旧列并改名，不重建整张表。不要改为重建 `conversations`：账本开启外键时
   * DROP TABLE 会按 ON DELETE CASCADE 删除该会话的全部消息与轮次。
   * 定时任务的列保持可空：迁移 98 之前创建的任务为 NULL，触发时取配置中的默认值。
   */
  sql: `
ALTER TABLE conversations ADD COLUMN permission_mode_next TEXT NOT NULL DEFAULT 'auto'
  CHECK (permission_mode_next IN ('auto','full','plan'));
UPDATE conversations SET permission_mode_next = permission_mode;
ALTER TABLE conversations DROP COLUMN permission_mode;
ALTER TABLE conversations RENAME COLUMN permission_mode_next TO permission_mode;
ALTER TABLE schedules ADD COLUMN permission_mode_next TEXT
  CHECK (permission_mode_next IN ('auto','full','plan'));
UPDATE schedules SET permission_mode_next = permission_mode;
ALTER TABLE schedules DROP COLUMN permission_mode;
ALTER TABLE schedules RENAME COLUMN permission_mode_next TO permission_mode;
`,
}
