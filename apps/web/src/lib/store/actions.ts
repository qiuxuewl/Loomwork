/**
 * 用户驱动的动作：切换会话、发送消息、中断、重试、切换模型、压缩、继续执行目标、运行 team，
 * 以及会话列表中的置顶、已完成、已读与恢复归档。
 *
 * 与 `events/` 的分工：`events/` 处理服务端推送的事件，本文件处理
 * 用户操作。两者都只经由 `setState` 修改同一份 store，不存在第二本账。
 */

import type {
  Attachment,
  ClientCommand,
  ConversationSummary,
  EffortLevel,
  PermissionMode,
} from '@qywork/core'
import { goalEnded } from '@qywork/core'
import { batch, createEffect, createRoot, createSignal } from 'solid-js'
import { produce } from 'solid-js/store'
import { ApiError } from '../client.ts'
import { readSession, writeSession } from '../session.ts'
import { client } from './client.ts'
import { report } from './client-log.ts'
import { pendingQuestion } from './questions.ts'
import {
  addWorkspace,
  loadServerConfig,
  type ModelOption,
  modelCatalog,
  rememberWorkspace,
  saveServerConfig,
  type WorkspaceInput,
} from './settings.ts'
import { isDesktopShell, tauriInvoke } from './shell.ts'
import { beginRoundDraft, hasRun, isRunning, prepayBusy, setState, state } from './state.ts'
import {
  setComposerSeed,
  setGoalStatusOpen,
  setOpenFile,
  setWorkspace,
  type WorkspaceInfo,
  workspace,
} from './ui.ts'
import { reloadActiveConversation } from './views/history.ts'
import { syncViews } from './views/subscription.ts'

/**
 * 获取当前项目的会话列表，并保证始终有一条活动会话。
 *
 * 最后一个分支是必需的：模型选择器（`disabled={!state.activeConversation}`）、
 * 思考强度、`sendMessage` 都以存在活动会话为前提。没有活动会话时，
 * 输入框可以输入，但无法发送，也无法选择模型；新项目与新安装的应用
 * 首次打开时即处于该状态。
 *
 * 新建空会话不产生额外开销：这是用户接下来必然执行的第一个操作，
 * 且空会话不占用额度、不发送请求。
 */
export async function loadConversations(): Promise<void> {
  const res = await client.api<{ conversations: ConversationSummary[] }>('/api/conversations')
  setState('conversations', res.conversations)
  if (state.activeConversation) return
  const pick = rememberedOr(res.conversations)
  if (pick) {
    await selectConversation(pick.id)
    return
  }
  await newConversation()
}

/**
 * 读取指定项目的会话列表，不改变当前项目与 `state.conversations`。左栏展开非当前项目时使用。
 * 路径中显式写入 `ws=`：`client.api` 不覆盖调用方写入的项目。
 */
export async function loadConversationsOf(workspaceId: string): Promise<ConversationSummary[]> {
  const res = await client.api<{ conversations: ConversationSummary[] }>(
    `/api/conversations?ws=${encodeURIComponent(workspaceId)}`,
  )
  return res.conversations
}

/**
 * 打开另一个项目中的一条会话：把它记为本页在该项目中最后查看的会话，再切换到该项目。
 * `activateWorkspace` 按该记录打开会话，不另写一条切换路径。
 */
export async function openConversationIn(
  target: { id: string; rootPath: string; name: string },
  conversationId: string,
): Promise<void> {
  writeSession(conversationKey(target.id), conversationId)
  await activateWorkspace(target)
}

/** 当前会话的记录键，按项目区分：会话 id 只在所属项目的列表中有效。 */
function conversationKey(wsId = workspace()?.id ?? ''): string {
  return `qywork.conversation:${wsId}`
}

/**
 * 当前项目要打开的会话：本页在该项目中最后查看的会话（刷新与切换项目共用这条规则）；
 * 它已被删除或归档、不在列表中时改为第一条。
 */
function rememberedOr(list: ConversationSummary[], wsId?: string): ConversationSummary | undefined {
  const saved = readSession<string>(conversationKey(wsId))
  return list.find((c) => c.id === saved) ?? list[0]
}

/** 切换的目标：列表中已知的项目，或新建、按路径打开的项目（`WorkspaceInput`）。 */
export type WorkspaceTarget = WorkspaceInput | { id: string; rootPath: string; name: string }

/** 每次切换项目递增；响应到达时序号已变说明期间又切换了项目，该响应作废。 */
let activation = 0
let selection = 0

/**
 * 把前端的当前项目换为 `info`。项目、会话列表、打开的文件、分支状态与当前会话在同一批更新中替换，
 * 面板不会在新项目下先渲染上一项目的会话。`conversationId` 为 null 时不打开任何会话。
 * 打开的文件与分支状态只在项目确实变化时清空：upsert 响应到达时以同一项目再次调用，
 * 此前用户在新项目中打开的文件不应被关闭。
 */
function switchTo(
  info: WorkspaceInfo,
  conversations: ConversationSummary[],
  conversationId: string | null,
): Promise<void> {
  return batch(() => {
    if (workspace()?.id !== info.id) {
      setOpenFile(null)
      setState('git', null)
    }
    setWorkspace(info)
    setState('conversations', conversations)
    if (conversationId) return selectConversation(conversationId)
    setState({ activeConversation: null, followUps: [], backgroundCommands: [], fileChanges: [] })
    syncViews()
    return Promise.resolve()
  })
}

/**
 * 切换到另一个项目，不重启任何进程。
 *
 * 切换项目只是更换参数，因为服务端按会话 / 按请求查找项目（`workspaceOf` 与 `?ws=`），
 * 不保存进程级的「当前根目录」。若把根目录存为进程级常量，切换项目就需要替换整个
 * sidecar：重启服务、断开 WebSocket、中断正在运行的轮次，且只有桌面端能够完成。
 *
 * 顺序不能调换：先修改活动项目，再获取数据。`client.api` 按当前活动项目
 * 拼接 `?ws=`，顺序颠倒时取回的仍是上一个项目的会话。
 *
 * 切换到列表中已知的项目时不等待 upsert 的响应：立即换为该项目，并打开本页在该项目中最后查看的会话，
 * 其历史与右侧面板的读取和 upsert 并行。经远程隧道时一次往返约 0.5–2 秒，先等 upsert 再读历史是两次串行往返。
 * upsert 响应到达后换上服务端的会话列表；最后查看的会话已不在列表中或没有记录时改为第一条，
 * 较早发出的历史请求由 `selectConversation` 取消。upsert 失败时回到切换前的项目与会话：否则界面停在
 * 会话列表为空的新项目上，且点击当前项目只会收起列表，没有重试的入口。
 * 新建与按路径打开的项目没有 id，只能在 upsert 之后切换。
 *
 * 等待期间又切换到其他项目时，本次的响应不再写入（`activation`），较早的响应不覆盖较晚的选择。
 *
 * 打开的文件同样须清空，理由相同：它是上一个项目中的相对路径。保留时新项目中
 * 通常没有该文件，面板会显示无法取得内容的空白区域，而旁边的文件树已属于新项目。
 * 面板中「展开了哪些目录 / 选中了哪一行 / 正在查看哪个 diff」不在此处清除：
 * 它们是面板的局部状态，由 `SidePanel` 按项目 id 整体重新挂载处理（见该处注释）。
 *
 * 可多开的页面不在此处关闭。它们按项目分别记录（`ui.ts` 的 `panels`），切换项目只是
 * 换用另一个键读取：终端中的命令继续运行，浏览器页面保持不变，切回后仍是原状态。
 */
export async function activateWorkspace(target: WorkspaceTarget): Promise<void> {
  const seq = ++activation
  const started = Date.now()
  const previous = workspace()
  const previousConversations = state.conversations
  const previousActive = state.activeConversation
  if ('id' in target) {
    const saved = readSession<string>(conversationKey(target.id)) ?? null
    void switchTo({ id: target.id, root: target.rootPath, name: target.name }, [], saved)
  }
  // 新建与切换共用这一次 upsert；服务端同时保证至少有一条用户会话并返回完整列表。
  let result: Awaited<ReturnType<typeof addWorkspace>>
  try {
    result = await addWorkspace('id' in target ? { path: target.rootPath } : target)
  } catch (e) {
    if (seq === activation && 'id' in target && previous) {
      void switchTo(previous, previousConversations, previousActive)
    }
    throw e
  }
  if (seq !== activation) return
  const { workspace: ws, conversations } = result
  const info = { id: ws.id, root: ws.rootPath, name: ws.name }
  // 记录键按响应中的项目读取：新建项目在此之前没有 id。
  const pick = rememberedOr(conversations, ws.id)
  if (!pick) throw new Error('工作区没有可用会话')
  await switchTo(info, conversations, pick.id)
  const ms = Date.now() - started
  if (ms >= 1000) report('info', '切换工作区', { ms, conversations: conversations.length })
  // 桌面端记录最后打开的目录，下次启动时据此回到该项目。
  // 落盘失败不阻断切换：只影响下次启动的默认项目。
  if (isDesktopShell()) await rememberWorkspace(ws.rootPath).catch(() => {})
}

/**
 * 切换到另一条会话。
 *
 * 此处不丢弃流式缓冲：缓冲按会话区分（`events/pace.ts` 的缓冲键），离开的会话的积压只写入它自己的视图，
 * 视图已移除时不写入；右侧子会话页的积压照常输出。新会话的积压由 `reloadActiveConversation` 在发出请求之前丢弃。
 *
 * 获取失败时必须有终态：写入该会话的 `error`。调用点写的是 `void selectConversation(id)`，
 * 其中任何一次 `client.api` 抛错都会成为 unhandled rejection：视图表刚建立且为空、
 * 正文未加载，界面停留在空会话上且没有任何提示。
 */
export async function selectConversation(id: string): Promise<void> {
  /*
   * 打开列表中显示为未读的会话时记为已读。位于下方提前返回之前：切换项目时会话先按本页的记录打开，此时列表为空；
   * 服务端的列表随后到达并再次打开同一会话（`activateWorkspace`），第二次打开据列表中的未读状态记为已读。
   */
  if (state.conversations.find((c) => c.id === id)?.unread) noteRead(id)
  const current = state.views[id]
  if (state.activeConversation === id && current && current.history.loading !== 'unloaded') return
  selection++
  // 队列、后台命令与上一次操作的回执只属于当前会话；切换时立即移除，不能等历史请求返回后再替换。
  setState({
    activeConversation: id,
    followUps: [],
    backgroundCommands: [],
    fileChanges: [],
    notice: null,
  })
  writeSession(conversationKey(), id)
  // 在此处显式建立视图表并订阅，不等待 effect 执行：下方紧接着 await，
  // 重新获取的结果要写入该会话的视图表，视图表尚未建立时正文无处写入。
  syncViews()
  try {
    await reloadActiveConversation()
  } catch (e) {
    setState('views', id, 'error', {
      code: 'internal_error',
      message: `无法打开会话：${e instanceof Error ? e.message : String(e)}`,
    })
  }
}

/**
 * 切换到当前项目中的一条会话。列表中没有该会话时先向服务端读取它：已归档的会话不在列表中，按 id 仍可打开；
 * 已删除时抛出服务端给出的原因，当前会话不变。不要省略读取直接调用 `selectConversation`：它先切换再加载，
 * 会话已删除时界面停在一条只有加载错误的会话上。
 */
export async function openConversation(id: string): Promise<void> {
  if (!state.conversations.some((c) => c.id === id)) {
    await client.api(`/api/conversations/${encodeURIComponent(id)}`)
  }
  await selectConversation(id)
}

/**
 * 发出一条由用户操作触发的指令。
 *
 * `notice` 是上一次操作的回执，新的操作开始时清除：不清除时，被拒绝的操作之后执行成功（例如运行结束后再次压缩），
 * 拒绝原因仍留在会话流末尾。本次指令被拒绝时由 `applyRejected` 写入新的回执。
 */
function command(cmd: ClientCommand): boolean {
  setState('notice', null)
  return client.send(cmd)
}

/**
 * 停止当前会话正在执行的全部任务。
 *
 * 按会话寻址：会话中运行的不只有 run，而界面上的停止按钮只有一个。
 */
export function interrupt(): void {
  const id = state.activeConversation
  if (!id) return
  command({ type: 'conversation.interrupt', conversationId: id as never })
}

/**
 * 设定目标（`/goal <条件>`），或改写当前目标。这是设定目标的唯一入口。返回指令是否已发出：
 * 连接断开时为 false，输入区据此保留草稿。
 *
 * 不在此处判定「已有目标」与条件长度：这是账本的规则，被拒绝时服务端回复原因；
 * 前端复制一份判定会形成两处可能不一致的规则。
 */
export function setGoal(objective: string): boolean {
  const id = state.activeConversation
  const text = objective.trim()
  if (!id || !text) return false
  return command({ type: 'goal.set', conversationId: id as never, objective: text })
}

/** 清除当前目标（`/goal clear` 及其别名）。返回指令是否已发出，含义同 `setGoal`。 */
export function clearGoal(): boolean {
  const id = state.activeConversation
  if (!id) return false
  return command({ type: 'goal.clear', conversationId: id as never })
}

/** 查看当前目标（不带参数的 `/goal`）：有目标时展开目标栏上的状态卡片，没有时提示。 */
export function showGoalStatus(): boolean {
  const goal = state.goal
  if (!goal || goalEnded(goal.status)) {
    setState('notice', { reason: 'no_goal', message: '该会话没有目标' })
    return true
  }
  setGoalStatusOpen(true)
  return true
}

/**
 * 让已停止的目标继续自动执行。
 *
 * 它不只是把状态改回 `active`，而是重新启用逐轮自动继续本身。
 * 服务端的自动继续标记保存在进程内存中，不写入磁盘（`server/runs.ts` 的 `GoalArm`），
 * 因此进程重启、会话恢复之后目标仍在账本中，却不会自动开始下一轮；此时该按钮与在该会话中
 * 发送消息是恢复循环的两种操作。
 *
 * 停止不在此处：开始执行后停止目标即中断当前轮次（`interrupt`），run 结束时服务端
 * 会把目标置回 `paused` 并解除标记。另设一条「暂停目标」指令等于为同一操作
 * 提供第二个入口。
 */
export function resumeGoal(): void {
  const id = state.activeConversation
  // 运行中服务端会返回 conflict，前端此处的判断只用于避免无效点击。
  if (!id || isRunning()) return
  command({ type: 'goal.resume', conversationId: id as never })
}

/**
 * 切换当前会话的模型。
 *
 * 只发送指令，不修改本地状态：等服务端广播 `conversation.updated` 后再更新。
 * 此处不能做乐观更新：切换可能失败（会话已删除），而模型显示错误会直接
 * 导致费用估算与能力预期都不一致。
 */
export function setModel(provider: string, model: string): void {
  const id = state.activeConversation
  if (!id) return
  command({ type: 'conversation.setModel', conversationId: id as never, provider, model })
}

/** 切换当前会话的权限模式。与 `setModel` 相同，等服务端广播 `conversation.updated` 后再更新显示。 */
export function setMode(mode: PermissionMode): void {
  const id = state.activeConversation
  if (!id) return
  command({ type: 'conversation.setMode', conversationId: id as never, mode })
}

/**
 * 切换当前模型的思考强度。
 *
 * 写入「接口 × 模型」对应的配置项，经由 `/api/config` 这条已有的写入路径：配置的
 * 真源是 config.json，不新增接口。档位不是全局单一值：本仓库同时接入多家
 * 模型，可用档位从 0 档到 5 档不等（Claude 五档、DeepSeek 三档，也有模型没有档位），
 * 且 Agent Team 的每个角色各自使用一个模型，全局单一值必然与部分模型不匹配。
 *
 * 只负责落盘。界面上的对应行由调用方就地更新：模型目录的 signal 位于选择器组件中，
 * 从此处修改它需要反向依赖组件，会形成循环依赖。
 *
 * 写入带读取时的版本号，服务端以 409 拒绝期间被其他写入方修改过的配置时，按最新配置重放。不带版本号时，
 * 读取与写入之间的云端型号同步或登录会被这次整份写回覆盖。
 */
export async function setEffort(
  provider: string,
  model: string,
  effort: EffortLevel,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const payload = await loadServerConfig()
    const owner = payload.config.providers[provider]
    if (!owner) return
    const entry = { ...owner.models[model], effort }
    try {
      await saveServerConfig(
        {
          ...payload.config,
          providers: {
            ...payload.config.providers,
            [provider]: { ...owner, models: { ...owner.models, [model]: entry } },
          },
        },
        payload.version,
      )
      return
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409) || attempt >= 5) throw e
    }
  }
}

/**
 * 手动压缩当前会话上下文。
 *
 * 与「发送前检查触发的自动压缩」并列的第二个触发点，但压缩本身只有一份实现：
 * 两者都调用 `RuntimeCompaction.run()`，此处经由 `conversation.compact` 指令
 * （`server/run-control.ts`）。用户在长会话中主动触发，是为了在下一轮之前先
 * 释放上下文空间，而不是等待占用接近阈值。
 *
 * 自动压缩在发送前按占用检查（见 `agent/loop/compact.ts`）；provider 的容量拒绝不触发压缩，
 * 只如实报错。
 *
 * 结果通过 compaction 事件返回（done 与 failed 都会返回）；接口、模型或压缩比例的配置不合法时没有发生压缩，
 * 经 run.error 返回。因此此处不做乐观更新。
 *
 * 不要按 `isRunning()` 提前返回：忙态包含运行中的子 agent，而服务端只在有一轮运行时拒绝压缩（`runs.reserve`），
 * 并以 `command.rejected` 显示原因。按忙态返回时，等待子任务期间的压缩既不执行也没有任何提示。
 * 返回指令是否已发出，含义同 `setGoal`。
 */
export function compactContext(): boolean {
  const id = state.activeConversation
  if (!id) return false
  return command({ type: 'conversation.compact', conversationId: id as never })
}

export interface TeamRoleRow {
  id: string
  name: string
  description: string
  /** 未填写时使用当前会话的模型。 */
  model?: string
}

export interface TeamInfo {
  roles: TeamRoleRow[]
  error: string | null
}

export function loadTeam(): Promise<TeamInfo> {
  return client.api<TeamInfo>('/api/team')
}

/** 本机已安装的外部 agent CLI。只读：数据来自探测，没有对应的写接口。 */
export interface CliAgentRow {
  id: string
  vendor: string
  path: string
  connected: boolean
}
export function loadTeamClis(): Promise<{ agents: CliAgentRow[] }> {
  return client.api<{ agents: CliAgentRow[] }>('/api/team/cli')
}

/**
 * 当前会话使用的「接口 × 模型」。会话不存在时返回 null，不编造默认值。
 *
 * 会话没有记录模型（创建时尚未配置模型）时取配置的默认值，与服务端发送时的优先顺序相同
 * （会话当前 > 配置默认），否则选择器显示「选择模型」，而发送实际使用默认模型。
 *
 * 两项一起返回。只返回模型名时，若两个接口配置了同一个 id，选择器会高亮
 * 两项，而用户实际切换到的只有一项。
 */
export function activeModel(): { provider: string; model: string } | null {
  const id = state.activeConversation
  if (!id) return null
  const conv = state.conversations.find((c) => c.id === id)
  if (!conv) return null
  if (!conv.model) return modelCatalog()?.active ?? { provider: conv.provider, model: conv.model }
  return { provider: conv.provider, model: conv.model }
}

/** 当前会话的权限模式。会话不存在时返回 null。 */
export function activeMode(): PermissionMode | null {
  const id = state.activeConversation
  return (id && state.conversations.find((c) => c.id === id)?.mode) || null
}

/**
 * 当前「接口 × 模型」在目录中对应的行。
 *
 * 逐模型不同的能力（思考档位、是否接受图片）一律从该行读取。分两处各自解析
 * 必然出现「档位来自 A 模型、图片入口按 B 模型判定」的情况，而用户随时可能切换模型。
 */
export function activeModelRow(): ModelOption | null {
  const c = modelCatalog()
  const ref = activeModel()
  if (!c || !ref) return null
  const owner = c.providers.find((p) => p.name === ref.provider)
  return owner?.models.find((m) => m.id === ref.model) ?? null
}

/** 重命名。空标题的校验只在服务端进行（返回 422 且不落盘），两端各写一份必然出现不一致。 */
export async function renameConversation(id: string, title: string): Promise<void> {
  const { conversation } = await client.api<{ conversation: ConversationSummary }>(
    `/api/conversations/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: JSON.stringify({ title }) },
  )
  setState(
    produce((s) => {
      const conv = s.conversations.find((c) => c.id === id)
      if (conv) conv.title = conversation.title
    }),
  )
}

/** 归档：只从列表中移除，服务端不删除任何数据。 */
export async function archiveConversation(id: string): Promise<void> {
  await client.api(`/api/conversations/${encodeURIComponent(id)}/archive`, { method: 'POST' })
  await dropConversation(id)
}

/** 读取项目中已归档的会话。路径中显式写入 `ws=`，理由同 `loadConversationsOf`。 */
export async function loadArchivedConversations(
  workspaceId: string,
): Promise<ConversationSummary[]> {
  const res = await client.api<{ conversations: ConversationSummary[] }>(
    `/api/conversations?ws=${encodeURIComponent(workspaceId)}&archived=1`,
  )
  return res.conversations
}

/** 恢复一条已归档的会话。由调用方重新读取所属项目的列表：恢复后的位置由服务端的排序决定。 */
export async function unarchiveConversation(id: string): Promise<void> {
  await client.api(`/api/conversations/${encodeURIComponent(id)}/unarchive`, { method: 'POST' })
}

/** 三项标记的接口路径段 → 请求体中的键。 */
const MARK_KEYS = { pin: 'pinned', complete: 'completed', read: 'read' } as const

/**
 * 写入一项标记，并以服务端返回的一行替换列表中的同一条会话。该会话不在当前项目的列表中时不写入列表：
 * 其他项目的列表由侧栏在操作之后重新读取。
 */
async function mark(id: string, kind: keyof typeof MARK_KEYS, on: boolean): Promise<void> {
  const { conversation } = await client.api<{ conversation: ConversationSummary }>(
    `/api/conversations/${encodeURIComponent(id)}/${kind}`,
    { method: 'POST', body: JSON.stringify({ [MARK_KEYS[kind]]: on }) },
  )
  setState('conversations', (c) => c.id === id, conversation)
}

/** 置顶 / 取消置顶。顺序只由服务端决定（`listConversations`），完成后重新读取当前项目的列表。 */
export async function pinConversation(id: string, pinned: boolean): Promise<void> {
  await mark(id, 'pin', pinned)
  if (state.conversations.some((c) => c.id === id)) await loadConversations()
}

export function completeConversation(id: string, completed: boolean): Promise<void> {
  return mark(id, 'complete', completed)
}

/** 「标记为未读」。记为已读由界面在打开会话与当前会话的一轮结束时进行（`noteRead`）。 */
export function markConversationUnread(id: string): Promise<void> {
  return mark(id, 'read', false)
}

/**
 * 记为已读：打开一条会话、当前会话的一轮结束时调用。失败只写入客户端日志：该行保持服务端上一次给出的状态，
 * 下一次打开或下一轮结束时再次写入。
 */
export function noteRead(id: string): void {
  mark(id, 'read', true).catch((e: unknown) =>
    report('warn', '会话未能记为已读', {
      conversationId: id,
      error: e instanceof Error ? e.message : String(e),
    }),
  )
}

/**
 * 重新读取当前项目列表中的一行。其他会话的轮次结束（未读）与其他客户端的操作不经事件写入本端的列表，
 * 该会话的忙闲变为空闲时据此更新。当前会话不读取：它的一轮结束时由 `noteRead` 写入，
 * 两个请求同时进行时，较早读取的未读状态可能后到达并覆盖已读。失败只写入客户端日志，该行保持原状态。
 */
export function refreshConversationRow(id: string): void {
  if (id === state.activeConversation || !state.conversations.some((c) => c.id === id)) return
  client
    .api<{ conversation: ConversationSummary }>(`/api/conversations/${encodeURIComponent(id)}`)
    .then(({ conversation }) => setState('conversations', (c) => c.id === id, conversation))
    .catch((e: unknown) =>
      report('warn', '会话列表未能更新', {
        conversationId: id,
        error: e instanceof Error ? e.message : String(e),
      }),
    )
}

/**
 * 把当前会话导出为排障 JSON。
 *
 * 内容由服务端从消息、run、step 与逐请求账本实时读取；此处不读取 `transcript()` 再拼出一份
 * 已分页、已折叠的界面副本。桌面端交给系统保存对话框，浏览器与手机使用原生下载。
 */
export async function exportActiveConversation(): Promise<'saved' | 'cancelled'> {
  const id = state.activeConversation
  if (!id) return 'cancelled'

  const path = `/api/conversations/${encodeURIComponent(id)}/export`
  const response = await client.raw(path)
  if (!response.ok) {
    throw new ApiError(response.status, path, await response.text().catch(() => ''))
  }

  const contents = await response.text()
  const fileName = `qywork-session-${id}.json`
  if (isDesktopShell()) {
    try {
      const saved = await tauriInvoke<string | null>('save_session_export', { fileName, contents })
      return saved ? 'saved' : 'cancelled'
    } catch (error) {
      // Tauri 移动端外壳没有可写的普通文件路径，回退到同一个 Web 下载流程；桌面端写入失败时如实抛出。
      if (!String(error).includes('移动端请使用浏览器下载')) throw error
    }
  }

  const url = URL.createObjectURL(new Blob([contents], { type: 'application/json;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
  return 'saved'
}

/** 删除运行中的会话时等待其停止的上限。到期仍未停止时照常发出删除，由服务端以 409 拒绝并说明原因。 */
const STOP_BEFORE_DELETE_MS = 15_000

/** 进行中的删除，按会话 id。 */
const deleting = new Map<string, Promise<string | null>>()

/**
 * 删除：服务端执行硬删除，消息、run、步骤一并删除。
 *
 * 会话正在执行（含运行中的子 agent）时先停止，等忙态解除后再删除：服务端拒绝删除忙碌的会话，
 * 不先停止时用户须先手动停止、等待其结束再删除。停止经由与输入区「停止」相同的指令。
 * 等待期间再次删除同一会话时返回同一次删除的结果，不发出第二次请求：第二次请求在第一次之后到达，返回 404。
 *
 * 返回值是回收失败的提示，不是删除失败：此时会话已不在账本中。
 * 两者合并为一个异常时界面显示「删除失败」，再次删除返回 404。
 */
export function deleteConversation(id: string): Promise<string | null> {
  const pending = deleting.get(id)
  if (pending) return pending
  const task = removeConversation(id).finally(() => deleting.delete(id))
  deleting.set(id, task)
  return task
}

async function removeConversation(id: string): Promise<string | null> {
  // 停止指令未能发出（连接已断开）时不等待：忙态不会解除，等待只会推迟删除的结果。
  if (
    state.busyConversations.includes(id) &&
    client.send({ type: 'conversation.interrupt', conversationId: id as never })
  ) {
    await idleOf(id, STOP_BEFORE_DELETE_MS)
  }
  const res = await client.api<{ reclaimError?: string }>(
    `/api/conversations/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  )
  await dropConversation(id)
  return res.reclaimError ?? null
}

/** 等待该会话的忙态解除，最长 `ms` 毫秒。忙态的唯一来源是 `state.busyConversations`。 */
function idleOf(id: string, ms: number): Promise<void> {
  return new Promise((resolve) => {
    createRoot((dispose) => {
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        // 在 effect 执行完毕之后释放：在自身的 effect 中同步释放根节点会中断本次更新。
        queueMicrotask(dispose)
        resolve()
      }
      const timer = setTimeout(finish, ms)
      createEffect(() => {
        if (!state.busyConversations.includes(id)) finish()
      })
    })
  })
}

/**
 * 从列表中移除一条会话，并保证仍有一条活动会话。
 *
 * 移除的正是当前会话时，必须先把 `activeConversation` 置空再重新获取：
 * `loadConversations` 发现存在活动会话时直接返回，不置空会使界面停留在
 * 已不存在的会话上，之后每个请求都返回 404。
 */
export async function dropConversation(id: string): Promise<void> {
  const wasActive = state.activeConversation === id
  setState('conversations', (list) => list.filter((c) => c.id !== id))
  if (!wasActive) return
  setState({ activeConversation: null, followUps: [], backgroundCommands: [], fileChanges: [] })
  syncViews()
  await loadConversations()
}

export async function newConversation(): Promise<void> {
  const { conversation } = await client.api<{ conversation: ConversationSummary }>(
    '/api/conversations',
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  )
  setState('conversations', (c) => [conversation, ...c])
  await selectConversation(conversation.id)
}

const [openingFork, setOpeningFork] = createSignal<string | null>(null)

/** 分支历史加载期间仍可编辑草稿，不能先于命令参数提交另一条消息。 */
export function awaitingForkMessage(): boolean {
  return openingFork() !== null && openingFork() === state.activeConversation
}

/** 返回已创建但未发送首条消息的分支 id，供输入区保存草稿。 */
export async function forkConversation(title: string): Promise<string | null> {
  const source = state.activeConversation
  if (!source || !title.trim()) throw new Error('请选择会话并填写新对话内容')
  const ws = workspace()?.id
  const project = activation
  const from = selection
  const { conversation } = await client.api<{ conversation: ConversationSummary }>(
    `/api/conversations/${encodeURIComponent(source)}/fork`,
    { method: 'POST', body: JSON.stringify({ title }) },
  )
  const id = conversation?.id
  if (!id || id === source) throw new Error('未返回新的会话标识')
  if (workspace()?.id === ws && !state.conversations.some((c) => c.id === id)) {
    setState('conversations', (list) => [conversation, ...list])
  }
  const current = (expected: string, revision: number) =>
    workspace()?.id === ws &&
    activation === project &&
    selection === revision &&
    state.activeConversation === expected
  if (current(source, from)) {
    setOpeningFork(id)
    try {
      const opening = selectConversation(id)
      const target = selection
      await opening
      // 会话切出后再切回同一 id 也是另一次选择。核对后同步发送，不经过命令解析。
      if (current(id, target)) {
        const view = state.views[id]
        if (!view || view.history.loading || view.history.error || view.error) return id
        if (!checkMessageModel()) return id
        return sendMessage(title) ? null : id
      }
    } catch (e) {
      setState('notice', {
        reason: 'fork_message_failed',
        message: `分支首条消息未发送：${e instanceof Error ? e.message : String(e)}`,
      })
      return id
    } finally {
      setOpeningFork((pending) => (pending === id ? null : pending))
    }
  }
  setState('notice', {
    reason: 'fork_selection_changed',
    message: '会话已切换，首条消息已保留在分支草稿中',
  })
  return id
}

/** 模型目录尚未加载时由服务端判定；已知没有模型时保留待发送内容。 */
export function checkMessageModel(): boolean {
  if (activeModel()?.model || modelCatalog() === null) return true
  setState('notice', { message: '未配置模型', reason: 'no_model' })
  return false
}

/**
 * 发起一轮的用户消息：账本 `messages` 表中的一行，id 以 `ms_` 开头。只有它可以作为分叉的位置：分叉复制整轮，
 * 不在一轮的中间截断。尚未得到服务端确认的消息使用本机生成的 id，不是任何位置。
 */
export function isTurnMessage(id: string): boolean {
  return id.startsWith('ms_')
}

/**
 * 可以撤回到的用户输入：发起一轮的消息，或运行中注入当前轮次的输入（会话流中的用户气泡，id 是步骤 id，以 `st_` 开头；
 * 回执与执行事实不显示为用户气泡）。撤回到注入的输入时，服务端在该处截断这一轮。
 */
export function isRewindPoint(id: string): boolean {
  return isTurnMessage(id) || id.startsWith('st_')
}

/**
 * 等待确认的撤回：消息 id 与撤回时可还原的文件数，没有时为 null。确认框由会话流渲染在各行之外：各行带有
 * `content-visibility`，行内固定定位的浮层以该行为包含块并被裁切。
 */
export const [pendingRewind, setPendingRewind] = createSignal<{
  id: string
  files: number
} | null>(null)

/**
 * 打开撤回的确认框：先向服务端取得可还原的文件数，再打开。不要先打开、取得后再补上「还原文件」一项：
 * 确认框绘制之后尺寸不得变化（按钮位置随之移动）。
 */
export async function requestRewind(messageId: string): Promise<void> {
  const id = state.activeConversation
  if (!id) return
  try {
    const { files } = await client.api<{ files: number }>(
      `/api/conversations/${encodeURIComponent(id)}/rewind?messageId=${encodeURIComponent(messageId)}`,
    )
    if (state.activeConversation === id) setPendingRewind({ id: messageId, files })
  } catch (e) {
    reportEditFailure(id, '撤回', e)
  }
}

/** 撤回时还原文件的结果，写入可关闭的提示。 */
function reportRestore(files: {
  restored: number
  failed: { path: string; reason: string }[]
}): void {
  const failed = files.failed.map((f) => `${f.path}（${f.reason}）`).join('、')
  setState('notice', {
    reason: 'rewind_files',
    message: files.failed.length
      ? `已还原 ${files.restored} 个文件，${files.failed.length} 个未还原：${failed}`
      : `已还原 ${files.restored} 个文件`,
  })
}

/**
 * 撤回或分叉失败时写入发起操作的会话的错误，与打开会话失败的显示位置相同。
 * 请求期间已切换离开时该会话的视图已移除，不写入：切回时重新读取的即为服务端的实际状态。
 */
function reportEditFailure(id: string, action: string, error: unknown): void {
  setState(
    produce((s) => {
      const v = s.views[id]
      if (!v) return
      v.error = {
        code: 'internal_error',
        message: `${action}失败：${error instanceof ApiError ? error.message : error instanceof Error ? error.message : String(error)}`,
      }
    }),
  )
}

/**
 * 撤回到一条用户消息之前：服务端删除该消息与其后的全部记录，被撤回的正文与附件放回该会话的输入框。
 *
 * 请求返回时用户可能已切换到另一条会话：放回的内容写入发起撤回的会话的草稿，不写入当前会话；
 * 该会话的视图已移除，切回时重新读取，此处不再读取。
 * 重新读取之前先清空视图中的条目：历史加载按 id 合并已有条目，不清空时被撤回的条目仍留在会话流中。
 *
 * `restoreFiles` 时服务端同时把文件还原到该消息之前，结果写入提示；请求期间已切换会话时同样写入，还原已经发生。
 */
export async function rewindTo(messageId: string, restoreFiles = false): Promise<void> {
  const id = state.activeConversation
  if (!id) return
  let res: {
    message: { content: string; attachments?: Attachment[] }
    files?: { restored: number; failed: { path: string; reason: string }[] }
  }
  try {
    res = await client.api(`/api/conversations/${encodeURIComponent(id)}/rewind`, {
      method: 'POST',
      body: JSON.stringify(restoreFiles ? { messageId, restoreFiles } : { messageId }),
    })
  } catch (e) {
    reportEditFailure(id, '撤回', e)
    return
  }
  if (res.files) reportRestore(res.files)
  setComposerSeed({
    conversationId: id,
    text: res.message.content,
    attachments: res.message.attachments ?? [],
  })
  if (state.activeConversation !== id) return
  setState('views', id, 'transcript', [])
  await reloadActiveConversation()
}

/** 截至一条用户消息分叉：服务端复制到一条新会话，随后切换到它。原会话不变。 */
export async function forkAt(messageId: string): Promise<void> {
  const id = state.activeConversation
  if (!id) return
  try {
    const { conversation } = await client.api<{ conversation: ConversationSummary }>(
      `/api/conversations/${encodeURIComponent(id)}/fork`,
      { method: 'POST', body: JSON.stringify({ messageId }) },
    )
    // 服务端同时广播了 `conversation.created`，该事件先到达时列表中已有这条会话。
    setState('conversations', (list) =>
      list.some((c) => c.id === conversation.id) ? list : [conversation, ...list],
    )
    await selectConversation(conversation.id)
  } catch (e) {
    reportEditFailure(id, '分叉', e)
  }
}

/**
 * `message.send` 的幂等键。不要改用 `crypto.randomUUID()`：它只在安全来源（HTTPS 与 localhost）中存在，
 * 手机经 `http://192.168.x.x` 打开页面时为 undefined，发送随即抛出异常。
 */
function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 发送一条消息。有 run 正在运行时不拒绝，而是加入队列，去向由 `steer` 决定。
 *
 * `steer` 由调用方提供：Enter 使用默认值，Ctrl+Enter 使用相反值（`Composer.tsx`）。
 * 没有 run 运行时该参数无意义，两种取值都会立即开始一轮。
 */
export function sendMessage(content: string, attachments?: Attachment[], steer = false): boolean {
  const id = state.activeConversation
  // 只有附件没有文字也是有效消息：用户可能只要求模型查看图片，
  // 不应要求额外输入文字。
  if (!id || (!content.trim() && !attachments?.length)) return false
  const requestId = newRequestId()
  if (
    !command({
      type: 'message.send',
      clientRequestId: requestId,
      conversationId: id as never,
      content,
      ...(attachments?.length ? { attachments } : {}),
      ...(steer ? { steer: true } : {}),
    })
  )
    return false
  const queued = hasRun()
  // 本轮在等待问题的回答时，服务端把这条消息作为回答（`message.send`），回答随 `tool.finished` 显示在问题卡片中，
  // 不乐观呈现：它既不进入队列，也不开始新一轮。服务端判定已不在等待时照常排队或开始一轮，由其事件呈现。
  const answering = pendingQuestion(id) !== null
  setState(
    produce((s) => {
      const v = s.views[id]
      /*
       * 乐观呈现，不等待服务端回执。忙碌与空闲两种状态写入不同位置：
       * 空闲时该消息是下一轮的开头，进入会话流；忙碌时它在队列中，进入卡片区。
       * 若都插入会话流，会话流中会出现一段尚未发生的对话。
       *
       * 卡片与会话流条目的 id 都取自 `clientRequestId`，与服务端队列条目同源：
       * 随后的快照整体覆盖时同一条目不会重复出现，服务端已排入队列的消息由快照移出会话流。
       */
      const message = {
        id: requestId,
        content,
        ...(attachments?.length ? { attachments } : {}),
        steer,
      }
      if (!answering) {
        if (queued) s.followUps.push(message)
        else beginRoundDraft(s, id, message)
      }
      if (v) v.error = null
    }),
  )
  /*
   * 乐观置忙：用户按下回车后，左栏对应行与输入框立即进入执行状态，不等待服务端回执。
   *
   * 写入的是同一张表，而不是为当前会话另记一个布尔值：服务端占位成功后会用
   * `conversation.busy` 覆盖同一项。携带 `requestId` 是为了在该指令被拒时
   * 撤销此次预置（`applyRejected`）：被拒的指令服务端从未置忙，不会有忙闲事件到达。
   */
  prepayBusy(id, requestId)
  return true
}

/**
 * 修改一条排队中的跟进消息的去向；会话已空闲时，服务端将其按「立即发送」处理。
 *
 * 两种状态由服务端在同一个同步块中裁决，客户端不预先判断：客户端持有的忙闲状态是
 * 上一次事件留下的值，用户点击时可能已不成立。
 */
export function steerFollowUp(id: string, steer: boolean): void {
  const conversationId = state.activeConversation
  if (!conversationId) return
  command({ type: 'followup.steer', conversationId: conversationId as never, id, steer })
}

/** 删除一条排队中的跟进消息。删除后既不注入也不发送。 */
export function dropFollowUp(id: string): void {
  const conversationId = state.activeConversation
  if (!conversationId) return
  command({ type: 'followup.drop', conversationId: conversationId as never, id })
}

/**
 * 停止当前会话的一条后台命令。该行由服务端的 `commands.changed` 移除，此处不预先移除：
 * 停止被拒绝（命令已结束）时，行的去留同样以服务端快照为准。
 */
export function stopBackgroundCommand(id: string): void {
  const conversationId = state.activeConversation
  if (!conversationId) return
  command({ type: 'command.stop', conversationId: conversationId as never, id })
}

/** 停止当前会话的一个子 agent。运行状态以服务端的忙态为准，此处不预先改动。 */
export function stopSubagent(subagentId: string): void {
  const conversationId = state.activeConversation
  if (!conversationId) return
  command({ type: 'subagent.stop', conversationId: conversationId as never, subagentId })
}
