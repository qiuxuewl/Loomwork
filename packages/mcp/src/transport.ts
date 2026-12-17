/**
 * MCP 的两种传输：本地子进程（stdio）与远端 HTTP（streamable HTTP）。
 *
 * 传输层单独抽象：JSON-RPC 层（握手、游标翻页、id 配对、错误语义）在两种传输下完全相同，
 * 差异只在消息的收发方式。不抽象时需要复制整个 `McpClient`，此后的改动可能只进入
 * 其中一份，这种偏差只会在第三方 server 上暴露。
 *
 * 两种传输的根本差别在于失败类型。stdio 的对端是本进程启动的子进程，它退出时本地立即得知，
 * 且能取得退出码与 stderr。HTTP 的对端不受本机控制：可能未部署、正在重启、鉴权过期，
 * 或网络短暂中断。因此 HTTP 传输的主要职责是区分失败类型：「配置错误」与「对端不可用」
 * 需要给出不同的处理提示，合并为「连接失败」会使用户无法判断原因。
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { currentPath } from '@qywork/agent'
import { createLineFramer, type HttpServerSpec, type StdioServerSpec } from '@qywork/core'
import { bearerChallenge } from './oauth/challenge.ts'

/**
 * stdio 与 SSE 的单行上限（字符）。一条 JSON-RPC 消息占一行，图片以 base64 内嵌其中：
 * 单张图片的上限是 10 MiB（`register.ts` 的 `MAX_IMAGE_BYTES`），base64 后约 1400 万字符。
 * 取 64 Mi 字符，容纳四张达到上限的图片与正文。超过时以溢出原因断开，进行中的请求得到失败。
 */
const MAX_LINE_CHARS = 64 * 1024 * 1024

export interface TransportHandlers {
  onMessage(msg: Record<string, unknown>): void
  /**
   * 传输层永久断开。须附带可读的原因：仅有「未运行」无法用于排查。`cause` 是断开所因的错误，进行中的请求以它失败；
   * 调用方按其类型区分失败（`McpLoginRequiredError`）。
   */
  onClose(reason: string, cause?: Error): void
  onLog?(line: string): void
}

/** HTTP 服务要求 OAuth 登录：未登录，或令牌被拒绝且续期失败。加载失败记录据此标记该服务需要登录。 */
export class McpLoginRequiredError extends Error {}

/** HTTP 传输的 OAuth 令牌来源（`oauth/token.ts` 的 `bearerFor`）。配置中已填写 `Authorization` 请求头的服务没有。 */
export interface McpBearer {
  /** 当前的访问令牌，即将过期时先续期；未登录或续期失败时为 null。 */
  token(): Promise<string | null>
  /** 服务以 401 拒绝了 `rejected`：续期一次，返回新的访问令牌；无法续期时清除令牌并返回 null。 */
  renew(rejected: string): Promise<string | null>
  /** 续期得到的令牌仍被拒绝：清除令牌，该服务需要重新登录。 */
  forget(): void
}

export interface McpTransport {
  start(handlers: TransportHandlers): Promise<void>
  /** 发送一条消息。HTTP 传输下每次发送都是一次实际请求，可能 reject。 */
  send(payload: Record<string, unknown>): Promise<void>
  stop(): Promise<void>
  /** 已经断开时返回原因；连接正常时返回 null。 */
  deadReason(): string | null
  /** 握手完成后通知传输层。HTTP 传输此后的每个请求都须携带协议版本头。 */
  afterInitialize?(protocolVersion: string): void
  /** 客户端已放弃该请求（超时或取消）：结束为它保持的响应流。stdio 没有逐请求的流，不实现。 */
  abandon?(id: number): void
}

// ───────────────────────── stdio ─────────────────────────

/** cmd.exe 的元字符。前置 `^` 后按字面处理。 */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g

/**
 * 把一个参数写成 cmd.exe 命令行中的一项：先按 Windows 的参数解析规则加引号（引号之前与末尾的反斜杠加倍），
 * 再转义 cmd.exe 的元字符。批处理文件以 `%*` 转交参数时，命令行由 cmd.exe 再解析一次，`passes` 取 2。
 */
function cmdQuote(arg: string, passes: 1 | 2): string {
  let out = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`
  for (let i = 0; i < passes; i++) out = out.replace(CMD_META, '^$1')
  return out
}

/**
 * 启动 server 所用的程序与参数。
 *
 * Windows 上先解析出命令对应的文件。可执行文件直接启动，参数由运行时按 Windows 的参数解析规则加引号。
 * 其余文件只能经 cmd.exe 启动（npx 等命令的入口是批处理文件）：命令行在此处逐项转义，并原样传入。
 * 不要改为 `shell: true`：它以空格连接命令与各参数且不加引号，路径或参数含空格时 cmd.exe 把它们拆成多项。
 * 未解析到文件时直接启动原命令，由 spawn 的 error 事件报告。
 */
function launchOf(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform !== 'win32') return { file: command, args, verbatim: false }
  const path = Object.entries(env).findLast(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? ''
  // 与 cmd.exe 的查找顺序相同：先工作目录，后 PATH。
  const file = Bun.which(command, { PATH: `${cwd};${path}`, cwd })
  if (file === null || /\.(exe|com)$/i.test(file)) {
    return { file: file ?? command, args, verbatim: false }
  }
  const passes = /\.(cmd|bat)$/i.test(file) ? 2 : 1
  const line = [cmdQuote(file, 1), ...args.map((arg) => cmdQuote(arg, passes))].join(' ')
  return {
    file: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    verbatim: true,
  }
}

export class StdioTransport implements McpTransport {
  private proc: ChildProcess | null = null
  private stopping: Promise<void> | null = null
  private closed: Promise<void> = Promise.resolve()
  private readonly lines = createLineFramer(MAX_LINE_CHARS)
  private dead: string | null = null
  private handlers: TransportHandlers | null = null
  /**
   * 最近几行 stderr。进程启动后自行退出时（批处理入口调用的程序不存在、server 启动即报错），
   * 只报告 `code=1` 无法排查，实际原因在这几行 stderr 中。
   */
  private readonly stderrTail: string[] = []

  constructor(
    private readonly name: string,
    private readonly spec: StdioServerSpec,
    private readonly cwd: string,
  ) {}

  async start(handlers: TransportHandlers): Promise<void> {
    this.handlers = handlers
    // 不透传宿主环境变量，理由与插件进程相同：`process.env` 中有
    // 用户的 API Key。MCP server 需要自身的凭证时由用户在 mcp.json 中显式配置，
    // 使该 server 能取得的凭证均列在配置中，可供查看。
    const env: Record<string, string> = {
      PATH: currentPath(),
      ...(process.platform === 'win32'
        ? {
            SYSTEMROOT: process.env.SYSTEMROOT ?? '',
            TEMP: process.env.TEMP ?? '',
            APPDATA: process.env.APPDATA ?? '',
          }
        : { HOME: process.env.HOME ?? '/nonexistent' }),
      ...(this.spec.env ?? {}),
    }
    const launch = launchOf(this.spec.command, this.spec.args ?? [], this.cwd, env)
    const proc = spawn(launch.file, launch.args, {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      windowsVerbatimArguments: launch.verbatim,
      windowsHide: true,
      detached: process.platform !== 'win32',
    })
    this.proc = proc
    this.closed = new Promise((done) => proc.once('close', () => done()))

    // stdin 必须注册 error 监听。进程启动后立即退出时（命令不存在、启动即崩溃），
    // `initialize` 通常已经写出，向已关闭的管道写入会抛出 EPIPE，
    // 而没有监听者的 stream error 事件会直接终止宿主进程。
    // 配置错误的 MCP server 不得导致宿主退出。
    // 实际的失败原因由 exit 处理器给出（附带 stderr 末尾几行），此处只需避免宿主崩溃。
    proc.stdin?.on('error', (err: Error) => {
      handlers.onLog?.(`[mcp:${this.name}] 写入失败：${err.message}`)
    })

    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', (chunk: string) => this.onStdout(String(chunk)))
    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', (chunk: string) => {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue
        handlers.onLog?.(`[mcp:${this.name}] ${line}`)
        this.stderrTail.push(line.trim())
        if (this.stderrTail.length > 5) this.stderrTail.shift()
      }
    })
    proc.on('error', (err) => {
      // 命令不存在时 spawn 触发 error 而不是 exit。
      this.dead = `启动失败：${err.message}`
      handlers.onClose(this.dead)
    })
    proc.on('exit', (code, signal) => {
      this.proc = null
      // 推迟一个宏任务再发出关闭通知：`exit` 可能先于最后一批 stderr 送达，
      // 立即通知时原因只有「code=1」，而「命令不存在」位于尚未送达的
      // stderr 中。延迟一个 tick 以取得可用的错误信息。
      setTimeout(() => {
        const detail = this.stderrTail.length ? `：${this.stderrTail.join(' / ')}` : ''
        this.dead = `退出 code=${code} signal=${signal}${detail}`
        handlers.onClose(`MCP server ${this.dead}`)
        // 不要 unref：该定时器负责拒绝进行中的请求；unref 后若进程恰好空闲，
        // 进程可能直接退出，留下永远不 settle 的 promise。
      }, 0)
    })
  }

  async send(payload: Record<string, unknown>): Promise<void> {
    const stdin = this.proc?.stdin
    if (!stdin || stdin.destroyed) throw new Error(this.dead ?? 'MCP server 的 stdin 已关闭')
    // JSON.stringify 不缩进时输出单行，满足「消息体内不得含裸换行」的要求。
    stdin.write(`${JSON.stringify(payload)}\n`)
  }

  /** 等待受管进程树退出及管道关闭；重复关闭共享同一个完成结果。 */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    const proc = this.proc
    this.dead = '已停止'
    this.stopping = (async () => {
      if (proc?.pid !== undefined) {
        if (process.platform === 'win32') {
          await new Promise<void>((done, fail) => {
            const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
              timeout: 5000,
            })
            killer.once('error', fail)
            killer.once('exit', (code) => {
              if (code !== 0 && proc.exitCode === null && proc.signalCode === null)
                fail(new Error(`MCP 进程树关闭失败：${this.name}，taskkill=${code}`))
              else done()
            })
          })
        } else {
          try {
            process.kill(-proc.pid, 'SIGTERM')
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
          }
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let force: ReturnType<typeof setTimeout> | undefined
      try {
        if (proc?.pid && process.platform !== 'win32') {
          const pid = proc.pid
          force = setTimeout(() => {
            try {
              process.kill(-pid, 'SIGKILL')
            } catch {}
          }, 2000)
        }
        await Promise.race([
          this.closed,
          new Promise<never>((_, fail) => {
            timer = setTimeout(
              () => fail(new Error(`MCP 关闭超时：${this.name}，进程资源可能仍被占用`)),
              5000,
            )
          }),
        ])
      } finally {
        clearTimeout(timer)
        clearTimeout(force)
      }
      this.proc = null
    })()
    return this.stopping
  }

  /** 开始停止之后即视为断开：进程退出之前写入的请求只会等到退出时被拒绝。 */
  deadReason(): string | null {
    return this.proc && !this.stopping ? null : (this.dead ?? '进程未启动')
  }

  private onStdout(chunk: string): void {
    const framed = this.lines.push(chunk)
    for (const raw of framed.lines) {
      const line = raw.trim()
      if (!line) continue
      const msg = tryParse(line)
      if (msg) this.handlers?.onMessage(msg)
      // 部分 server 启动时向 stdout 输出 banner。按协议错误处理会使整个连接失败。
      else this.handlers?.onLog?.(`[mcp:${this.name}] ${line}`)
    }
    if (!framed.overflow) return
    this.handlers?.onClose(`MCP server 单行输出超过 ${MAX_LINE_CHARS} 个字符，已断开`)
    this.stop().catch((err: unknown) => {
      this.handlers?.onLog?.(
        `[mcp:${this.name}] ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  }
}

// ───────────────────────── streamable HTTP ─────────────────────────

/**
 * 单次 HTTP 请求的超时。
 *
 * 比 stdio 短：本地进程响应慢通常是仍在执行，远端不响应通常是已不可用。
 * SSE 流开始返回数据后不再受此限制：这是建立连接的超时，
 * 不是整个调用的超时，否则正常的长时间工具调用会被中途切断。
 */
const HTTP_CONNECT_TIMEOUT_MS = 30_000

export class HttpTransport implements McpTransport {
  private sessionId: string | null = null
  private protocolVersion = ''
  private dead: string | null = null
  private handlers: TransportHandlers | null = null
  private stopped = false
  private closing: Promise<void> | null = null
  /** 进行中的请求与 SSE 读取，`id` 是 JSON-RPC 请求的 id（通知没有）。stop() 时须一并中止，否则进程无法退出。 */
  private readonly inflight = new Map<
    AbortController,
    { id: unknown; settled: Promise<void>; finish(): void }
  >()

  constructor(
    private readonly name: string,
    private readonly spec: HttpServerSpec,
    private readonly bearer: McpBearer | null = null,
  ) {}

  async start(handlers: TransportHandlers): Promise<void> {
    this.handlers = handlers
    // 此处不预先建立连接。streamable HTTP 没有「已连接」状态，
    // 第一次 POST（即 initialize）本身就是连通性测试。
    // 额外的连接步骤只会使失败出现在更难解释的位置。
  }

  afterInitialize(protocolVersion: string): void {
    this.protocolVersion = protocolVersion
  }

  async send(payload: Record<string, unknown>): Promise<void> {
    if (this.dead !== null) throw new Error(this.dead)
    const isRequest = payload.id !== undefined && payload.id !== null

    const abort = new AbortController()
    let finish!: () => void
    const settled = new Promise<void>((done) => {
      finish = done
    })
    this.inflight.set(abort, { id: payload.id, settled, finish })
    const timer = setTimeout(() => abort.abort(), HTTP_CONNECT_TIMEOUT_MS)

    let res: Response
    let bearer: boolean
    try {
      ;({ res, bearer } = await this.post(JSON.stringify(payload), abort.signal))
    } catch (err) {
      clearTimeout(timer)
      this.finishRequest(abort)
      throw new Error(this.describeTransportFailure(err))
    }
    clearTimeout(timer)

    if (!res.ok) {
      const text = await safeText(res)
      this.finishRequest(abort)
      /*
       * 带过令牌的 401（续期之后仍被拒绝或无法续期），或未登录时服务给出 Bearer 质询：该服务需要登录。
       * 断开连接：令牌在会话中途失效时，扩展缓存据此重新连接，设置页列为需要登录。
       */
      if (
        res.status === 401 &&
        this.bearer &&
        (bearer || bearerChallenge(res.headers.get('www-authenticate')))
      ) {
        const reason = `MCP server 要求登录（HTTP 401）：在设置的 MCP 页中登录该 server（server「${this.name}」）`
        const error = new McpLoginRequiredError(reason)
        this.dead = reason
        this.handlers?.onClose(reason, error)
        throw error
      }
      const reason = this.describeHttpStatus(res.status, text)
      /*
       * 携带会话 id 时的 404 表示服务端已丢弃该会话，此后携带它的每个请求都得到同一个 404：该连接断开。
       * 不要只抛出而不断开：连接仍报告为可用时，扩展缓存不会重新连接（runtime 的 `refreshEntry` 按 `deadReason` 判定）。
       */
      if (res.status === 404 && this.sessionId) {
        this.dead = reason
        this.handlers?.onClose(reason)
      }
      throw new Error(reason)
    }

    // initialize 的响应头中携带会话 id，必须在读取 body 之前取出：
    // 读取 SSE 会持续到流结束，届时再读取响应头已晚于调用方的后续请求。
    const sid = res.headers.get('mcp-session-id')
    if (sid) this.sessionId = sid

    const type = res.headers.get('content-type') ?? ''

    // 通知没有响应体，规范规定返回 202 Accepted。此处不区分 202 与空响应体，
    // 没有内容即视为发送完成：部分实现返回 200 与空响应体。
    if (!isRequest || res.status === 202) {
      await res.body?.cancel().catch(() => {})
      this.finishRequest(abort)
      return
    }

    if (type.includes('text/event-stream')) {
      // 不要 await：SSE 流会保持打开直到 server 关闭它，而 `send` 的语义
      // 是「消息已发出」。await 时长时间的流会阻塞调用方，
      // 而调用方等待的是该 id 对应的响应，该响应经由 onMessage 送达。
      void this.pumpSse(res, abort, payload.id as string | number)
      return
    }

    const text = await safeText(res)
    this.finishRequest(abort)
    const msg = tryParse(text)
    if (msg) {
      this.handlers?.onMessage(msg)
      return
    }
    // 状态码为 200 但内容不是 JSON-RPC：通常是请求被转到登录页或反向代理的错误页。
    // 静默丢弃时调用方会一直等待到超时，因此合成一条错误响应返回。
    this.handlers?.onMessage({
      jsonrpc: '2.0',
      id: payload.id,
      error: {
        code: -32000,
        message: `响应不是 JSON-RPC（${this.spec.url}）：${text.slice(0, 200) || '空响应'}`,
      },
    })
  }

  /**
   * 发送一次 POST。带 OAuth 令牌时每个请求都携带 `Authorization`；服务以 401 拒绝该令牌时续期一次并重发一次，
   * 不再重复。`bearer` 表示本次发送是否带过令牌。
   */
  private async post(
    body: string,
    signal: AbortSignal,
  ): Promise<{ res: Response; bearer: boolean }> {
    const send = (token: string | null) =>
      fetch(this.spec.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // 两种类型都接受：server 可以返回单条 JSON，也可以返回 SSE 流。
          // 只声明一种时，使用另一种形态的 server 直接返回 406。
          accept: 'application/json, text/event-stream',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
          ...(this.protocolVersion ? { 'mcp-protocol-version': this.protocolVersion } : {}),
          ...(this.spec.headers ?? {}),
        },
        body,
        signal,
      })
    const first = (await this.bearer?.token()) ?? null
    const res = await send(first)
    if (res.status !== 401 || !this.bearer || first === null) return { res, bearer: first !== null }
    // 带过令牌的 401 只按状态码与质询判定，不读取响应体；续期抛出时响应体已释放。
    await res.body?.cancel().catch(() => {})
    const next = await this.bearer.renew(first)
    if (next === null) return { res, bearer: true }
    const retried = await send(next)
    if (retried.status === 401) this.bearer.forget()
    return { res: retried, bearer: true }
  }

  stop(): Promise<void> {
    if (this.closing) return this.closing
    this.stopped = true
    this.dead = '已停止'
    this.handlers?.onClose(this.dead)
    const pending = [...this.inflight.values()].map((request) => request.settled)
    for (const abort of this.inflight.keys()) abort.abort()
    this.closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.all(pending),
          new Promise<never>((_, fail) => {
            timer = setTimeout(
              () => fail(new Error(`MCP 等待进行中的请求结束超时：${this.name}`)),
              3000,
            )
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
      if (this.sessionId) {
        const token = await this.bearer?.token().catch(() => null)
        const response = await fetch(this.spec.url, {
          method: 'DELETE',
          headers: {
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            'mcp-session-id': this.sessionId,
            ...(this.protocolVersion ? { 'mcp-protocol-version': this.protocolVersion } : {}),
            ...(this.spec.headers ?? {}),
          },
          signal: AbortSignal.timeout(3000),
        })
        await response.body?.cancel()
        if (!response.ok && response.status !== 404 && response.status !== 405)
          throw new Error(`MCP 会话关闭失败：HTTP ${response.status}（${this.name}）`)
      }
    })()
    return this.closing
  }

  /** 中止该请求仍在进行的 HTTP 请求或 SSE 读取；读取随之结束，合成的错误响应因待决项已移除而被忽略。 */
  abandon(id: number): void {
    for (const [abort, request] of this.inflight) if (request.id === id) abort.abort()
  }

  private finishRequest(abort: AbortController): void {
    this.inflight.get(abort)?.finish()
    this.inflight.delete(abort)
  }

  deadReason(): string | null {
    return this.dead
  }

  /**
   * 读取一条 SSE 流，将其中每条 JSON-RPC 消息交给 onMessage。
   *
   * 流未返回结果即结束时必须视为失败。该流为 `requestId` 对应的请求打开，正常情况下至少
   * 返回一条携带该 id 的响应。但它也可能不返回任何内容就结束：server 崩溃、反向代理断开
   * 连接、chunked 编码被截断。实测（fixture 中的 `controller.error()`）表明此时 `for await`
   * 不一定抛出异常，而是正常结束。
   *
   * 因此「流已结束」与「流已成功」在传输层无法区分，而调用方仍在等待该 id。
   * 结果是一个完整的请求超时周期（握手时为 30 秒）内没有任何提示，
   * 且看似仍在执行，是最难排查的一类失败。
   *
   * 因此流结束时必须检查该 id 是否已收到响应，未收到时合成一条错误响应
   * 交给 onMessage。
   */
  private async pumpSse(
    res: Response,
    abort: AbortController,
    requestId: string | number,
  ): Promise<void> {
    const body = res.body
    if (!body) {
      this.finishRequest(abort)
      return
    }
    const decoder = new TextDecoder()
    const lines = createLineFramer(MAX_LINE_CHARS)
    let answered = false
    let failure: string | null = null

    try {
      for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
        const framed = lines.push(decoder.decode(chunk, { stream: true }))
        for (const raw of framed.lines) {
          const line = raw.trim()
          if (!line.startsWith('data:')) continue
          const msg = tryParse(line.slice(5).trim())
          if (!msg) continue
          if (msg.id !== undefined && msg.id !== null && String(msg.id) === String(requestId)) {
            answered = true
          }
          this.handlers?.onMessage(msg)
        }
        // 跳出循环即取消响应体；该请求按下方的未答复路径得到失败。
        if (framed.overflow) {
          failure = `单行超过 ${MAX_LINE_CHARS} 个字符`
          break
        }
      }
    } catch (err) {
      failure = this.describeTransportFailure(err)
    } finally {
      this.finishRequest(abort)
    }

    if (answered || this.stopped) return
    this.handlers?.onMessage({
      jsonrpc: '2.0',
      id: requestId,
      error: {
        code: -32000,
        message: failure ? `响应流中断：${failure}` : `响应流在返回结果前结束（${this.spec.url}）`,
      },
    })
  }

  /**
   * 将状态码转换为对应的处理提示。
   *
   * 远端 server 不受本机控制，因此区分「配置错误」与「对端不可用」
   * 是该传输最主要的职责。笼统的「连接失败」会引导用户先排查网络，
   * 而实际原因可能是 token 过期。
   */
  private describeHttpStatus(status: number, body: string): string {
    // 附带 server 名称：一份配置中常有多个远端 server，
    // 不指明 server 的错误信息需要用户逐个排查。
    const tail = `${body.trim() ? `：${body.slice(0, 200)}` : ''}（server「${this.name}」）`
    if (status === 401 || status === 403) {
      return `MCP server 拒绝鉴权（HTTP ${status}）：检查 mcp.json 中该 server 的 headers${tail}`
    }
    if (status === 404) {
      // 携带会话 id 时收到 404 表示服务端已丢弃该会话（重启、过期或切换实例），
      // 不是地址错误。两者的处理方式不同：前者断开后在下一次取得扩展时重新连接，后者修改配置。
      return this.sessionId
        ? `MCP 会话已失效（HTTP 404）：server 可能已重启，下一步开始时重新连接${tail}`
        : `MCP 端点不存在（HTTP 404）：检查 mcp.json 中的 url${tail}`
    }
    if (status === 406) {
      return `MCP server 不接受客户端声明的响应类型（HTTP 406）${tail}`
    }
    if (status >= 500) {
      return `MCP server 内部错误（HTTP ${status}）：故障位于 server 端，与配置无关${tail}`
    }
    return `MCP server 返回 HTTP ${status}${tail}`
  }

  /** fetch 抛出的错误没有状态码，只能依据 code 与错误信息识别。 */
  private describeTransportFailure(err: unknown): string {
    if (err instanceof Error && err.name === 'AbortError') {
      return this.stopped ? '已停止' : `连接超时（${HTTP_CONNECT_TIMEOUT_MS}ms）：${this.spec.url}`
    }
    const code = String((err as { code?: unknown })?.code ?? '')
    const message = err instanceof Error ? err.message : String(err)
    if (/ENOTFOUND|EAI_AGAIN/i.test(`${code} ${message}`)) {
      return `域名解析失败：${this.spec.url}`
    }
    if (/ECONNREFUSED/i.test(`${code} ${message}`)) {
      return `连接被拒绝，server 可能未运行：${this.spec.url}`
    }
    if (/CERT|SSL|TLS/i.test(`${code} ${message}`)) {
      return `TLS 握手失败：${this.spec.url}（自签名证书需要另行信任）`
    }
    return `${message}（${this.spec.url}）`
  }
}

// ───────────────────────── 共用 ─────────────────────────

function tryParse(line: string): Record<string, unknown> | null {
  if (!line) return null
  try {
    const v = JSON.parse(line)
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text()
  } catch {
    return ''
  }
}
