/**
 * run 的启动、重试、压缩，以及**目标的评估与自动继续**。
 *
 * 五条入口共用同一个 `Session` 装配：手动发送消息、定时任务触发、重试、目标自动继续、
 * 跟进消息发起。为任何一条单独建立一套装配，都会得到五套可能相互偏离的行为。
 *
 * **目标的评估与自动继续在 `startRun` 的 `finally` 中判定。** 该处已执行 `runs.release` /
 * `session.dispose()`，是「本轮已完成」的**唯一汇合处**：正常结束、抛错、被中断三条路径都经过
 * 该处。
 *
 * **不在 `recoverStaleRuns` 中判定**：它只在 `createServer` 启动时执行一次（开始监听之前），
 * 把目标判定放入进程启动流程即形成「崩溃后自动恢复执行」，这正是 `GoalArm` 注释
 * 首要防止的情形。两处相差一个完整的生命周期。
 */

import {
  compactionRecordOf,
  createSummaryTrace,
  DelegatePort,
  Ports,
  provide,
  runDensity,
} from '@qywork/agent'
import {
  buildAdapter,
  type LlmAdapter,
  modelContextPolicy,
  ProviderError,
  type ProviderProfile,
} from '@qywork/ai'
import type {
  AgentEvent,
  Attachment,
  CompactionStage,
  ConversationId,
  ErrorCode,
  FollowUp,
  Goal,
  GoalCheck,
  MessageOrigin,
  RunId,
  StopReason,
  Workspace,
} from '@qywork/core'
import { CLOUD_PROVIDER, goalEnded, log } from '@qywork/core'
import {
  collectSecrets,
  compactPercentFor,
  configPath,
  contextPanel,
  defaultEconomicCapFor,
  evaluateGoal,
  idleCompactionMinTokensFor,
  makeSummarizer,
  NO_MODEL_MESSAGE,
  nextRequestMeasure,
  panelEnvelopeFor,
  profileOf,
  RuntimeCompaction,
  RuntimeSink,
  requestPersistence,
  resolveModel,
  Session,
} from '@qywork/runtime'
import {
  createGoal,
  createRun,
  currentGoal,
  finishRun,
  getConversation,
  listRuns,
  listSteps,
  markRunRunning,
  recordCompactionStep,
  recordUsage,
  settledToolEvents,
  touchRun,
  updateGoal,
  workspaceOf,
} from '@qywork/store'
import {
  BrowserPort,
  BrowserSearchPort,
  CanvasPort,
  CommandPort,
  ConversationPort,
  DesktopPort,
  PersonalizationPort,
  PetPort,
  PluginPort,
  redactSecrets,
} from '@qywork/tools'
import { personalizationPort, petPort } from './appearance.ts'
import { artRenderOf, canvasPort } from './canvas/port.ts'
import { commandPortOf } from './command-tasks/table.ts'
import { conversationPortOf } from './conversations/open.ts'
import { makeDelegate } from './delegate.ts'
import { builtinSkillPortOf, type CommandDeps, officePortsOf, squarePortOf } from './deps.ts'
import { publishGitState } from './http-util.ts'
import { makePluginPort } from './plugin-port.ts'
import type { GoalArm } from './runs.ts'

function topLevelPorts(
  deps: Omit<CommandDeps, 'ws'>,
  ws: Workspace,
  conversationId: ConversationId,
  runProvider: string | undefined,
  officePorts: Awaited<ReturnType<typeof officePortsOf>>,
): Ports {
  // 子 agent 与后台命令的回执可能在本轮结束较长时间之后才到达，此时该 Session 已经 dispose：
  // 投递经由会话级路径，与用户发送消息使用同一个函数。
  const deliverReceipt = (followUp: FollowUp): void => {
    void submitMessage(conversationId, followUp, deps).catch((err) => {
      deps.bus.publish(
        {
          type: 'run.error',
          runId: '' as RunId,
          code: 'internal_error',
          message: err instanceof Error ? err.message : String(err),
        },
        conversationId,
      )
    })
  }
  return new Ports([
    // 任务派发通道只提供给顶层会话。成员会话（`team-run.ts`）不提供，因此成员会话中
    // 不注册 `subagent` 工具：子 agent 再派发任务没有终止条件。
    provide(
      DelegatePort,
      makeDelegate({
        deps,
        workspaceRoot: ws.rootPath,
        conversationId,
        deliver: deliverReceipt,
      }),
    ),
    // 顶层会话的后台命令回执经 `submitMessage` 发起一轮；成员会话使用同一个任务表，回执在派发内执行（`team-run.ts`）。
    ...(deps.commands
      ? [
          provide(
            CommandPort,
            commandPortOf(deps.commands, deps.runs, conversationId, deliverReceipt),
          ),
        ]
      : []),
    // 插件安装端口同样只提供给顶层会话：成员会话不应为整台机器安装插件。
    provide(PluginPort, makePluginPort({ workspaceRoot: ws.rootPath })),
    // 创作广场同样只提供给顶层会话：发布与下架以用户的账号进行，成员会话没有面向用户的入口。
    ...squarePortOf(deps, ws.rootPath),
    // 新开会话只提供给顶层会话：用户要求另开的会话由用户直接对话，成员会话没有面向用户的入口。
    provide(
      ConversationPort,
      conversationPortOf(deps, conversationId, (to, text) =>
        submitMessage(to, { id: crypto.randomUUID(), content: text, steer: false }, deps),
      ),
    ),
    /*
     * 浏览器控制**按当前宿主状态实时判定**，不缓存。
     *
     * 宿主未连接或运行时版本不满足要求时不提供端口，本轮不注册浏览器工具；
     * 若先提供端口、调用时再报错，模型会得到一个必然失败的能力。
     * 联网搜索的内置浏览器来源同一判定：不提供时该来源不列出。
     */
    ...(deps.browser?.available()
      ? [
          provide(BrowserPort, deps.browser.portFor(conversationId, ws.id)),
          provide(BrowserSearchPort, deps.browser.searchPortFor(conversationId, ws.id)),
        ]
      : []),
    /*
     * 电脑控制同样**实时判定**：用户的启用开关、宿主连接、worker 就绪与系统授权四项
     * 由协调器一次判定，缺少任一项时不提供端口，本轮不注册桌面工具。
     *
     * 端口按执行者分配，顶层会话与其派发的成员各持有一个：停止只撤销本会话的
     * 排队请求，不会撤销其他会话正在执行的动作。
     */
    ...(deps.desktop?.available()
      ? [provide(DesktopPort, deps.desktop.portFor(conversationId))]
      : []),
    // Office 同样实时判定：开关关闭或本机缺少 Python 与文档库时不提供端口，本轮没有 `office`。
    ...officePorts,
    // 内置技能只在本轮经云端接口发送时提供。
    ...builtinSkillPortOf(deps, runProvider),
    // 设计稿渲染使用内置浏览器的隐藏页，与浏览器端口同样实时判定；宿主不可用时画布端口不提供渲染。
    ...(deps.canvas
      ? [
          provide(
            CanvasPort,
            canvasPort(
              deps.canvas,
              { id: ws.id, root: ws.rootPath },
              deps.browser?.available()
                ? artRenderOf(deps.browser, conversationId, ws.id, ws.rootPath)
                : undefined,
            ),
          ),
        ]
      : []),
    // 皮肤库与宠物库只交给顶层会话：切换由界面在当前会话执行，成员会话（`team-run.ts`）不提供。
    provide(PersonalizationPort, personalizationPort(deps.bus)),
    provide(PetPort, petPort(deps.bus)),
  ])
}

/** 仅装配用于估算的工具定义，不执行工具，也不保留本次分配的控制端口。 */
export async function topLevelPanelEnvelope(
  deps: Omit<CommandDeps, 'ws'>,
  ws: Workspace,
  conversationId: ConversationId,
  options: Parameters<typeof panelEnvelopeFor>[0],
) {
  const ports = topLevelPorts(
    deps,
    ws,
    conversationId,
    options.providerName,
    await officePortsOf(deps),
  )
  try {
    return panelEnvelopeFor({ ...options, ports, workspaceRoot: ws.rootPath })
  } finally {
    await Promise.all([ports.get(BrowserPort)?.release(), ports.get(DesktopPort)?.release()])
  }
}

/**
 * 本轮的发起方：决定消息行的来源（界面据此不把它渲染为用户气泡）与会话标题的取材。
 * 缺省值为用户（发送消息、重试、定时触发）。
 */
export type RoundSource =
  | { kind: 'goal'; objective: string }
  | { kind: 'receipt'; origin: MessageOrigin }

/**
 * 向会话投递一条消息：有 run 在运行时排入队列，空闲时立即启动一轮。
 *
 * **用户消息、子 agent 与后台命令的回执、定时触发经由同一个函数。** 各处分别实现时，
 * 「忙碌判定与启动一轮在同一个同步块中」这一约束需要在每处各维护一次，遗漏的一处不会报错。
 *
 * **判定条件是 `hasRun` 而不是 `isBusy`**：只有子 agent 在运行时，该会话没有可注入消息的一轮，
 * 排入队列后无人消费。
 *
 * **会话空闲时，回执还需检查父轮的终态**（见 `continuableAfterLastRun`）；
 * 用户消息不做该检查：用户是新预算的发起方。
 */
export async function submitMessage(
  conversationId: ConversationId,
  item: FollowUp,
  deps: Omit<CommandDeps, 'ws'>,
  model?: string,
): Promise<void> {
  if (
    deps.runs.hasRun(conversationId) ||
    (item.origin && !continuableAfterLastRun(conversationId, deps))
  ) {
    deps.runs.enqueue(conversationId, item)
    return
  }
  await startRun(
    conversationId,
    item.content,
    model,
    deps,
    item.attachments,
    item.origin ? { kind: 'receipt', origin: item.origin } : undefined,
    item.viewing,
  )
}

/**
 * 发起一轮。
 *
 * deps 中**不含 `ws`**：该路径除 `handleCommand` 外还供定时任务使用，
 * 而定时触发没有发起方的连接。该路径也不使用 `ws`：事件全部经由 bus 广播，
 * 因为同一个会话可能同时在桌面端与手机上打开。
 *
 * **返回的 promise 不会 reject**：占位失败时发布一条 `run.error` 后正常返回，
 * 占位之后的全部步骤（含启动前的准备阶段）都在后台异步执行的 try/finally 中结束。
 * 调用方因此无需 `.catch()`。
 */
export async function startRun(
  conversationId: ConversationId,
  content: string,
  model: string | undefined,
  deps: Omit<CommandDeps, 'ws'>,
  attachments?: Attachment[],
  source?: RoundSource,
  /** 发送时界面右侧面板显示的工作区文件，写入本轮的上下文快照。 */
  viewing?: string,
): Promise<void> {
  /*
   * 占位与检查必须在同一个同步步骤中完成：只检查不占位时，此处到 `runs.register()`
   * 之间有多个 await，两条几乎同时到达的消息会同时通过检查。
   *
   * **两处竞态会触发该拒绝**：目标自动继续的 `setTimeout` 到期时会话已再次忙碌（`fireGoalRound`），
   * 与后台工作的检查提醒到期时会话已忙碌（`remindGoal`）。被拒绝的一轮不丢失：占用方（一轮、评估或手动压缩）
   * 释放时经 `settleGoalAfterRun` 收尾，目标仍为 active 时由此重新发起。用户消息与定时触发不会执行到此处：
   * 两者都经由 `submitMessage`，忙碌时排入队列。
   *
   * 会话已有一轮在运行时不发布 `run.error`：该报错不属于任何轮次，没有等待它的请求方，
   * 发布后客户端会把它写入正在运行的那一轮的收尾条。应用更新期间没有运行中的轮次，报错照常发布。
   *
   * 中止句柄随占位一并登记：准备阶段收到的停止指令由此生效。
   */
  const controller = new AbortController()
  if (!deps.runs.reserve(conversationId, controller)) {
    if (!deps.runs.updating) {
      log.warn(
        'run',
        deps.runs.stopping ? '服务正在停止，本次启动取消' : '会话已有一轮在运行，本次启动取消',
        {
          conversationId,
        },
      )
      return
    }
    deps.bus.publish(
      {
        type: 'run.error',
        runId: '' as RunId,
        code: 'internal_error',
        message: '应用正在更新，请稍后重试',
      },
      conversationId,
    )
    return
  }
  /*
   * 本轮的开始时刻取占位成功的时刻：之后的价格同步与 Session 装配都计入耗时（见 `AskOptions.startedAt`）。
   * 不要改用客户端随指令发来的时刻：账本中的结束时刻取服务端时钟，开始时刻取客户端时钟时，
   * 两台设备的时钟差会计入耗时。
   */
  const startedAt = Date.now()

  /*
   * 在后台运行，不阻塞 WebSocket 消息循环：否则一轮 agent 运行十分钟时，
   * 这十分钟内无法接收任何指令，包括中断。
   *
   * **占位之后的全部步骤都在该 try 中**，包括启动前的准备阶段（查询项目目录、确定模型、
   * 装配 Session 及其端口）。准备阶段位于 try 之外时，其中任何一处抛出（写库失败、
   * 工具注册冲突）都不会释放占位，此后该会话的每条消息都以
   * 「已有任务在执行」被拒绝，直到进程重启。
   *
   * 启动一轮的判定条件是「检查与占位在同一个同步块中」（上方的 `reserve`）。准备阶段只有同步云端价格一处 await
   * （使用云端型号时），其余步骤同步执行。
   */
  void (async () => {
    /*
     * 准备阶段创建的两个对象，结束阶段需要使用。
     * **声明在 try 之外**：在赋值之前抛出时它们仍为 null，结束阶段照常执行。
     */
    let ws: Workspace | null = null
    let session: Session | null = null
    let currentRunId: RunId | null = null
    /*
     * 本轮的结束方式，只用于自动继续判定。
     *
     * **两项都需要记录，因为报错有两条路径**：loop 内部的 provider 错误**不会抛出**，
     * 而是就地转换为 `run.error` + `run.finished{stopReason:'provider_error'}`
     * （`agent/loop/index.ts`）；只有 loop 之外的错误（装配 adapter、解析档案）进入 catch。
     * 只检查 catch 时，一次 provider 报错会被判定为「本轮正常执行完毕」并自动继续，
     * 违反「不自动重试异常」规则。
     */
    let stopReason: StopReason | null = null
    let failure: string | null = null
    let failureCode: string | null = null
    // 停止依据（待办受阻的条件、无进展的判据），写入目标的受阻原因。
    let stopDetail: string | null = null

    try {
      /*
       * 新一轮开始，等待后台工作的检查提醒作废：本轮结束时重新判定。
       * 不解除自动继续标记：用户消息发起的一轮结束时同样评估目标（`settleGoalAfterRun`）。
       */
      deps.runs.cancelGoalWait(conversationId)

      /*
       * 本轮的运行目录**按会话查询，不取自进程**。
       *
       * 服务进程不得持有 `workspaceRoot` 常量（启动时的 `--cwd`）：否则一个进程
       * 只能服务一个项目，且该常量本身就是 `workspaces` 表的一份缓存。
       *
       * 未查到时停止：回退到默认根目录等于在 B 项目的目录中执行 A 项目会话的命令，
       * 而工具的路径约束与 shell 的沙箱边界都以该根目录为界。
       */
      ws = workspaceOf(deps.store, conversationId)
      if (!ws) {
        deps.bus.publish(
          {
            type: 'run.error',
            runId: '' as RunId,
            code: 'internal_error',
            message: '本会话未找到对应的项目目录，无法执行',
          },
          conversationId,
        )
        return
      }

      /*
       * 没有可用模型时不启动本轮。真源是「本轮显式指定 > 会话当前 > 配置默认」这条优先链
       * （与 `session.ask` 相同），三者皆空表示用户尚未配置模型。**在此处拦截并返回结构化的
       * `no_model`**，而不是向不存在的接口发出请求后等待 401。界面另有就地拦截，此处为后备处理。
       */
      const conversation = getConversation(deps.store, conversationId)
      const runModel = model || conversation?.model || deps.config.active?.model
      if (!runModel) {
        deps.bus.publish(
          { type: 'run.error', runId: '' as RunId, code: 'no_model', message: NO_MODEL_MESSAGE },
          conversationId,
        )
        return
      }

      /*
       * 使用云端型号时先同步云端的当前倍率：后台调价后，配置中的旧倍率会使本轮按旧价记账，与云端扣费不一致。
       * 同步失败（云端无法访问、超时）时沿用已保存的价格，不阻止本轮。准备阶段的 await 只有这里与下方的
       * Office 端口（`officePortsOf`），占位已在上方同步完成，同一会话的另一条消息仍按「已有任务在执行」排队。
       */
      const runProvider = resolveModel(
        deps.config,
        conversation?.provider && !model
          ? { provider: conversation.provider, model: runModel }
          : runModel,
      )?.provider
      if (deps.syncCloudPrices && runProvider === CLOUD_PROVIDER) {
        await deps.syncCloudPrices().catch((err) => {
          log.warn('cloud', `同步云端价格失败，沿用已保存的价格：${String(err)}`)
        })
      }
      session = new Session({
        store: deps.store,
        config: deps.config,
        content: deps.content,
        workspaceRoot: ws.rootPath,
        signal: controller.signal,
        ports: topLevelPorts(deps, ws, conversationId, runProvider, await officePortsOf(deps)),
        // 用户插入的消息在本会话的 step 边界注入；成员会话的队列由 `team-run.ts` 接入，只接收父会话派发的补充指令。
        followUps: (id) => deps.runs.takeSteered(id),
      })

      for await (const ev of session.ask(content, conversationId, {
        ...(model ? { model } : {}),
        ...(attachments?.length ? { attachments } : {}),
        // 由回执或目标自动继续启动的一轮，消息行必须标明来源：界面据此不把它渲染为用户气泡，待办清单据此沿用上一轮。
        ...(source ? { origin: source.kind === 'goal' ? 'goal' : source.origin } : {}),
        ...(source?.kind === 'goal' ? { titleSource: source.objective } : {}),
        ...(viewing ? { viewing } : {}),
        startedAt,
      })) {
        // 并非所有事件都带 runId（git.state / file.changed 是工作区级的），
        // 读取前先收窄类型，不能假设字段存在。
        if ('runId' in ev && ev.runId && currentRunId === null) {
          currentRunId = ev.runId as RunId
          deps.runs.register(conversationId, currentRunId)
          // 创建时没有默认模型的会话，准备阶段写入了本轮的接口与模型（`prepareTurn`）。广播给界面：
          // 不广播时模型选择仍显示「选择模型」，而本轮已按默认模型发送。
          const bound = conversation?.provider ? null : getConversation(deps.store, conversationId)
          if (bound?.provider) {
            deps.bus.publish(
              {
                type: 'conversation.updated',
                conversationId: bound.id,
                provider: bound.provider,
                model: bound.model,
                title: bound.title,
                mode: bound.mode,
                updatedAt: bound.updatedAt,
              },
              conversationId,
            )
          }
        }
        if (ev.type === 'run.finished') {
          stopReason = ev.stopReason
          stopDetail = ev.stopDetail ?? null
        }
        if (ev.type === 'run.error') {
          failure = ev.message
          failureCode = ev.code
        }
        deps.bus.publish(ev, conversationId)
      }
    } catch (err) {
      // 在 loop 之外抛出的错误（装配 adapter、解析档案、配置不合法）进入此处。
      const { code, message } = runErrorOf(err)
      failure = message
      failureCode = code
      deps.bus.publish(
        { type: 'run.error', runId: (currentRunId ?? '') as RunId, code, message },
        conversationId,
      )
    } finally {
      /*
       * 停止时被收尾改写为终态的工具行：生成器关闭之后才写入，只能在此发布结束事件。
       * 读取账本失败时只记录日志：抛出时其后的释放占位不执行，该会话之后的每条消息都以「已有任务在执行」被拒绝。
       */
      if (currentRunId) {
        try {
          for (const ev of settledToolEvents(deps.store, currentRunId))
            deps.bus.publish(ev, conversationId)
        } catch (err) {
          log.error(
            'run',
            `收尾的工具结束事件未能读取：${err instanceof Error ? err.message : String(err)}`,
            { conversationId, runId: currentRunId },
          )
        }
      }
      // 不释放时该会话被永久占用，之后的每条消息都以「已有任务在执行」被拒绝。
      deps.runs.release(conversationId)
      // 每条消息对应一个 Session，每个 Session 都持有扩展的一份引用。
      // 不释放时引用只增不减，插件与 MCP 子进程直到进程退出都无法关闭。
      // null 表示准备阶段在装配前已停止（未查到项目、没有模型、装配抛错）。
      await session?.dispose().catch((error) => {
        log.error('extensions', `会话扩展关闭失败：${String(error)}`, { conversationId })
      })
      const interrupted = controller.signal.aborted || stopReason === 'user_interrupt'
      /*
       * 「调整方向」只对发出它的那一轮有效。本轮结束后，未在 step 边界取出的
       * 用户条目已无处注入；保留标记时，下一轮开始时会把它们注入到用户
       * 并未针对的执行中。带 `origin` 的回执不在此列，原因见 `resetSteer`。
       */
      deps.runs.resetSteer(conversationId)
      /*
       * **跟进消息优先于目标自动继续**：用户插入的消息才是该会话当前应执行的任务。
       *
       * 但只跳过评估与自动继续分支。`settleGoalAfterRun` 的 pause / blocked 两个分支是收尾而不是
       * 自动继续，跳过它们的失败形状是：中断且队列非空时目标无法转为 `paused`，
       * 自动继续标记残留，界面上该目标始终显示运行中。
       */
      const fired =
        !interrupted &&
        !!stopReason &&
        CONTINUABLE.includes(stopReason) &&
        fireFollowUpRound(conversationId, deps)
      // 判定位于 dispose **之后**：占位与扩展均已释放，本轮才真正完成，
      // 下一轮启动时不会与上一轮的子进程重叠。
      settleGoalAfterRun({
        conversationId,
        deps,
        interrupted,
        stopReason,
        code: failureCode,
        detail: failure ?? stopDetail,
        runId: currentRunId,
        skipResume: fired,
      })
      // 未查到项目目录时没有可广播的工作区，本轮也未访问任何文件。
      if (ws) void publishGitState(ws.rootPath, ws.id, deps.bus, deps.config)
    }
  })()
}

/**
 * run 结束时把队首的跟进消息作为下一轮发起。返回 true 表示已取出并已排队。
 *
 * **同步取出、异步发起。** 取出与「是否跳过目标自动继续」是同一个决定，拆开后会出现
 * 「自动继续已被跳过，而该消息在 setTimeout 到期前被用户删除」的情形，两者都不会执行。
 *
 * 先占位再取出。会话已再次忙碌（收尾的 await 期间另一端发起了一轮）时不取出，条目留在队首，该轮收尾时再取出。
 * 取出时的快照告知客户端该条已作为新一轮发出（`QueueChangedEvent.started`）：先取出、占位失败再放回时，
 * 客户端已把它显示到会话流，卡片随后又出现。
 * 定时回调期间会话由本函数占用，不会被他方占用。到期之前收到停止时放回队首，
 * 不发起：与被停止的一轮收尾时相同，条目留在队列。
 * 异步发起的原因与 `queueGoalRound` 相同：不嵌套在本轮的 `finally` 中执行。
 */
function fireFollowUpRound(conversationId: ConversationId, deps: Omit<CommandDeps, 'ws'>): boolean {
  const item = deps.runs.queueOf(conversationId)[0]
  if (!item) return false
  // 队首移交给定时回调期间仍属于待执行任务，复用会话占位阻止更新退出。
  const pending = new AbortController()
  if (!deps.runs.reserve(conversationId, pending)) return true
  // 与上方读取队首之间没有 await，取出的即 `item`。
  deps.runs.takeNext(conversationId, true)
  setTimeout(() => {
    // release 与 startRun 的 reserve 之间没有 await，退出占位不能插入其中。
    deps.runs.release(conversationId)
    if (pending.signal.aborted) {
      deps.runs.enqueueFront(conversationId, item)
      return
    }
    void startRun(
      conversationId,
      item.content,
      undefined,
      deps,
      item.attachments,
      item.origin ? { kind: 'receipt', origin: item.origin } : undefined,
      item.viewing,
    )
  }, 0)
  return true
}

// ───────────────────────── 目标的自动继续 ─────────────────────────

/**
 * **只有列出的停止原因视为「本轮正常执行完毕」。** 其余原因一律按出错处理。
 *
 * 使用白名单而不是黑名单：遗漏某种停止原因时，白名单的结果是按出错处理，
 * 黑名单的结果是在未经设计的状态下继续自动执行。
 */
const CONTINUABLE: StopReason[] = ['completed']

/**
 * 该会话最近一轮是否正常结束。会话空闲时，回执据此决定启动一轮还是排入队列。
 *
 * **与结束处的发起判定使用同一个 `CONTINUABLE`**：回执在本轮结束前到达时经由结束处的路径，
 * 结束后到达时经由此处。两条路径各写一套白名单时，同一条回执按到达时机得到两种结果，
 * 晚到的回执会绕过已耗尽的重试预算，获得全新的五次额度。
 *
 * 未查到任何一轮时视为可继续：回执的父轮必然存在过，未查到说明账本中没有可判定的终态，
 * 此时排入队列会导致没有任何一方启动下一轮。
 */
function continuableAfterLastRun(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
): boolean {
  const last = listRuns(deps.store, conversationId).at(-1)
  if (!last) return true
  return !!last.stopReason && CONTINUABLE.includes(last.stopReason)
}

/**
 * 需要用户处理的错误：重新发起只会得到同一个错误。目标转为 blocked 并写明原因；
 * 其余错误保留目标，自动重新发起。
 */
const NEEDS_USER: readonly string[] = [
  'no_api_key',
  'auth_failed',
  'insufficient_quota',
  'context_overflow',
  'model_not_found',
  'no_model',
]

/** 未正常结束的一轮最多自动重新发起的次数，用尽后目标转为 blocked。 */
export const GOAL_RETRY_LIMIT = 3

/** 连续多少轮评估为未满足且没有调用任何工具时停止：模型已不再推进，继续只会重复同一个回答。 */
export const GOAL_IDLE_LIMIT = 3

/** 停止原因的说明。**每一种都必须有说明**：没有原因的 blocked 只显示「受阻」。 */
const STOP_NOTE: Record<string, string> = {
  provider_error: '上一轮因出错而中断',
  no_progress: '上一轮因连续无进展而终止',
  awaiting_user: '上一轮等待用户处理',
  output_truncated: '上一轮输出被截断',
}

/** 排队中的下一轮所预留的目标版本：发起前与账本比对，不一致时作废。 */
type GoalSnapshot = Pick<Goal, 'id' | 'revision' | 'objective'>

/** 一轮结束时的收尾判定所需的事实。 */
interface RoundEnd {
  conversationId: ConversationId
  deps: Omit<CommandDeps, 'ws'>
  interrupted: boolean
  stopReason: StopReason | null
  /** `run.error` 的错误码；没有时为 null。 */
  code: string | null
  /** 停止说明：`run.error` 的正文，没有时为 `RunFinishedEvent.stopDetail`。 */
  detail: string | null
  /**
   * 结束的一轮。null 表示占用方不是一轮执行（手动压缩），没有可评估的内容：
   * 只在已处于自动循环中时继续下一轮。
   */
  runId: RunId | null
  /** 队首的跟进消息已排为下一轮：不评估、不发起自动继续，由那一轮结束时评估。 */
  skipResume: boolean
}

/**
 * 一轮结束之后的目标判定。目标为 active 时，**每一轮**结束都经过此处，无论该轮由谁发起：
 * 用户消息、回执与自动继续发起的一轮同样评估。进程重启后标记为空，该会话的下一轮结束时重新接管，
 * 计数从此刻开始。
 *
 * 出口：
 * - 被中断 → paused；
 * - 未正常结束 → 需要用户处理的错误转为 blocked，其余错误自动重新发起，连续超过 `GOAL_RETRY_LIMIT` 次转为 blocked；
 * - 跟进消息已排为下一轮 → 不评估，由那一轮结束时评估；
 * - 本会话有运行中的子 agent 或后台命令 → 不评估、不发起新一轮，等待其回执发起的一轮；
 *   `goalWaitMs` 之后仍在等待时发起一轮检查；
 * - 其余 → 评估（`evaluateRound`），按结论结束目标或发起下一轮。
 */
function settleGoalAfterRun(input: RoundEnd): void {
  const { conversationId, deps } = input
  try {
    const goal = currentGoal(deps.store, conversationId)
    if (!goal || goal.status !== 'active') {
      deps.runs.disarm(conversationId)
      return
    }
    const armed = deps.runs.armedOf(conversationId)
    // 手动压缩不是一轮执行：不在其后接管目标，否则重启之后一次压缩就会开始自动循环。
    if (!input.runId && (!armed || armed.goalId !== goal.id)) return
    const arm = engage(deps, conversationId, goal)
    if (input.interrupted) {
      stopGoal(deps, conversationId, arm, { action: 'pause' })
      return
    }
    if (!input.stopReason || !CONTINUABLE.includes(input.stopReason)) {
      retryOrBlock(input, arm, goal)
      return
    }
    arm.failures = 0
    if (input.skipResume) return
    if (!input.runId) {
      queueGoalRound(conversationId, deps, goal)
      return
    }
    if (backgroundWork(deps, conversationId)) {
      deps.runs.waitForGoal(conversationId, () => remindGoal(conversationId, deps))
      return
    }
    const toolCalls = listSteps(deps.store, input.runId).filter(
      (s) => s.kind === 'tool_action',
    ).length
    void evaluateRound(conversationId, deps, input.runId, toolCalls)
  } catch (err) {
    abortGoalLoop(conversationId, deps, err)
  }
}

/**
 * 取得该目标在本进程中的运行记录；没有时登记一条，计数从此刻开始。
 * 已有记录时只更新预留版本：计数属于本次运行，不因目标改变版本而清零。
 */
function engage(deps: Omit<CommandDeps, 'ws'>, conversationId: ConversationId, goal: Goal) {
  const armed = deps.runs.armedOf(conversationId)
  if (armed && armed.goalId === goal.id) {
    armed.revision = goal.revision
    return armed
  }
  const arm: GoalArm = {
    goalId: goal.id,
    revision: goal.revision,
    since: Date.now(),
    idleRounds: 0,
    failures: 0,
  }
  deps.runs.arm(conversationId, arm)
  return arm
}

/** 未正常结束的一轮：需要用户处理的错误转为 blocked，其余错误重新发起，次数用尽后转为 blocked。 */
function retryOrBlock(input: RoundEnd, arm: GoalArm, goal: Goal): void {
  const { conversationId, deps } = input
  const code = input.code ?? input.stopReason ?? 'internal_error'
  const note = (input.stopReason && STOP_NOTE[input.stopReason]) ?? '上一轮未正常结束'
  const detail = input.detail ? `${note}：${input.detail}` : `${note}。`
  if (input.stopReason === 'awaiting_user' || NEEDS_USER.includes(code)) {
    stopGoal(deps, conversationId, arm, { action: 'blocked', code, reason: detail })
    return
  }
  arm.failures += 1
  if (arm.failures > GOAL_RETRY_LIMIT) {
    stopGoal(deps, conversationId, arm, {
      action: 'blocked',
      code,
      reason: `连续 ${arm.failures} 轮未正常结束，已停止自动重试。${detail}`,
    })
    return
  }
  queueGoalRound(conversationId, deps, goal)
}

/** 本会话是否有运行中的子 agent 或后台命令。它们的回执会发起一轮，评估留给那一轮结束时。 */
function backgroundWork(deps: Omit<CommandDeps, 'ws'>, conversationId: ConversationId): boolean {
  return (
    deps.subagents.has(conversationId) || (deps.commands?.listOf(conversationId).length ?? 0) > 0
  )
}

/**
 * 后台工作等待超过 `goalWaitMs` 时发起一轮检查。后台工作已结束、目标已改变或会话正忙时不发起：
 * 回执或正在运行的一轮结束时照常经过收尾判定。
 */
function remindGoal(conversationId: ConversationId, deps: Omit<CommandDeps, 'ws'>): void {
  try {
    const arm = deps.runs.armedOf(conversationId)
    const goal = currentGoal(deps.store, conversationId)
    if (!arm || !goal || goal.id !== arm.goalId || goal.status !== 'active') return
    if (!backgroundWork(deps, conversationId) || deps.runs.hasRun(conversationId)) return
    void startRun(
      conversationId,
      goalWaitPrompt(goal, deps.runs.goalWaitMs),
      undefined,
      deps,
      undefined,
      {
        kind: 'goal',
        objective: goal.objective,
      },
    )
  } catch (err) {
    abortGoalLoop(conversationId, deps, err)
  }
}

/**
 * 评估结束的一轮，按结论改变目标或发起下一轮。
 *
 * 评估期间占用该会话，与一轮运行使用同一项占用（`runs.reserve`）：期间发送的消息排入队列，停止指令中止评估请求
 * 并使目标转为 paused，设立目标被拒绝。会话已被占用时（收尾的 await 期间另一端发起了一轮）不评估：
 * 那一轮结束时照常评估。释放之后先发起队列中的消息，再发起自动继续，与一轮结束时的顺序相同。
 */
async function evaluateRound(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
  runId: RunId,
  toolCalls: number,
): Promise<void> {
  const controller = new AbortController()
  if (!deps.runs.reserve(conversationId, controller)) return
  let next: GoalSnapshot | null = null
  let interrupted = false
  try {
    const arm = deps.runs.armedOf(conversationId)
    const goal = currentGoal(deps.store, conversationId)
    if (!arm || !goal || goal.id !== arm.goalId || goal.status !== 'active') return
    const check = await evaluateGoal({
      store: deps.store,
      config: deps.config,
      goal,
      runId,
      workspaceId: workspaceOf(deps.store, conversationId)?.id ?? '',
      signal: controller.signal,
    })
    if (!check) {
      interrupted = true
      return
    }
    deps.bus.publish({ type: 'goal.check', check }, conversationId)
    next = applyVerdict(deps, conversationId, arm, check, toolCalls)
  } catch (err) {
    abortGoalLoop(conversationId, deps, err)
  } finally {
    deps.runs.release(conversationId)
    deps.runs.resetSteer(conversationId)
    const arm = deps.runs.armedOf(conversationId)
    if (interrupted || controller.signal.aborted) {
      if (arm) stopGoal(deps, conversationId, arm, { action: 'pause' })
    } else if (!fireFollowUpRound(conversationId, deps) && next) {
      queueGoalRound(conversationId, deps, next)
    }
  }
}

/**
 * 按评估结论改变目标。返回下一轮应按的目标版本；目标已结束或已停止时返回 null。
 *
 * 结论只作用于评估开始时的那个版本：评估期间目标被清除或改写时，结论已不适用于当前目标，只保留记录。
 */
function applyVerdict(
  deps: Omit<CommandDeps, 'ws'>,
  conversationId: ConversationId,
  arm: GoalArm,
  check: GoalCheck,
  toolCalls: number,
): GoalSnapshot | null {
  const goal = currentGoal(deps.store, conversationId)
  if (
    !goal ||
    goal.id !== check.goalId ||
    goal.status !== 'active' ||
    goal.revision !== arm.revision
  )
    return null
  if (check.verdict === 'met') {
    stopGoal(deps, conversationId, arm, { action: 'complete' })
    return null
  }
  if (check.verdict === 'impossible') {
    stopGoal(deps, conversationId, arm, {
      action: 'blocked',
      code: 'impossible',
      reason: check.reason,
    })
    return null
  }
  if (check.verdict === 'failed') {
    stopGoal(deps, conversationId, arm, {
      action: 'blocked',
      code: 'goal_check_failed',
      reason: `目标评估失败：${check.reason}`,
    })
    return null
  }
  arm.idleRounds = toolCalls === 0 ? arm.idleRounds + 1 : 0
  if (arm.idleRounds >= GOAL_IDLE_LIMIT) {
    stopGoal(deps, conversationId, arm, {
      action: 'blocked',
      code: 'no_tool_calls',
      reason: `连续 ${GOAL_IDLE_LIMIT} 轮没有调用工具，已停止自动继续。`,
    })
    return null
  }
  return goal
}

/**
 * 把目标置于指定的停止状态并解除标记。
 *
 * 使用**刚读取的** revision 而不是自动继续标记中的值：用户可能在其间修改过目标，
 * 这些修改有效，不应被一次中断按旧版本覆盖。
 */
function stopGoal(
  deps: Omit<CommandDeps, 'ws'>,
  conversationId: ConversationId,
  armed: GoalArm,
  how: { action: 'pause' | 'complete' } | { action: 'blocked'; code: string; reason: string },
): void {
  deps.runs.disarm(conversationId)
  const goal = currentGoal(deps.store, conversationId)
  // 目标已被替换或已结束时，无需停止。
  if (!goal || goal.id !== armed.goalId || goalEnded(goal.status)) return

  const result = updateGoal(deps.store, {
    conversationId,
    goalId: goal.id,
    revision: goal.revision,
    ...(how.action === 'blocked'
      ? { action: 'blocked' as const, blockedCode: how.code, blockedReason: how.reason }
      : { action: how.action }),
  })
  if (result.ok) publishGoal(deps, result.goal)
}

/**
 * 排队启动下一轮。**异步排队，而不是同步递归调用 `startRun`**：同步调用会把下一轮的执行栈
 * 嵌套在本轮的 `finally` 中，栈深度持续增加，且下一轮开始时上一轮尚未完成收尾。
 *
 * 用户点击「继续」同样经由此处（`resumeGoal`），不另设启动路径。
 */
function queueGoalRound(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
  reserved: GoalSnapshot,
): void {
  const snapshot = { id: reserved.id, revision: reserved.revision, objective: reserved.objective }
  setTimeout(() => {
    void fireGoalRound(conversationId, deps, snapshot).catch((err) => {
      abortGoalLoop(conversationId, deps, err)
    })
  }, 0)
}

/**
 * 实际启动下一轮。
 *
 * **发起之前重新读取目标**：排队期间用户可能改写、清除或停止了目标。预留版本不一致时**丢弃本次排队**：
 * 按数秒前的版本继续执行时，执行的已不是用户当前的要求。会话已被占用时（用户消息先到）同样不发起：
 * 那一轮结束时照常经过收尾判定。
 */
async function fireGoalRound(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
  reserved: GoalSnapshot,
): Promise<void> {
  const armed = deps.runs.armedOf(conversationId)
  if (!armed || armed.goalId !== reserved.id) return

  const goal = currentGoal(deps.store, conversationId)
  if (
    !goal ||
    goal.id !== reserved.id ||
    goal.revision !== reserved.revision ||
    goal.status !== 'active'
  ) {
    return
  }

  // 没有轮数上限，因此此处没有配额判定：循环的出口在每轮之后的收尾判定中（`settleGoalAfterRun`）。
  await startRun(conversationId, goalRoundPrompt(goal), undefined, deps, undefined, {
    kind: 'goal',
    objective: goal.objective,
  })
}

/**
 * 用户通过 `/goal <条件>` 设立目标，或改写当前目标。**设立目标的唯一入口。**
 *
 * 新建目标或改写当前目标的正文之后，统一交给 `resumeGoal` 转为 active、登记标记、
 * 启动第一轮。**不在此处重复实现这三步**：同一件事的第二份实现终将给出不同结果。
 */
export function setGoal(
  conversationId: ConversationId,
  objective: string,
  deps: Omit<CommandDeps, 'ws'>,
): { ok: true } | { ok: false; message: string } {
  // 启动一轮只检查 run：子 agent 运行中不阻止设立目标，新一轮与子 agent 并行，规则与发送消息相同。
  if (deps.runs.hasRun(conversationId)) {
    return { ok: false, message: '该会话已有任务在执行，请先停止再设立目标' }
  }
  try {
    const existing = currentGoal(deps.store, conversationId)
    // 已结束的目标（达成或清除）没有出边，此时只能新建目标。
    const written =
      !existing || goalEnded(existing.status)
        ? createGoal(deps.store, { conversationId, objective })
        : updateGoal(deps.store, {
            conversationId,
            goalId: existing.id,
            revision: existing.revision,
            action: 'edit',
            objective,
          })
    // 校验（空正文、超长）位于账本中，拒绝原因原样返回给用户；
    // 服务端再复制一份判定会形成两处可能不一致的规则。
    if (!written.ok) return { ok: false, message: written.message }
    publishGoal(deps, written.goal)
    return resumeGoal(conversationId, deps)
  } catch (err) {
    abortGoalLoop(conversationId, deps, err)
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 用户在界面上点击「继续」。
 *
 * **由该函数自行发起一轮**，不等待下一次其他 run 结束：届时用户已等待了不确定的时长，
 * 而界面上没有任何变化。与自动继续使用同一个 `queueGoalRound`。计数从此刻重新开始。
 */
export function resumeGoal(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
): { ok: true } | { ok: false; message: string } {
  if (deps.runs.hasRun(conversationId)) {
    return { ok: false, message: '该会话已有任务在执行' }
  }
  try {
    const goal = currentGoal(deps.store, conversationId)
    if (!goal || goal.status === 'cleared') return { ok: false, message: '该会话没有目标' }

    let live = goal
    if (goal.status !== 'active') {
      const result = updateGoal(deps.store, {
        conversationId,
        goalId: goal.id,
        revision: goal.revision,
        action: 'resume',
      })
      if (!result.ok) return { ok: false, message: result.message }
      live = result.goal
      publishGoal(deps, live)
    }

    // 先解除再登记：计数从此刻重新开始。
    deps.runs.disarm(conversationId)
    engage(deps, conversationId, live)
    queueGoalRound(conversationId, deps, live)
    return { ok: true }
  } catch (err) {
    abortGoalLoop(conversationId, deps, err)
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 用户以 `/goal clear`（或其别名）清除当前目标。正在运行的一轮照常执行完毕，结束时不再评估；
 * 排队中的自动继续与等待中的检查提醒随标记一并作废。没有可清除的目标时返回失败原因。
 */
export function clearGoal(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
): { ok: true } | { ok: false; message: string } {
  try {
    const goal = currentGoal(deps.store, conversationId)
    if (!goal || goalEnded(goal.status)) return { ok: false, message: '该会话没有目标' }
    deps.runs.disarm(conversationId)
    const result = updateGoal(deps.store, {
      conversationId,
      goalId: goal.id,
      revision: goal.revision,
      action: 'clear',
    })
    if (!result.ok) return { ok: false, message: result.message }
    publishGoal(deps, result.goal)
    return { ok: true }
  } catch (err) {
    abortGoalLoop(conversationId, deps, err)
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 用户点击停止，而该会话没有被占用：目标正在等待子 agent 或后台命令。目标转为 paused。
 * 返回是否停止了目标。被占用时不经过此处：中断使该轮收尾，收尾判定转为 paused。
 */
export function pauseWaitingGoal(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
): boolean {
  const arm = deps.runs.armedOf(conversationId)
  if (!arm || deps.runs.hasRun(conversationId)) return false
  try {
    stopGoal(deps, conversationId, arm, { action: 'pause' })
    return true
  } catch (err) {
    abortGoalLoop(conversationId, deps, err)
    return false
  }
}

/**
 * 目标账本读取失败（revision 不连续、非法转移）时的处理：**停止循环并记录错误**。
 *
 * 回放是 fail-closed 的（`store/goals.ts` 直接抛出）。这里既不重试也不丢弃错误：
 * 重试只会把一次损坏变成一连串相同的报错，丢弃则得到一个自行停止、
 * 无法判定成因的循环。
 */
function abortGoalLoop(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
  err: unknown,
): void {
  deps.runs.disarm(conversationId)
  log.error('goal', `目标自动继续已中止：${err instanceof Error ? err.message : String(err)}`, {
    conversationId,
  })
}

function publishGoal(deps: Omit<CommandDeps, 'ws'>, goal: Goal): void {
  deps.bus.publish({ type: 'goal', goal }, goal.conversationId)
}

/** 自动继续的一轮与等待检查共用的开头：标明这是系统消息，并给出完成条件原文。 */
function goalHead(goal: GoalSnapshot): string {
  return ['[自动继续] 本消息由系统发出，不是用户发言。', '', '目标：', goal.objective].join('\n')
}

/**
 * 自动继续的一轮发给模型的消息。
 *
 * 必须写明判定方式：是否达成由评估模型依据对话中已展示的内容判断。不写时模型只在心中核对，
 * 不展示命令输出与文件内容，评估因缺少证据而一直判为未满足。
 */
export function goalRoundPrompt(goal: GoalSnapshot): string {
  return [
    goalHead(goal),
    '',
    '继续推进该目标。每轮结束后由独立的评估模型依据对话中已展示的内容判断目标是否达成：' +
      '命令输出、测试结果、文件内容等证据需要在对话中展示出来，未展示的结果不会被确认。',
  ].join('\n')
}

/** 后台工作等待超过提醒间隔时发给模型的消息：评估在它们结束之前暂停。 */
function goalWaitPrompt(goal: GoalSnapshot, waitedMs: number): string {
  return [
    goalHead(goal),
    '',
    `本会话的子 agent 或后台命令已运行超过 ${Math.round(waitedMs / 60_000)} 分钟，` +
      '目标评估在它们结束之前暂停。检查它们的状态：仍需要的继续等待，不再需要的停止。',
  ].join('\n')
}

/**
 * 在对话循环之外抛出的错误在 `run.error` 中的错误码与正文，`startRun` 与 `compactConversation` 共用。
 *
 * 错误码取抛出处的 `ProviderError.code`（配置错误为 `no_api_key`、`invalid_request` 等），其余为 `internal_error`。
 * 不要硬编码 `internal_error`：错误码供前端决定引导操作，「未配置 key」在 CLI 中报告 no_api_key、在桌面端报告
 * internal_error 时，前端的「去配置」引导不会触发。桌面端用户不一定有终端，无法执行「运行 qy init」，
 * 因此未配置 key 与鉴权失败时附上配置文件路径，用户可以直接打开该文件。
 */
function runErrorOf(err: unknown): { code: ErrorCode; message: string } {
  const pe = err instanceof ProviderError ? err : null
  const base = pe?.message ?? (err instanceof Error ? err.message : String(err))
  return {
    code: pe?.code ?? 'internal_error',
    message:
      pe?.code === 'no_api_key' || pe?.code === 'auth_failed'
        ? `${base}\n配置文件：${configPath()}`
        : base,
  }
}

/**
 * 手动压缩会话。
 *
 * 与自动路径共用同一个 `RuntimeCompaction` 与同一份摘要装配（`makeSummarizer`），
 * 两条入口只有发起原因不同：两套实现终将出现差异，且差异难以发现。
 *
 * 压缩期间占用该会话，与一轮运行使用同一项占用（`runs.reserve`）：期间发送的消息与回执排入队列，
 * 第二次压缩、设立目标与应用更新被拒绝，停止指令中止摘要请求。释放之后按 `startRun` 收尾的同一规则
 * 处理队列与目标：正常结束时发起队首，被停止或失败时条目留在队列；目标经 `settleGoalAfterRun` 收尾，
 * 占用期间到期而被拒绝的目标自动继续（`fireGoalRound`）由此重新发起。压缩不是一轮执行，其后不评估目标。
 * 返回 `ok: false` 表示该会话已被占用，未执行压缩。
 */
export async function compactConversation(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'> & { ws?: CommandDeps['ws'] },
  options?: { trigger?: 'manual' | 'automatic' },
): Promise<{ ok: true } | { ok: false; message: string }> {
  const controller = new AbortController()
  if (!deps.runs.reserve(conversationId, controller)) {
    return { ok: false, message: '该会话正在执行，请先中断再压缩' }
  }
  const recordTrigger = options?.trigger ?? 'manual'
  let stopReason: StopReason | null = null
  try {
    stopReason = await compactReserved(conversationId, deps, controller.signal, recordTrigger)
  } finally {
    deps.runs.release(conversationId)
    deps.runs.resetSteer(conversationId)
    const interrupted = controller.signal.aborted
    const fired =
      !interrupted &&
      !!stopReason &&
      CONTINUABLE.includes(stopReason) &&
      fireFollowUpRound(conversationId, deps)
    settleGoalAfterRun({
      conversationId,
      deps,
      interrupted,
      stopReason,
      code: null,
      detail: null,
      runId: null,
      skipResume: fired,
    })
  }
  return { ok: true }
}

/**
 * 在已占用的会话上执行一次手动压缩，返回写入压缩 run 行的停止原因；未写入 run 行时返回 null。
 *
 * 事件经由总线广播，而不是只返回给发起方：压缩改变了会话此后的行为，
 * 在另一端打开的同一会话必须同步显示。
 */
async function compactReserved(
  conversationId: ConversationId,
  deps: Omit<CommandDeps, 'ws'>,
  signal: AbortSignal,
  recordTrigger: 'manual' | 'automatic',
): Promise<StopReason | null> {
  const emit = (ev: AgentEvent) => deps.bus.publish(ev, conversationId)
  const conversation = getConversation(deps.store, conversationId)
  if (!conversation) throw new Error('会话不存在')
  // 附件的相对路径按会话所属项目解析；未查到时停止并经 `run.error` 报告，与 `startRun` 相同。
  const ws = workspaceOf(deps.store, conversationId)
  if (!ws) {
    emit({
      type: 'run.error',
      runId: '' as RunId,
      code: 'internal_error',
      message: '本会话未找到对应的项目目录，无法压缩',
    })
    return null
  }
  /*
   * 接口、模型与压缩比例在写入 run 之前解析，与轮次启动（`Session.ask`）的顺序相同：配置不合法时没有发生压缩，
   * 不写入 run 行，经 `run.error` 报告，错误码与 `startRun` 同一判定（`runErrorOf`）。不要移到 `createRun` 之后：
   * 下方的 catch 只能以停止原因 `provider_error` 结束该 run，配置错误会显示为模型服务出错。
   * 窗口与密度取自同一份 spec：两个数需要相互比较，取自两份 spec 会形成两份账。
   */
  let adapter: LlmAdapter
  let providerName: string
  let compactPercent: number
  let idleMinTokens: number | undefined
  try {
    adapter = buildAdapter(summaryProfile(deps, conversationId))
    if (!conversation.provider) throw new Error('该会话未记录所属接口，请重新选择模型后继续')
    providerName = conversation.provider
    // 按当前设置解析：手动压缩在两轮之间执行，与下一轮使用同一比例。
    compactPercent = compactPercentFor(deps.config, adapter.spec)
    if (recordTrigger !== 'manual') {
      idleMinTokens = idleCompactionMinTokensFor(deps.config, adapter.spec.provider)
    }
  } catch (err) {
    emit({ type: 'run.error', runId: '' as RunId, ...runErrorOf(err) })
    return null
  }
  // 用户发起的维护操作也有真实的 run，摘要与压缩结果因此写入同一份会话账本。
  const run = createRun(deps.store, {
    conversationId,
    workspaceId: conversation.workspaceId,
    provider: providerName,
    model: conversation.model,
    clientRequestId: `compact:${crypto.randomUUID()}`,
    userMessageId: null,
    messageIdUpperBound: null,
    contextSnapshot: [],
  })
  const runId = run.id
  markRunRunning(deps.store, runId)
  const heartbeat = setInterval(() => touchRun(deps.store, runId), 10_000)
  const clean = (text: string) => redactSecrets(text, collectSecrets(deps.config))
  const stepSeq = 1
  let usageProvider: string | null = null
  const onProgress = (stage: CompactionStage) => {
    recordCompactionStep(deps.store, runId, stepSeq, {
      kind: 'compaction',
      phase: 'started',
      stage,
      manifestRevision: 0,
      compactedMessages: 0,
      trigger: recordTrigger,
    })
    emit({ type: 'compaction', runId, stepSeq, phase: 'started', stage })
  }

  try {
    onProgress('preparing')
    const spec = adapter.spec
    const economicSoftCapTokens = defaultEconomicCapFor(deps.config, spec)
    const route = {
      ...spec,
      providerName,
      providerKind: adapter.kind,
      economicSoftCapTokens,
    }
    const prepareEnvelope = () =>
      panelEnvelopeFor({
        config: deps.config,
        spec,
        kind: adapter.kind,
        providerName,
        member: conversation.parentConversationId !== null,
      })
    const compaction = new RuntimeCompaction({
      store: deps.store,
      conversationId,
      workspaceRoot: ws.rootPath,
      messageIdUpperBound: null,
      preserveAssistantReasoning: spec.chatReasoningProtocol !== 'standard',
      pruneOldTurnReasoning: modelContextPolicy(spec).reasoning.prunableOnRebuild,
      route: { providerName, providerKind: adapter.kind },
      summarySink: new RuntimeSink(deps.store, deps.content, runId),
      summarize: makeSummarizer({
        profile: () => summaryProfile(deps, conversationId),
        effort: () =>
          resolveModel(deps.config, { provider: conversation.provider, model: conversation.model })
            ?.effort,
        signal,
      }),
    })
    // 占用与窗口从会话实时计算：维护操作没有主请求回执，没有实时计量。
    // 面板与触发判定使用同一计量口径（`contextPanel` 的锚点口径），不另建一份账。
    usageProvider = adapter.kind
    run.usage.currency = spec.pricing.currency ?? 'USD'
    const panel = await contextPanel(
      deps.store,
      conversationId,
      route,
      compactPercent,
      prepareEnvelope,
    )
    const measure = await nextRequestMeasure(
      deps.store,
      ws.rootPath,
      conversationId,
      adapter,
      providerName,
    )
    const outcome = await compaction.run({
      onProgress,
      trace: createSummaryTrace(
        requestPersistence(deps.store, deps.config),
        runId,
        0,
        adapter,
        run.usage,
        providerName,
      ),
      trigger: recordTrigger === 'manual' ? 'manual' : 'idle',
      model: spec.id,
      // 手动压缩发生在两轮之间，模型已对最后一批结果作出响应。
      latestUnitSeen: true,
      occupancy: panel.total,
      // 同一面板的两种计量，压缩按二者的比值折算回收量。
      estimatedOccupancy: panel.measured,
      measure,
      contextWindow: spec.contextWindow,
      compactPercent,
      ...(idleMinTokens !== undefined ? { idleMinTokens } : {}),
      economicSoftCapTokens,
      // 与对话循环的压缩相同使用本轮密度：附件中不原生发送的视频不计入。
      density: runDensity(adapter),
      signal,
    })
    const phase =
      outcome.status === 'compacted' ? 'done' : outcome.status === 'skipped' ? 'skipped' : 'failed'
    recordCompactionStep(deps.store, runId, stepSeq, {
      kind: 'compaction',
      phase,
      ...(outcome.status === 'compacted'
        ? { ...compactionRecordOf(outcome.manifest), summarized: outcome.summarized }
        : { manifestRevision: 0, compactedMessages: 0 }),
      ...('reasonCode' in outcome ? { reasonCode: outcome.reasonCode } : {}),
      // 与下方广播的事件取同一原因码：刷新后从记录重建的条目与实时条目一致。
      ...(outcome.status === 'aborted' ? { reasonCode: 'aborted' } : {}),
      ...('message' in outcome && outcome.message ? { message: clean(outcome.message) } : {}),
      trigger: recordTrigger,
      occupancy: panel.total,
      estimatedOccupancy: panel.measured,
      contextWindow: spec.contextWindow,
    })
    // 被停止的压缩按用户中断结束，不记为模型服务出错。
    const stopReason: StopReason =
      outcome.status === 'aborted'
        ? 'user_interrupt'
        : outcome.status === 'failed'
          ? 'provider_error'
          : 'completed'
    finishRun(deps.store, runId, {
      status:
        outcome.status === 'aborted'
          ? 'interrupted'
          : outcome.status === 'failed'
            ? 'failed'
            : 'done',
      stopReason,
      ...('reasonCode' in outcome ? { errorCode: outcome.reasonCode } : {}),
      ...('message' in outcome && outcome.message ? { errorMessage: clean(outcome.message) } : {}),
    })
    if (outcome.status === 'compacted') {
      emit({
        type: 'compaction',
        runId,
        stepSeq,
        phase: 'done',
        manifest: outcome.manifest,
        summarized: outcome.summarized,
        ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}),
      })
      // 手动压缩后没有下一次 request_prepared 事件，必须从刚落库的同一份 manifest
      // 重算并广播；否则模型下一轮已收到压缩投影，面板仍显示压缩前的数值。
      const updated = await contextPanel(
        deps.store,
        conversationId,
        route,
        compactPercent,
        prepareEnvelope,
        { calibrateSwitchedEstimate: true },
      )
      emit({
        type: 'context',
        runId,
        tokens: updated.total,
        limit: updated.limit,
        percent: updated.percent,
        source: updated.source,
        compactAt: updated.compactAt,
        breakdown: updated.breakdown,
        omitted: updated.omitted,
      })
    } else if (outcome.status === 'aborted') {
      emit({ type: 'compaction', runId, stepSeq, phase: 'failed', reasonCode: 'aborted' })
    } else if (outcome.status === 'skipped') {
      // 「没有可压缩的内容」不是失败：用户点击了按钮，必须有反馈，但不能报错。
      emit({ type: 'compaction', runId, stepSeq, phase: 'skipped', reasonCode: outcome.reasonCode })
    } else {
      emit({ type: 'compaction', runId, stepSeq, phase: 'failed', reasonCode: outcome.reasonCode })
    }
    return stopReason
  } catch (err) {
    // `reasonCode` 是**错误码**，不是消息。写入 `err.message.slice(0, 80)` 时，
    // 前端会把该字段直接显示在括号中，异常原文（英文、被截断、带内部标识）
    // 会成为显示给用户的界面文案。分类与 run.error 口径一致：
    // 可识别的使用 ProviderError 的错误码，其余一律为 internal_error。
    const reasonCode = err instanceof ProviderError ? err.code : 'internal_error'
    const message = clean(err instanceof Error ? err.message : String(err))
    recordCompactionStep(deps.store, runId, stepSeq, {
      kind: 'compaction',
      phase: 'failed',
      manifestRevision: 0,
      compactedMessages: 0,
      trigger: recordTrigger,
      reasonCode,
      message,
    })
    finishRun(deps.store, runId, {
      status: 'failed',
      stopReason: 'provider_error',
      errorCode: reasonCode,
      errorMessage: message,
    })
    emit({
      type: 'compaction',
      runId,
      stepSeq,
      phase: 'failed',
      reasonCode,
    })
    return 'provider_error'
  } finally {
    clearInterval(heartbeat)
    // 与普通轮次一样只在结束时记录一次用量；请求明细与长期费用账各自保持原有职责。
    if (usageProvider !== null && run.usage.turns.length > 0) {
      recordUsage(deps.store, {
        kind: 'run',
        runId,
        conversationId,
        workspaceId: conversation.workspaceId,
        model: conversation.model,
        provider: usageProvider,
        inputTokens: run.usage.inputTokens,
        outputTokens: run.usage.outputTokens,
        cachedTokens: run.usage.cachedTokens,
        cacheWriteTokens: run.usage.cacheWriteTokens,
        reasoningTokens: run.usage.reasoningTokens,
        cost: run.usage.cost,
        currency: run.usage.currency,
      })
    }
  }
}

/**
 * 手动压缩使用会话绑定的接口与模型，同名模型不能借用全局默认接口。
 * 画像与轮次同一个函数（`profileOf`）：两条入口的请求使用同一组字段，已下架的模型同样拒绝。
 */
function summaryProfile(
  deps: Pick<CommandDeps, 'store' | 'config'>,
  conversationId: ConversationId,
): ProviderProfile {
  const conversation = getConversation(deps.store, conversationId)
  if (!conversation?.provider) throw new Error(NO_MODEL_MESSAGE)
  return profileOf(deps.config, { provider: conversation.provider, model: conversation.model })
}

// ───────────────────────── HTTP API ─────────────────────────

// ───────────────────────── 辅助 ─────────────────────────
