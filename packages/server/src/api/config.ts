/**
 * 配置读写。
 *
 * 没有该接口时，修改配置只有两种方式：手动编辑 JSON，或运行 `qy init` 重新覆盖。
 *
 * 明文凭证不离开本进程：GET 只返回 `hasApiKey` 布尔值，名称形似凭证的请求头只返回屏蔽标记（`REDACTED`）。
 * PUT 时若某档案未携带 apiKey 但标记了 hasApiKey、或请求头的值是屏蔽标记，则沿用已存储的值。否则「打开设置页、
 * 不做修改直接保存」会静默清除用户的凭证，直到下一次调用模型才报错。
 *
 * 经远程访问到达的写入（`ApiDeps.caller`）另有两条限制：不能修改指向本机要执行的程序或命令的字段（`REMOTE_FIXED_FIELDS`，
 * 这些字段不经会话即执行，吊销设备不撤销它们），不能在沿用已保存凭证的同时改变接口地址（否则本机把凭证发往远程设备指定的地址）。
 */

import { createHash } from 'node:crypto'
import {
  configNotices,
  configPath,
  diagnoseConfig,
  diagnoseRunnable,
  loadConfig,
  type QyConfig,
  type StoredProvider,
  saveConfig,
} from '@qywork/runtime'
import { renameConversationProvider } from '@qywork/store'
import { CREDENTIAL_NAME_PATTERN, DEFAULT_ENV_ALLOW, REDACTED, withFileLocks } from '@qywork/tools'
import { type ApiHandler, json } from './types.ts'

/**
 * 配置内容的版本指纹，用于保存时的乐观并发校验（见 PUT 分支）。采用内容哈希而非自增
 * 计数：自增计数需额外持久化并跨重启维护，哈希仅由当前配置内容决定。哈希基于完整配置
 * （含明文 key），故 key 变更亦改变版本。
 */
function configVersion(cfg: QyConfig): string {
  return createHash('sha1').update(JSON.stringify(cfg)).digest('hex').slice(0, 16)
}

/**
 * 接口对外的数据结构：`apiKey` 替换为布尔值 `hasApiKey`，`headers` 随接口下发，名称形似凭证（`CREDENTIAL_NAME_PATTERN`）
 * 的请求头的值替换为屏蔽标记。
 *
 * 请求头随接口往返而不是像 `apiKey` 那样只写：设置页有请求头的编辑入口，
 * 不下发时界面只能显示空值，用户无法看出该接口已带的 `User-Agent` 等放行条件，
 * 一次编辑就会把整份请求头覆盖掉。第三方接口按客户端标识（User-Agent）白名单放行，
 * 请求头因此是配置的一部分，不是只有凭证才放在里面。凭证型请求头以屏蔽标记往返，回写时由 `mergeConfig` 换回原值。
 */
export type RedactedProvider = Omit<StoredProvider, 'apiKey'> & { hasApiKey: boolean }
export type RedactedConfig = Omit<QyConfig, 'providers'> & {
  providers: Record<string, RedactedProvider>
}

/**
 * 明文凭证不离开本进程：移除 `apiKey`，替换为表示是否已配置的布尔值；凭证型请求头的值换为屏蔽标记。
 * `qy config` 输出同一结果。
 */
export function redactConfig(cfg: QyConfig): RedactedConfig {
  const providers: Record<string, RedactedProvider> = {}
  for (const [name, p] of Object.entries(cfg.providers)) {
    const { apiKey, headers, ...rest } = p
    providers[name] = {
      ...rest,
      ...(headers ? { headers: maskHeaders(headers) } : {}),
      hasApiKey: Boolean(apiKey),
    }
  }
  return { ...cfg, providers }
}

function maskHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      CREDENTIAL_NAME_PATTERN.test(name) ? REDACTED : value,
    ]),
  )
}

/** 按名称（不区分大小写）取已保存的请求头的值。 */
function headerValue(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  const key = Object.keys(headers ?? {}).find((k) => k.toLowerCase() === name.toLowerCase())
  return key === undefined ? undefined : headers?.[key]
}

/** 值为屏蔽标记的凭证型请求头：回写时须换回已保存的值。 */
function isMasked(name: string, value: string): boolean {
  return value === REDACTED && CREDENTIAL_NAME_PATTERN.test(name)
}

function maskedHeaderNames(headers: Record<string, string> | undefined): string[] {
  return Object.entries(headers ?? {})
    .filter(([name, value]) => isMasked(name, value))
    .map(([name]) => name)
}

/**
 * 指向本机要执行的程序或命令的配置字段，值为拒绝时的称呼。经远程访问到达的写入不能修改这些字段：它们不经会话即在本机执行
 * （`officePython` 由 Office 环境探测与 Office 工具启动，查询运行环境即执行；`hooks` 在工具执行前后、消息发送时与一轮将结束时执行），
 * 设备被吊销后仍在配置中。配置新增这类字段时加入本表，不在 `remoteRefusal` 中另写判断。
 */
const REMOTE_FIXED_FIELDS: Readonly<Partial<Record<keyof QyConfig, string>>> = {
  officePython: 'Office 使用的 Python',
  hooks: '钩子',
}

/**
 * 经远程访问到达的配置写入不能执行的修改，返回拒绝理由；没有时为 null。
 * - `REMOTE_FIXED_FIELDS` 中的字段：与磁盘上的值不同即拒绝。
 * - 改变接口地址而沿用已保存的 key 或凭证型请求头：本机随即把这些凭证发往设备指定的地址。同时填写新值时不拒绝。
 */
function remoteRefusal(
  current: QyConfig,
  incoming: RedactedConfig,
  rename: { from: string; to: string } | undefined,
): string | null {
  for (const [field, label] of Object.entries(REMOTE_FIXED_FIELDS)) {
    const key = field as keyof QyConfig
    if (JSON.stringify(incoming[key] ?? null) !== JSON.stringify(current[key] ?? null)) {
      return `经远程访问不能修改${label}`
    }
  }
  for (const [name, p] of Object.entries(incoming.providers ?? {})) {
    const prior = current.providers[rename?.to === name ? rename.from : name]
    if (!prior || (p.baseUrl ?? '') === (prior.baseUrl ?? '')) continue
    const keepsKey =
      (p as { apiKey?: string }).apiKey === undefined && p.hasApiKey && Boolean(prior.apiKey)
    const keepsHeader =
      p.headers === undefined
        ? Object.keys(prior.headers ?? {}).some((h) => CREDENTIAL_NAME_PATTERN.test(h))
        : maskedHeaderNames(p.headers).length > 0
    if (keepsKey || keepsHeader) {
      return `经远程访问修改接口 ${name} 的地址时，须重新填写 API Key 与凭证请求头`
    }
  }
  return null
}

/**
 * 将前端提交的脱敏配置合并回真实配置。
 *
 * 接口带 `hasApiKey: true` 但未带 `apiKey` 时，沿用已存储的值。
 * 否则「打开设置页，修改 baseUrl，保存」会把 key 清除为 undefined；保存时没有任何反馈，
 * 下一次调用模型时才失败，此时难以将失败与此前修改的 baseUrl 关联。
 *
 * 显式传入空串表示清除，与未携带区分：前者是用户意图，后者是脱敏的副作用。
 *
 * `apiKey` 必须从 `rest` 中解构出去。若留在 `rest` 中，末尾的
 * `...(apiKey ? { apiKey } : {})` 守卫永远不起作用：清除 key 时传入的空串
 * 仍会随 `rest` 写入 config.json。功能上没有错误（下游把空串视为未配置），
 * 但该守卫失效，而失效的守卫比没有守卫更容易造成误判。
 * `config.test.ts` 锁定该行为。
 */
export function mergeConfig(
  current: QyConfig,
  incoming: RedactedConfig,
  renameProvider?: { from: string; to: string },
): QyConfig {
  const providers: Record<string, StoredProvider> = {}
  for (const [name, p] of Object.entries(incoming.providers ?? {})) {
    const {
      hasApiKey,
      apiKey: explicit,
      headers: submitted,
      ...rest
    } = p as RedactedProvider & { apiKey?: string }
    const source = renameProvider?.to === name ? renameProvider.from : name
    const prior = current.providers[source]?.apiKey
    const apiKey = explicit !== undefined ? explicit : hasApiKey ? prior : undefined
    /*
     * 请求头随接口往返：客户端携带时以它为准（设置页可编辑，空对象表示清除），
     * 未携带时按改名映射沿用已存储的值。后者保留旧客户端与只发送部分字段的调用的行为，
     * 否则它们的一次保存会把已配置的 `User-Agent` 静默清除。
     */
    const stored = current.providers[source]?.headers
    const headers =
      submitted !== undefined
        ? Object.fromEntries(
            Object.entries(submitted).map(([key, value]) => [
              key,
              isMasked(key, value) ? (headerValue(stored, key) ?? value) : value,
            ]),
          )
        : stored
    const kept = headers && Object.keys(headers).length > 0 ? headers : undefined
    providers[name] = {
      ...(rest as StoredProvider),
      ...(apiKey ? { apiKey } : {}),
      ...(kept ? { headers: kept } : {}),
    }
  }
  const merged: QyConfig = { ...current, ...incoming, providers }
  // 远程访问的设置只经 `/api/lan` 写入（远程监听器对该路径返回 404）：以提交的值为准时，设备可经本接口修改二维码中的地址。
  if (current.lanAccess) merged.lanAccess = current.lanAccess
  else delete merged.lanAccess
  /*
   * active、mediaDefaults 与 goalEvaluator 不脱敏，以前端提交的值为准：未携带即表示没有该项
   * （最后一个模型已删除，或评估模型改回与会话相同）。不要用 `{ ...current, ...incoming }` 保留旧值：
   * 删除全部模型后，保存会被 422 拒绝（指向已删除的接口或模型），也无法取消已选的评估模型。
   */
  if (incoming.active) merged.active = incoming.active
  else delete merged.active
  if (incoming.mediaDefaults) merged.mediaDefaults = incoming.mediaDefaults
  else delete merged.mediaDefaults
  if (incoming.goalEvaluator) merged.goalEvaluator = incoming.goalEvaluator
  else delete merged.goalEvaluator
  return merged
}

/**
 * 将进程内的配置就地替换为 `next`。必须就地替换而不是替换引用：`d.config` 被 run、权限、模型解析各处按引用持有。
 *
 * 不要只用 `Object.assign`：它不删除 `next` 中没有的键。已删除的默认模型（`active`、`mediaDefaults`）会留在内存中，
 * 由下一次 GET 返回设置页、随下一次保存提交，被校验以「默认模型不在配置中」拒绝。
 */
function adoptConfig(target: QyConfig, next: QyConfig): void {
  for (const key of Object.keys(target)) {
    if (!(key in next)) Reflect.deleteProperty(target, key)
  }
  Object.assign(target, next)
}

/**
 * 取回一个接口已保存的 API Key，供设置页的「显示」按钮使用。
 *
 * 读接口（`GET /api/config`）仍只返回 `hasApiKey`：明文只在用户点击「显示」时按接口名取回一个，不随配置下发，
 * 不进入界面的配置状态。经远程访问到达的请求不提供本路径（`server.ts` 的远程监听器对它返回 404）：
 * 手机端经云端隧道访问，明文不应离开本机。
 */
export const PROVIDER_KEY_PATH = '/api/config/provider-key'

export const handleConfigApi: ApiHandler = async (url, req, d) => {
  const p = url.pathname

  if (p === PROVIDER_KEY_PATH && req.method === 'POST') {
    const body = (await req.json().catch(() => null)) as { provider?: unknown } | null
    const name = typeof body?.provider === 'string' ? body.provider : ''
    if (!name) return json({ error: 'bad request', message: '缺少 provider' }, 400)
    return withFileLocks([configPath()], async () => {
      // 与读接口相同，从磁盘读取：返回的是当前保存的 key，不是进程启动时的。
      adoptConfig(d.config, await loadConfig())
      const apiKey = d.config.providers[name]?.apiKey
      if (!apiKey) return json({ error: 'not found', message: '该接口没有保存 API Key' }, 404)
      return json({ apiKey })
    })
  }

  if (p === '/api/config' && req.method === 'GET') {
    return withFileLocks([configPath()], async () => {
      /*
       * 每次都从磁盘读取，不返回进程启动时的配置。
       *
       * 保存流程是「读取完整配置 → 修改一项 → 整体写回」，此处返回的内容会被下一次 PUT
       * 写入文件。若返回启动时的配置，进程运行期间由其他来源写入文件的改动
       * （`qy probe` 写入的校准结果、手动编辑的 JSON、另一个 Loomwork 实例）会在用户下一次
       * 修改任意设置项时被整体覆盖，且没有提示。
       *
       * 进程内不存在仅在内存中、磁盘上没有的配置状态：全仓只有 `writeConfig` 写入 `d.config`，
       * 它在写入前读取磁盘、写入后落盘，因此整体替换不会丢失字段。
       */
      adoptConfig(d.config, await loadConfig())
      return json({
        path: configPath(),
        config: redactConfig(d.config),
        // 客户端保存时回传该值，服务端据此检测读取与写入之间配置是否被其他位置修改（见 PUT）。
        version: configVersion(d.config),
        notices: configNotices(d.config),
        // 保存时拒绝结构不合法的配置（`diagnoseConfig`）；未配置 key 只显示、不阻止保存（`diagnoseRunnable`）。
        // 设置页将两者合并为一列显示；PUT 只依据前者返回 422，见下。
        problems: [...diagnoseConfig(d.config), ...diagnoseRunnable(d.config)],
        // `envAllowList` 留空时实际生效的名单。设置页将其作为占位符显示；
        // 不下发时界面只能显示「留空使用默认名单」，无法得知名单内容。
        defaultEnvAllowList: DEFAULT_ENV_ALLOW,
      })
    })
  }

  if (p === '/api/config' && req.method === 'PUT') {
    const body = (await req.json().catch(() => null)) as {
      config?: RedactedConfig
      baseVersion?: string
      renameProvider?: { from: string; to: string }
    } | null
    if (!body?.config) return json({ error: 'bad request', message: '缺少 config' }, 400)
    const incoming = body.config
    const result = await writeConfig(d.config, (current) => {
      /*
       * 乐观并发校验：多个客户端同时修改时，后发起的写入基于修改前的完整配置，整体回写
       * 会覆盖前一次已保存的字段（典型为 API Key）。基线版本不一致时拒绝，由客户端重新
       * 读取并重放本次修改。未携带 baseVersion 的旧客户端不受此校验限制。
       *
       * 比较基准是磁盘上的当前内容（`writeConfig` 先读取磁盘）。不要只与进程内的配置比较：它只在 GET 时刷新，
       * 两次请求之间其他进程（`qy probe`、另一个 Loomwork 实例）写入文件的改动会被整体覆盖。
       */
      if (typeof body.baseVersion === 'string' && body.baseVersion !== configVersion(current)) {
        return json({ error: 'conflict', message: '配置已在其他位置修改，已基于最新内容重试' }, 409)
      }
      const rename = body.renameProvider
      if (
        rename !== undefined &&
        (!rename ||
          typeof rename.from !== 'string' ||
          typeof rename.to !== 'string' ||
          !rename.from.trim() ||
          !rename.to.trim() ||
          rename.from === rename.to ||
          !Object.hasOwn(current.providers, rename.from) ||
          Object.hasOwn(current.providers, rename.to) ||
          Object.hasOwn(incoming.providers ?? {}, rename.from) ||
          !Object.hasOwn(incoming.providers ?? {}, rename.to))
      ) {
        return json(
          { error: 'invalid', message: '接口重命名无效：原名称不存在或新名称已被使用' },
          422,
        )
      }
      // 新名称不能靠 hasApiKey 推断旧密钥来源；缺少改名关系时拒绝保存，避免静默丢失。
      if (
        Object.entries(incoming.providers ?? {}).some(
          ([name, provider]) =>
            provider.hasApiKey &&
            !('apiKey' in provider) &&
            !Object.hasOwn(current.providers, name) &&
            rename?.to !== name,
        )
      ) {
        return json({ error: 'invalid', message: '无法保留接口密钥，请重新加载设置后重试' }, 422)
      }
      // 屏蔽标记只能换回已保存的值：该请求头没有已保存的值时拒绝，不把标记写入配置。
      for (const [name, provider] of Object.entries(incoming.providers ?? {})) {
        const stored = current.providers[rename?.to === name ? rename.from : name]?.headers
        const missing = maskedHeaderNames(provider.headers).filter(
          (h) => headerValue(stored, h) === undefined,
        )
        if (missing.length) {
          return json(
            { error: 'invalid', message: `无法保留请求头 ${missing.join('、')} 的值，请重新填写` },
            422,
          )
        }
      }
      const refused = d.caller === 'remote' ? remoteRefusal(current, incoming, rename) : null
      if (refused) return json({ error: 'forbidden', message: refused }, 403)
      return mergeConfig(current, incoming, rename)
    })
    if (result instanceof Response) return result
    if ('problems' in result) return json({ error: 'invalid', problems: result.problems }, 422)
    // 接口改名后，记录旧名的会话改为新名并逐一广播：会话按记录的接口发送，不改时它们的下一轮按不存在的接口失败。
    // 角色与画布卡写在各工作区的文件中，不在此改写；它们在派发与生成时报告接口不存在。
    if (body.renameProvider) {
      const { from, to } = body.renameProvider
      for (const conv of renameConversationProvider(d.store, from, to)) {
        d.bus.publish(
          {
            type: 'conversation.updated',
            conversationId: conv.id,
            provider: conv.provider,
            model: conv.model,
            title: conv.title,
            mode: conv.mode,
            updatedAt: conv.updatedAt,
          },
          conv.id,
        )
      }
    }
    return json({ ok: true, config: redactConfig(d.config), notices: configNotices(d.config) })
  }

  return null
}

/**
 * 配置的唯一写入路径：按文件加锁 → 读取磁盘上的当前内容 → 由 `change` 生成新配置 → 校验 → 落盘 → 就地替换运行中的配置。
 * 设置页保存与云端登录、退出都经此写入；不要在其他位置调用 `saveConfig` 或修改运行中的配置对象。
 *
 * - 加锁使读取、比较与落盘不被另一次写入穿插；只原子替换文件不够，两次写入仍可能都读取到旧内容并同时通过校验。
 * - 只依据 `diagnoseConfig`（结构不合法）拒绝。不要加入 `diagnoseRunnable`：未配置 key 是配置中间态，
 *   拒绝会使「新增接口 → 新增模型 → 再填写 key」这一流程无法完成。结构不合法时不落盘：写入后 CLI 将无法启动。
 * - `change` 返回 Response 时不写入，原样返回该 Response（版本冲突等拒绝）。
 * - 落盘后调用 `watchConfig` 为该配置对象登记的回调；没有修改时不调用。
 */
export async function writeConfig(
  live: QyConfig,
  change: (current: QyConfig) => QyConfig | Response,
): Promise<{ config: QyConfig } | { problems: string[] } | Response> {
  return withFileLocks([configPath()], async () => {
    adoptConfig(live, await loadConfig())
    const next = change(live)
    if (next instanceof Response) return next
    // 返回原对象表示没有修改，不写入文件。
    if (next === live) return { config: live }
    const problems = diagnoseConfig(next)
    if (problems.length) return { problems }
    await saveConfig(next)
    adoptConfig(live, next)
    watchers.get(live)?.()
    return { config: live }
  })
}

const watchers = new WeakMap<QyConfig, () => void>()

/**
 * 登记配置落盘后的回调，按运行中的配置对象登记，每个对象一个。
 * 回调在 `writeConfig` 内调用，因此全部写入方都会触发，调用方不需要各自通知。
 */
export function watchConfig(live: QyConfig, onWritten: () => void): void {
  watchers.set(live, onWritten)
}
