import type { ConversationSummary } from '@qywork/core'
import { createEffect, createMemo, createResource, createSignal, For, Show } from 'solid-js'
import { embedded, postBack } from '../lib/embed.ts'
import { createHeld, loaded } from '../lib/resource.ts'
import { sessionSignal } from '../lib/session.ts'
import {
  activateWorkspace,
  canvasPickerOpen,
  explainApiError,
  isDesktopShell,
  type KnownWorkspace,
  loadConversations,
  loadConversationsOf,
  loadKnownWorkspaces,
  newConversation,
  openConversationIn,
  resizeSidebar,
  selectConversation,
  setCanvasPickerOpen,
  sidebarWidth,
  state,
  toggleSidebar,
  workspace,
} from '../lib/store/index.ts'
import { ConversationRow } from './ConversationRow.tsx'
import { IconCanvas, IconChevron, IconPanel, IconPlus } from './Icons.tsx'
import { NewProjectDialog } from './NewProjectDialog.tsx'
import { ProjectRow } from './ProjectRow.tsx'
import { SettingsEntry } from './SettingsEntry.tsx'
import { SearchEntry } from './search/SearchEntry.tsx'
import { SquareEntry } from './square/SquareEntry.tsx'

/**
 * 左侧导航。
 *
 * 文案只保留标签本身：不写「暂无会话，点击上方新建开始对话」
 * 之类的引导句。空列表保持空白，控件本身已说明可执行的操作。
 *
 * **结构：项目 → 会话，没有分组标题。** 不要添加「工作区」「最近」等分组标题：它们不提供信息（下方
 * 内容已由图标与条目说明），还会让工作区与会话看起来是两类并列的条目，而实际上**会话从属于工作区**
 * （server 的 listConversations 接受 workspaceId，不同根目录对应不同列表）。因此直接列出项目，
 * 会话缩进显示在当前项目下方。
 *
 * **「新建工作区」不是「新对话」。** 它打开一个弹窗：项目名称 + 源文件夹（可留空，留空时在数据目录下
 * 新建）。新建会话是另一项操作，因此该按钮位于项目名旁边，位置本身即说明会话所属的项目。
 *
 * **切换项目不重启服务。** 切换只是更换 `?ws=`（见 `activateWorkspace`），因为服务端不保存进程级的
 * 「当前根目录」，而是按会话 / 按请求查表。若把根目录保存为进程级常量，切换项目就需要替换整个
 * sidecar：重启服务、断开连接、中断正在运行的轮次。
 *
 * **单一列表，顺序稳定。** 项目按「置顶 > 添加顺序」排列，**当前项目不移到最上方**：否则每次切换
 * 都会移到顶部，位置跳动比定位当前项目更影响使用。当前所在的位置由选中的会话行标明。
 *
 * **每个项目各自展开或收起，可以同时展开多个。** 点击项目行只改变该项目的展开状态，不切换项目；
 * 切换发生在点击另一个项目中的会话、或点击它的「新建对话」时。当前项目的列表取 `state.conversations`，
 * 其余项目的列表按项目读取（`loadConversationsOf`），只用于显示。不要改回「只有当前项目可以展开」：
 * 两个项目各有任务在执行时，查看另一个项目的会话必须先切换过去，原项目的列表随之收起。
 *
 * **每个项目默认只列出最近的 `RECENT_LIMIT` 条会话。** 超过时列表末尾有一个按钮，展开为全部或收回；
 * 状态按项目记录。当前会话与正在执行的会话不在最近几条中时仍然列出：否则选中的会话在左栏中没有对应的行，
 * 正在执行的会话也无法从左栏看到。
 *
 * **不要在此处添加没有目标的入口。** 判据：**每个可见入口被点击后都必须产生可观察的状态变化**。
 * 没有 `onClick` 的 `<button>` 比没有入口更糟：点击后没有任何反馈，用户只会反复点击。
 *
 * 按此判据不设「分支 / 站点 / 已安装 / 通知」入口：分支属于右侧面板的变更视图（它回答本次
 * 修改了什么，不是导航目标），已安装归入插件页，站点与通知没有数据源。
 */
/** 每个项目默认列出的会话数。 */
const RECENT_LIMIT = 5

export function Sidebar(props: { onClose?: () => void }) {
  /**
   * **切换项目与新建项目都不需要桌面外壳**：服务端同时服务多个项目，
   * 切换只是更换 `?ws=`；新建时只填写名称则由服务端创建目录。
   * 只有选择已存在的本机目录需要外壳（浏览器无法调用系统对话框），
   * 因此弹窗中只有该按钮按 `canPickFolder` 隐藏（B5）。
   */
  const desktop = isDesktopShell()
  // 返回入口随侧栏渲染，此时告知云端网页（约定见 `embed.ts`）。
  if (embedded) postBack('available')
  const [known, { refetch: refetchWorkspaces }] = createResource(loadKnownWorkspaces)
  const [error, setError] = createSignal<string | null>(null)
  /**
   * 非当前项目的会话列表读取失败的原因。与操作的失败提示分开记录：列表在忙闲变化与连接恢复时自动重新读取，
   * 读取成功时清除它，不影响操作的失败提示。
   */
  const [listError, setListError] = createSignal<string | null>(null)
  /**
   * 各项目的展开状态，键为根目录，没有记录的项目为收起。项目成为当前项目时记为展开（见下方的 effect），
   * 此后只由点击项目行改变：不要按「是否为当前项目」推导，否则切换到另一个项目时原项目随之收起。
   */
  const [expandedByRoot, setExpandedByRoot] = sessionSignal<Record<string, boolean>>(
    'qywork.sidebar.projectsExpanded',
    {},
  )
  const setExpanded = (root: string, open: boolean) =>
    setExpandedByRoot((all) => ({ ...all, [root]: open }))
  /** 各项目是否列出全部会话，键为根目录，没有记录的项目只列出最近的 `RECENT_LIMIT` 条。 */
  const [allByRoot, setAllByRoot] = sessionSignal<Record<string, boolean>>(
    'qywork.sidebar.projectsShowAll',
    {},
  )
  /**
   * 各项目最近一次取得的会话列表，键为项目 id。当前项目的一份随 `shownList` 记录，切换到其他项目后
   * 原项目仍展开时先显示这一份，再由 `refreshList` 换为服务端的列表；其余项目的列表只来自 `refreshList`。
   */
  const [lists, setLists] = createSignal<Record<string, ConversationSummary[]>>({})

  /*
   * 连接恢复后立即重新获取项目清单。
   *
   * `createResource` 只在挂载时获取一次，而**这一次获取容易失败**：桌面端由外壳先
   * 启动 WebView 再启动 sidecar，首屏的 REST 请求可能发生在服务开始监听之前；
   * 开发时 sidecar 热重载同样会中断进行中的请求。获取失败后不会再次获取：
   * WebSocket 自行重连、界面其他部分正常，只有项目列表始终为空，
   * 而数据库中的记录完好（实测：`workspaces` 表 5 行）。
   *
   * 判定的是**从断开到连通的状态切换**，不是「当前已连通」：后者在连接状态每次波动时都会重新获取。
   * 第二个参数提供初值，避免挂载时已是 ready 仍多获取一次。
   */
  /**
   * 项目清单。**使用 `loaded()` 读取，不要改为 `known()`**：`createResource` 的获取
   * 函数抛出后，读取 `known()` 会再次抛出该错误，且抛出位置在 `<For>` 的响应式计算中：
   * 整个左栏的更新链随之中断，连加载失败的提示也无法渲染（实测：请求被拦截
   * 后，页面只显示 `Failed to fetch`，侧栏不再更新）。
   */
  const workspaces = () => loaded(known)?.workspaces ?? []
  /**
   * 项目行按 id 匹配，不按对象：每次重新获取的清单都是新对象，按对象匹配时切换项目后全部行重建，
   * 光标下的行先失去悬停底色，再按过渡重新淡入。
   */
  const workspaceById = createMemo(() => new Map(workspaces().map((w) => [w.id, w])))

  createEffect((wasReady: boolean) => {
    const ready = state.connection === 'ready'
    if (ready && !wasReady) void refetchWorkspaces()
    return ready
  }, state.connection === 'ready')

  /**
   * 左栏显示的当前项目、会话列表与当前会话。切换项目时新项目的列表在 upsert 返回前为空，
   * 此时保留上一个项目的展开与列表，新列表到达后在同一次更新中替换，不先收起再展开。
   * 服务端保证每个项目至少有一条会话，换了项目而列表为空即尚未取得。同一项目内的变化（删除、归档后列表为空）
   * 立即显示。
   */
  const shownList = createHeld(
    () => ({
      root: workspace()?.root,
      conversations: state.conversations,
      active: state.activeConversation,
    }),
    (current) =>
      current.root === workspace()?.root ||
      current.conversations.length === 0 ||
      state.conversations.length > 0,
  )

  // 成为当前项目而没有记录时记为展开；用户收起过的项目保持收起。
  createEffect(() => {
    const root = workspace()?.root
    if (root && expandedByRoot()[root] === undefined) setExpanded(root, true)
  })

  /** 读取一个非当前项目的会话列表。失败时显示在提示区域，已有的列表保留；之后读取成功时清除该提示。 */
  const refreshList = async (id: string) => {
    try {
      const list = await loadConversationsOf(id)
      setLists((all) => ({ ...all, [id]: list }))
      setListError(null)
    } catch (e) {
      setListError(`无法读取会话列表：${explainApiError(e, '请求失败')}`)
    }
  }

  // 记录当前项目的列表：它不再是当前项目时，展开的列表不需要等待读取即可显示。
  createEffect(() => {
    const shown = shownList()
    const id = workspaces().find((w) => w.rootPath === shown.root)?.id
    if (!id) return
    const list = [...shown.conversations]
    setLists((all) => ({ ...all, [id]: list }))
  })

  /*
   * 读取已展开的非当前项目的列表。项目清单、展开状态、当前项目变化时重新读取；任一会话开始或结束执行时也重新读取：
   * 其他项目的会话事件不写入 `state.conversations`，标题与时间只能由此更新。
   */
  createEffect(() => {
    const current = workspace()?.id
    const expanded = expandedByRoot()
    void state.busyConversations.join()
    if (state.connection !== 'ready') return
    for (const w of workspaces()) {
      if (w.id !== current && expanded[w.rootPath]) void refreshList(w.id)
    }
  })

  /** 切换到 `target`，`conversationId` 给出时打开该会话，否则打开本页在该项目中最后查看的会话。 */
  const enter = async (target: KnownWorkspace, conversationId?: string) => {
    setError(null)
    if (conversationId) await openConversationIn(target, conversationId)
    else await activateWorkspace(target)
    // 切换经由 upsert 完成，可能新增项目或恢复已移除的项目，因此重新获取项目列表。
    void refetchWorkspaces()
  }

  /**
   * 新建工作区使用弹窗，不直接打开目录选择器。
   *
   * 直接打开选择器时，项目只能对应一个已存在的目录：名称只能取目录名，
   * 也无法先新建空目录。弹窗将两者分开：名称属于项目，路径是项目所在的位置。
   */
  const [creating, setCreating] = createSignal(false)

  return (
    <nav class="sidebar">
      <header class="sidebar-head">
        {/* 品牌标识是静态的，不要添加下拉箭头：箭头表示存在菜单，
            提示一个不存在的交互比没有交互更糟。 */}
        <span class="brand">Loomwork</span>
        <div class="head-actions">
          <Show when={embedded}>
            <button class="sidebar-back" type="button" onClick={() => postBack('requested')}>
              返回
              <IconChevron size={14} dir="right" />
            </button>
          </Show>
          {/* 收起左栏的按钮放在此处：该操作只适合位于左栏内部。 */}
          <button
            class="icon-btn sidebar-collapse"
            type="button"
            aria-label="收起会话面板"
            data-tip="收起会话面板"
            onClick={toggleSidebar}
          >
            <IconPanel size={15} />
          </button>
        </div>
      </header>

      {/* 头部下方的固定区域，不进入滚动区。
          「新建工作区」是左栏中唯一的新建项目入口，放入滚动区时，会话增多后
          它会移出视野，用户会误认为该功能已移除。
          切换失败的提示同理：它对应刚点击的按钮，必须与按钮放在一起。 */}
      <div class="sidebar-lead">
        <SearchEntry onOpened={() => props.onClose?.()} onError={setError} />
        <button class="new-work" type="button" onClick={() => setCreating(true)}>
          <IconPlus size={14} />
          新建工作区
        </button>

        {/* 失败要有终态：选择目录被拒绝、切换失败都在此处显示，不静默丢弃。 */}
        <Show when={error()}>{(e) => <div class="side-error">{e()}</div>}</Show>
        <Show when={listError()}>{(e) => <div class="side-error">{e()}</div>}</Show>
        {/* 项目清单获取失败时必须显示。**获取失败的空列表与没有任何项目时外观相同**，
            而两者的后续操作完全不同：不显示错误时，用户会认为项目已全部丢失。 */}
        <Show when={known.error}>
          <div class="side-error">
            无法加载工作区列表
            <button class="btn-ghost sm" type="button" onClick={() => void refetchWorkspaces()}>
              重试
            </button>
          </div>
        </Show>
      </div>

      {/* **单一列表，顺序稳定。** 当前项目不移到最上方：否则每次切换都会移到
          顶部，位置跳动比定位当前项目更影响使用。当前项目在原位置展开或收起会话，
          由高亮与缩进标明当前所在的项目。 */}
      <div class="sidebar-scroll">
        <For each={workspaces().map((w) => w.id)}>
          {(id) => {
            const w = () => workspaceById().get(id)!
            // 列表与选中的会话按显示中的项目（`shownList`）取值，点击按当前项目判定。
            const isCurrent = () => w().rootPath === workspace()?.root
            const shownCurrent = () => w().rootPath === shownList().root
            const expanded = () => expandedByRoot()[w().rootPath] === true
            const rows = () => (shownCurrent() ? shownList().conversations : (lists()[id] ?? []))
            const showAll = () => allByRoot()[w().rootPath] === true
            /** 列出的会话：全部，或最近的几条加上不在其中的当前会话与正在执行的会话。 */
            const listed = () => {
              const all = rows()
              if (showAll() || all.length <= RECENT_LIMIT) return all
              const active = shownCurrent() ? shownList().active : null
              const kept = (id: string) => id === active || state.busyConversations.includes(id)
              return [
                ...all.slice(0, RECENT_LIMIT),
                ...all.slice(RECENT_LIMIT).filter((c) => kept(c.id)),
              ]
            }
            return (
              <div class="project">
                <ProjectRow
                  workspace={w()}
                  current={shownCurrent()}
                  expanded={expanded()}
                  onOpen={() => setExpanded(w().rootPath, !expanded())}
                  onNewChat={() => {
                    setExpanded(w().rootPath, true)
                    // 不是当前项目时先切换过去：新建的会话属于请求所带的项目。
                    void (async () => {
                      if (!isCurrent()) await enter(w())
                      await newConversation()
                    })().catch((e: unknown) =>
                      setError(`无法新建会话：${explainApiError(e, '请求失败')}`),
                    )
                    props.onClose?.()
                  }}
                  onChanged={() => {
                    void refetchWorkspaces()
                    // 归档改变该项目的会话列表，不重新获取时侧栏仍显示已归档的会话。
                    if (isCurrent()) {
                      void loadConversations().catch((e: unknown) =>
                        setError(`无法读取会话列表：${explainApiError(e, '请求失败')}`),
                      )
                    } else {
                      void refreshList(id)
                    }
                  }}
                  onError={setError}
                />

                {/* 收起只改变左栏的显示，不取消当前会话，也不停止正在运行的任务。 */}
                <Show when={expanded()}>
                  <ul class="nav-list">
                    <For each={listed()}>
                      {(c) => (
                        <li>
                          <ConversationRow
                            conversation={c}
                            active={shownCurrent() && c.id === shownList().active}
                            running={state.busyConversations.includes(c.id)}
                            onOpen={() => {
                              if (isCurrent()) void selectConversation(c.id)
                              else
                                void enter(w(), c.id).catch((e: unknown) =>
                                  setError(explainApiError(e, '请求失败')),
                                )
                              props.onClose?.()
                            }}
                            // 其他项目的会话不在 `state.conversations` 中，改名、归档、删除之后重新读取该项目的列表。
                            onChanged={() => {
                              if (!isCurrent()) void refreshList(id)
                            }}
                            onError={setError}
                          />
                        </li>
                      )}
                    </For>
                    <Show when={rows().length > RECENT_LIMIT}>
                      <li>
                        <button
                          class="conv-fold"
                          type="button"
                          aria-expanded={showAll()}
                          onClick={() =>
                            setAllByRoot((all) => ({ ...all, [w().rootPath]: !showAll() }))
                          }
                        >
                          {showAll()
                            ? `只显示最近 ${RECENT_LIMIT} 条`
                            : `显示全部 ${rows().length} 条`}
                        </button>
                      </li>
                    </Show>
                  </ul>
                </Show>
              </div>
            )
          }}
        </For>
      </div>

      <footer class="sidebar-foot">
        {/* **设置只保留一个入口。**
            不要把定时任务 / 记忆与技能 / 插件 / Agent 团队 / 手机接入并列放在此处：
            它们是「设置」的子项，每增加一项能力就多一行，配置项最终会挤占会话
            列表的空间，而左栏的主要职责是会话。它们是设置弹窗中的五个类目。
            无限画布与创作广场各占一行；最底部一行并排账号与只有图标的系统设置（`SettingsEntry`），
            未配置云端服务时该行是「系统设置」一项。都常驻，不按账号状态显示或隐藏。 */}
        <ul class="nav-list">
          <li>
            <button
              class="nav-item"
              classList={{ active: canvasPickerOpen() }}
              type="button"
              onClick={() => setCanvasPickerOpen(true)}
            >
              <IconCanvas size={15} />
              无限画布
            </button>
          </li>
          <SquareEntry />
          <SettingsEntry />
        </ul>
      </footer>

      {/* 新建工作区：项目名称 + 源文件夹（可留空，留空时新建默认工作区）。 */}
      <NewProjectDialog
        open={creating()}
        canPickFolder={desktop}
        onCreate={async (input) => {
          await activateWorkspace(input)
          void refetchWorkspaces()
        }}
        onClose={() => setCreating(false)}
      />

      {/* 拖动右边沿调整左栏宽度。指针捕获、`<button>` 与方向键的理由同右侧面板的 `.panel-grip`（`SidePanel.tsx`）。
          左栏从窗口左沿开始，指针的横坐标即宽度。 */}
      <button
        class="sidebar-grip"
        type="button"
        aria-label="拖动改变会话面板宽度"
        data-tip="拖动改变宽度"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          e.preventDefault()
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) resizeSidebar(e.clientX)
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          resizeSidebar(sidebarWidth() + (e.key === 'ArrowRight' ? 24 : -24))
        }}
      />
    </nav>
  )
}
