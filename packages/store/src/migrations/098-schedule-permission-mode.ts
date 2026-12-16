import type { Migration } from './shared.ts'

export const migration098: Migration = {
  id: 98,
  name: 'schedule_permission_mode',
  /**
   * 创建任务的会话在创建时的权限模式。触发时新建的会话（每次新建会话的任务，或绑定会话已被删除）取这一模式，
   * 不取配置中的默认值：默认为完全访问时，自动审批会话中排定的任务不在完全访问的会话中执行。
   * 本列加入之前创建的任务为 NULL，触发时取配置中的默认值。
   */
  sql: /* sql */ `ALTER TABLE schedules ADD COLUMN permission_mode TEXT CHECK (permission_mode IN ('auto','full'));`,
}
