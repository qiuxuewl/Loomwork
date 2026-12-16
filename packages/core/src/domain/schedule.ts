/**
 * 定时任务的共享类型、校验与时间判定。
 *
 * 能力边界：Loomwork 没有常驻服务，sidecar 的生命周期依附于桌面端窗口（`--parent-pid`）。
 * 「每天 9:00 执行一次」在应用未运行时不触发；重新打开后已到期的任务立即执行一次，关闭期间错过的
 * 次数不逐次补充执行。界面上必须写明这一边界：显示已排期而实际不会触发的任务，比没有该功能危害更大。
 *
 * 以下函数均为纯函数，`now` 由调用方传入：仓储、HTTP 接口与模型工具共用同一份判定，
 * 各自实现会对同一任务给出两个不同的下次时刻。
 */

import type { PermissionMode } from './model.ts'

export type ScheduleKind = 'interval' | 'daily'

/**
 * 一条定时任务。只包含配置与触发游标，不包含执行结果。
 *
 * 上一次的执行结果由 `conversationId` 关联的 Run 提供（见 `ScheduleView.lastRun`）。
 * 在此另存一份 status/error 将构成独立的第二份状态：Run 落终态与任务表回写之间存在进程退出的
 * 窗口，两份状态必然不一致。
 */
export interface Schedule {
  id: string
  /** 归属工作区的绝对路径。 */
  workspaceRoot: string
  title: string
  /** 触发时作为用户消息发送的内容。 */
  prompt: string
  kind: ScheduleKind
  /** kind='interval' 专有，单位为分钟。 */
  everyMinutes?: number
  /** kind='daily' 专有，本机时区的 0–23 / 0–59。 */
  atHour?: number
  atMinute?: number
  enabled: boolean
  createdAt: number
  /** 自动触发游标：最近一次自动触发的时刻。手动试运行不更新该值。 */
  lastRunAt?: number
  /**
   * 最近一次触发所进入的会话。会话被删除后置空，游标保留。
   *
   * `newConversation` 为假时它同时是绑定会话：触发时把 `prompt` 作为一条用户消息发送到该会话，
   * 上下文在各次之间延续；该字段为空时，下一次触发新建一条会话并写回。
   */
  conversationId?: string
  /**
   * 每次触发另建一条会话，各次互不可见。
   *
   * 只在用户明确要求时置为真，不按任务内容推断。创建任务时确定，之后不再修改：修改会使
   * 同一任务的历史一部分在绑定会话中、一部分分散在其他会话中。
   */
  newConversation: boolean
  /**
   * 创建任务的会话在创建时的权限模式。触发时新建的会话取这一模式，不取配置中的默认值：
   * 取默认值时，默认为完全访问的配置下，自动审批会话中排定的任务在完全访问的会话中执行。
   * 由仓储在创建时写入，不由请求方填写；没有该字段的任务（该字段加入之前创建）取配置中的默认值。
   */
  mode?: PermissionMode
}

/**
 * 创建任务时需提供的字段。
 *
 * 不含 `workspaceRoot`：归属由调用方所在的会话决定，由请求方填写等于允许它把任务
 * 排入另一个项目。id、createdAt、enabled 由仓储生成。
 */
export interface ScheduleDraft {
  title: string
  prompt: string
  kind: ScheduleKind
  everyMinutes?: number
  atHour?: number
  atMinute?: number
  /** 见 `Schedule.newConversation`。缺省时发送到创建任务的会话。 */
  newConversation?: boolean
}

/**
 * 绑定会话中最近一条 Run 的终态投影。
 *
 * 边界：读取到的不一定是定时触发的那一轮。绑定会话同时接收用户手动发送的消息，最近一条 Run
 * 可能来自手动发送。为此新增一列「上次触发产生的 run」会形成第二份状态：Run 落终态与任务表回写
 * 之间存在进程退出的窗口。
 *
 * `runId` 为 null 表示有会话而没有 Run：认领提交之后、开始执行之前进程退出，或旧数据导入时
 * 没有可核验的历史执行。调用方须如实呈现，不得显示虚假的成功。
 */
export interface ScheduleLastRun {
  conversationId: string
  runId: string | null
  status: 'queued' | 'running' | 'done' | 'failed' | 'interrupted' | null
  errorMessage: string | null
  /** 该 Run 的创建时刻；`runId` 为 null 时为 null。 */
  startedAt: number | null
}

/** 任务及其派生读数。派生值不落盘，每次实时计算。 */
export interface ScheduleView extends Schedule {
  nextRunAt: number | null
  due: boolean
  /** null 表示没有绑定会话（会话已被删除，或旧数据从未绑定）。 */
  lastRun: ScheduleLastRun | null
}

/**
 * 最近一次执行的时刻；从未执行过时为 null。取自动触发时刻（`lastRunAt`）与绑定会话中最近一条 Run 的创建时刻中较晚的一个。
 *
 * 「立即运行」不更新触发游标，只能由 Run 判定。绑定会话中创建任务的那一轮开始于任务创建之前，不计为执行：
 * 不要去掉与 `createdAt` 的比较，否则从未执行过的任务显示为已执行，结果是创建它的那一轮的结果。
 */
export function lastExecutionAt(v: ScheduleView): number | null {
  const started = v.lastRun?.startedAt ?? null
  const run = started !== null && started > v.createdAt ? started : null
  if (v.lastRunAt === undefined) return run
  return run === null ? v.lastRunAt : Math.max(run, v.lastRunAt)
}

/**
 * 校验一条定时任务。返回问题列表，空数组表示合法。
 *
 * 与 `diagnoseConfig` 规则相同：有问题时不落盘。写入一条 `everyMinutes: 0`
 * 的任务后，调度器每个 tick 都会触发一次，不断创建会话。
 */
export function diagnoseSchedule(s: Partial<Schedule>): string[] {
  const problems: string[] = []
  if (!s.title?.trim()) problems.push('标题不能为空')
  if (!s.prompt?.trim()) problems.push('任务内容不能为空')
  if (s.kind === 'interval') {
    const m = s.everyMinutes
    // 下限 1 分钟：调度器以分钟为粒度，更短的间隔无效。
    if (typeof m !== 'number' || !Number.isFinite(m) || m < 1) {
      problems.push('间隔必须是不小于 1 的分钟数')
    }
  } else if (s.kind === 'daily') {
    const h = s.atHour
    const mi = s.atMinute
    if (typeof h !== 'number' || h < 0 || h > 23) problems.push('小时必须在 0–23 之间')
    if (typeof mi !== 'number' || mi < 0 || mi > 59) problems.push('分钟必须在 0–59 之间')
  } else {
    problems.push('未知的触发方式')
  }
  return problems
}

/**
 * 判定当前时刻是否应触发：已到达 `nextRunAt`。两者是同一份判定，分别实现时同一任务会同时被判为
 * 「已到期」与「下次在明天」。
 */
export function isDue(s: Schedule, now: number): boolean {
  const at = nextRunAt(s, now)
  return at !== null && now >= at
}

function sameLocalDay(a: number, b: number): boolean {
  const x = new Date(a)
  const y = new Date(b)
  return (
    x.getFullYear() === y.getFullYear() &&
    x.getMonth() === y.getMonth() &&
    x.getDate() === y.getDate()
  )
}

/**
 * 下次触发的时刻；无法计算时（已禁用 / 配置不合法）返回 null。已到期而尚未触发时返回到期的时刻，早于 `now`。
 *
 * 从未执行过的任务以创建时刻为基准，保存时不立即执行一轮：interval 为创建时刻加间隔，
 * daily 在当天设定时刻不晚于创建时刻时为次日。
 *
 * 关闭期间错过的执行不逐次补充：应用停止两天后再打开，当前时刻触发一次，不为错过的两次各执行一轮。
 * 因此 daily 只看 `now` 所在的一天：当天已执行过时为次日的设定时刻，否则为当天的设定时刻。
 */
export function nextRunAt(s: Schedule, now: number): number | null {
  if (!s.enabled) return null
  if (s.kind === 'interval') {
    const every = (s.everyMinutes ?? 0) * 60_000
    if (every <= 0) return null
    return (s.lastRunAt ?? s.createdAt) + every
  }
  const today = dailyAt(s, now, 0)
  const done = (s.lastRunAt !== undefined && sameLocalDay(s.lastRunAt, now)) || s.createdAt >= today
  return done ? dailyAt(s, now, 1) : today
}

/**
 * `now` 所在本地日期之后第 `days` 天的设定时刻。按本地日历计算，不要改为加 86 400 000 毫秒：
 * 跨越夏令时切换时后者与设定时刻相差一小时。
 */
function dailyAt(s: Schedule, now: number, days: number): number {
  const d = new Date(now)
  return new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate() + days,
    s.atHour ?? 0,
    s.atMinute ?? 0,
  ).getTime()
}
