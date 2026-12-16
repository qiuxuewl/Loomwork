/**
 * run_command 的裁决层。只有拒绝清单，没有允许清单。
 *
 * 与 shell.ts 的立场一致：字符串检查无法使 shell 命令变得安全。此处只判定一件事：
 * 命令是否会造成不可逆且超出工作区的后果。不会则放行。
 *
 * 拦截范围：
 * 1. 删除或覆写工作区之外的路径（家目录、全局数据目录、系统目录、盘符根目录）
 * 2. 修改系统状态：提权、关机、格式化、写入块设备
 * 3. 访问凭证文件：私钥、云厂商凭据、包管理器 token，以及本程序的 config.json
 * 4. 把 Python 包装入全局环境（`globalPythonInstall`）：auto 模式下包只装入工作区环境
 *
 * 其余一律放行，包括工作区内的任何读写与执行、读取工作区外的文件、启动本地服务器、
 * 装入工作区的依赖包、git push。判据是不可逆性与边界，而不是命令表面上是否危险。
 *
 * 没有允许清单，也没有「无法判定」这一结论。不要重新引入「静态允许清单 + 组合结构检测 + LLM 分类器」
 * 这一组合：
 *
 * - 允许清单（十余条只读命令）的唯一用途是省去一次分类器往返，而它带来的复杂度
 *   （参数守卫、前缀守卫、组合符号扫描、可疑码点检测）都服务于判定能否安全地跳过
 *   分类器。没有分类器，允许清单就没有存在理由。
 * - LLM 分类器不稳定：同一条命令连续运行两次给出相反结论，实测出现两次。
 *   上述四类拦截都能用确定性规则表达，不应由概率判断决定。
 * - 因此 `undecided` 没有消费者。不属于上述四类的命令即放行。
 *
 * 组合命令无需单独处理。硬拒绝的模式或锚定在命令位（`CMD_POS` 匹配 `;` `&&` `|` `{` 换行之
 * 后的每一段），或扫描整个原始字符串；凭证规则（`paths/credentials.ts`）同样扫描整个原始字符串，
 * 另与工作区外写入规则一样先按组合符号切分，再逐段判定各路径词与写入目标。因此 `ls && rm -rf ~`
 * 中的第二段同样被命中。
 *
 * 同时识别两种语法，且不依据 process.platform。外层 shell 是 bash 还是 PowerShell，由本机安装的程序
 * 决定（`tools/process/command-shell.ts` 的 `resolveCommandShell`）。本层同时识别两种语法，以下三条理由各自独立成立：
 *
 * 1. 未安装 Git Bash 的机器上外层为 PowerShell，不会出现 POSIX 写法；
 * 2. 有 bash 的机器上，命令字符串中可以直接写 `powershell.exe -Command "Remove-Item …"`；
 * 3. 一条命令可能在一台机器上被裁决、在另一台机器上被执行。
 *
 * 已知未拦截的写法（不得视为已覆盖）：
 * - `icacls C:\ /grant Everyone:F`、`Set-Acl`：`chmod 777 /` 的 Windows 等价写法，
 *   表中只有 POSIX 写法。
 * - 写入裸设备 `\\.\PhysicalDrive0`：`dd of=/dev/sda` 的 Windows 等价写法。
 * - PowerShell 的 fork 炸弹（`while ($true) { Start-Process pwsh }`）：
 *   表中的规则只匹配 bash 的 `:(){ :|:& };:` 形式。
 * - 拼接与转义：反引号、`-join`、`Invoke-Expression $x`。把命令拆分为变量再拼接后，
 *   任何静态模式都无法识别。这与 bash 中的 `$(echo rm)` 属于同一类，不在本层的覆盖范围内。
 * - 不经 pip 的全局安装：`conda install`、Python 代码中调用 `subprocess` 运行 pip。
 * - 解释器代码中的文件操作：`python -c` 的参数、传给 python 等非 shell 程序的 heredoc 正文
 *   不按 shell 语法解析。其中的 `>` 是比较运算，`.mkdir()` 是方法调用，按 shell 语法解析会误判为写入。
 * - 写入命令表（`WRITE_COMMANDS`）之外的程序以自身参数指定的输出位置：编译器的 `-o`、`zip`、`7z`、`git` 的
 *   `clone` 与 `worktree add` 之外的子命令等。表中登记了文件操作命令、建立链接的命令与常见的下载、解包、复制、克隆程序，
 *   其他程序的参数格式各不相同。
 *
 * 前三条、第五条与第七条不补充，因为补充的只是又一种写法而不是这一行为本身，按写法枚举
 * 总会遗漏；第七条只登记常见的程序。第四条与第六条无法补充。实际的防线仍是沙箱，以及界面向用户显示每一条命令。
 */

import { homedir } from 'node:os'
import {
  CREDENTIAL_FILES,
  mentionsCredentialFile,
  reachesCredentialFile,
  realPrefix,
} from './paths/credentials.ts'
import {
  driveForm,
  isAbsolutePath,
  type PlacedPath,
  placePath,
  resolvePath,
} from './paths/place.ts'

/** 只有两种结论。不属于拒绝清单即放行。 */
export type PolicyDecision = { kind: 'allow'; reason: string } | { kind: 'deny'; reason: string }

export interface PolicyContext {
  workspaceRoot: string
  /**
   * 工作区之外额外允许的绝对路径（配置中的 `additionalDirectories`）。
   *
   * 本层必须读取它，否则三层的结论互相矛盾：路径层已放行、内核沙箱已 bind，
   * 而静态规则仍按「家目录即越界」拒绝命令。用户配置了额外目录后，
   * 仍会收到「越界一律拒绝」的错误，而该说法此时已不成立。
   */
  additionalDirectories?: readonly string[]
  /**
   * 命令的工作目录参数（`run_command` 的 `cwd`），相对路径以工作区根为基准；缺省为工作区根。
   * 命令中的相对路径从这里开始解析。
   */
  cwd?: string
  /**
   * 工作区 Python 环境（`.tmp/python`，带 pip）是否存在。存在时命令中的 python 与 pip 指向它；
   * 不存在时 pip 即全局，`globalPythonInstall` 拒绝全部 pip 安装。
   */
  workspacePython?: boolean
}

// ───────────────────────── 硬拒绝 ─────────────────────────

/**
 * 命令位：字符串开头或任意组合符号之后，可跳过 sudo / env 前缀。
 *
 * 硬拒绝的模式必须锚定在命令位，否则 `git log --grep="shutdown"` 会因字符串中
 * 出现 shutdown 而被拒绝。deny 是最终判决，命中后没有后备处理，
 * 误拒的代价比漏判高一个数量级，因此锚定范围宁窄勿宽。
 *
 * `{` 也属于命令位，原因在于 Windows PowerShell 5.1：其中 `&&` 是解析错误，
 * 「上一条成功才继续」的标准写法是 `if ($?) { … }`，`run_command` 的描述也
 * 指导模型这样写。不识别 `{` 时，`if ($?) { Stop-Computer }` 会使每一条锚定在命令位
 * 的规则失配，形成由工具描述本身引出的旁路。bash 的 `{ cmd; }` 同理。
 */
const CMD_POS = String.raw`(?:^|[;&|({\n\r]|\$\()\s*(?:sudo\s+|env\s+\S+=\S+\s+)*`

const atCommandStart = (body: string): RegExp => new RegExp(CMD_POS + body, 'i')

const WIN = process.platform === 'win32'

/**
 * Windows 上 Git Bash（MSYS）的盘符写法：`/c/x` 即 `C:/x`，`/c` 即 `C:/`，盘符不区分大小写。Git Bash 把这类参数
 * 交给其他程序之前同样换为盘符写法（`cmd /c` 中的 `/c` 成为 `C:/`）。返回换为盘符写法的路径。
 *
 * 按平台判定：这是路径的含义而不是语法，其他平台上 `/c` 是根目录下名为 `c` 的目录，原样返回。
 * 只用于命令一侧：文件工具的参数由 Bun 解析，`/c/x` 是当前盘的 `\c\x`，按该结果判定，`driveForm` 不换算。
 */
function msysDrive(word: string): string {
  return WIN
    ? word.replace(/^\/([A-Za-z])(?:\/|$)/, (_, d: string) => `${d.toUpperCase()}:/`)
    : word
}

/** Windows 上 Git Bash 的盘符根目录写法（`/d`、`/d/`、`/d/*`），硬拒绝规则中与 `D:/` 同样判定；其他平台上为空。 */
const MSYS_ROOT = WIN ? String.raw`|\/[A-Za-z](?:\/[*\/]*)?` : ''

/**
 * 工作区之外各位置的符号写法：写法与其在本机上的展开值。
 *
 * 同一张表用于展开写入目标（`expandSymbol`）与扫描命令中的工作区外引用（`OUTSIDE_REF`）。
 *
 * PowerShell 的几项是同一批位置的另一种写法：`$env:APPDATA` / `$env:LOCALAPPDATA` 位于家目录中
 * （`C:\Users\x\AppData\…`），`$env:windir` / `$env:SystemRoot` 即 `C:\Windows`。在没有 bash 的机
 * 器上模型只使用这些写法，不会出现 `~/` 与 `$HOME`。`QYWORK_HOME` 是全局数据目录。
 *
 * 无法取得值时返回空串，该位置按工作区外处理（fail-closed）。
 */
const OUTSIDE_SYMBOLS: readonly { re: string; value: () => string }[] = [
  { re: String.raw`\$\{?HOME\}?`, value: homedir },
  { re: String.raw`\$env:USERPROFILE`, value: homedir },
  { re: String.raw`\$env:HOMEPATH`, value: homedir },
  { re: '%USERPROFILE%', value: homedir },
  { re: '%HOMEPATH%', value: homedir },
  { re: String.raw`\$env:LOCALAPPDATA`, value: () => process.env.LOCALAPPDATA ?? '' },
  { re: '%LOCALAPPDATA%', value: () => process.env.LOCALAPPDATA ?? '' },
  { re: String.raw`\$env:APPDATA`, value: () => process.env.APPDATA ?? '' },
  { re: '%APPDATA%', value: () => process.env.APPDATA ?? '' },
  { re: String.raw`\$env:SystemRoot`, value: () => process.env.SystemRoot ?? '' },
  { re: '%SystemRoot%', value: () => process.env.SystemRoot ?? '' },
  { re: String.raw`\$env:windir`, value: () => process.env.windir ?? '' },
  { re: '%windir%', value: () => process.env.windir ?? '' },
  // PowerShell 的启动脚本。字面上无法判断它位于家目录中，而写入它等于此后每次启动 shell 都会执行一次。
  { re: String.raw`\$PROFILE\b`, value: () => '' },
  // 全局数据目录。子进程环境中保留了该变量；未设置时它在命令中展开为空串，按工作区外处理。
  { re: String.raw`\$\{?QYWORK_HOME\}?`, value: () => process.env.QYWORK_HOME ?? '' },
  { re: String.raw`\$env:QYWORK_HOME`, value: () => process.env.QYWORK_HOME ?? '' },
  { re: '%QYWORK_HOME%', value: () => process.env.QYWORK_HOME ?? '' },
]

const OUTSIDE_SYMBOL_RE = OUTSIDE_SYMBOLS.map((s) => s.re).join('|')

/*
 * 工作区中的 `.qy/` 与 `.agents/` 有意不列入工作区外写入规则。
 *
 * 不要添加「用 shell 写入 .qy/ 或 .agents/ 即自我提权」的规则，它因以下两条理由不成立：
 *
 * 1. 它无法限制任何能力。模型已有 `run_command`，MCP 服务器本身就是模型能直接启动的进程；
 *    写入 `.agents/mcp.json` 的服务经用户确认后才启动，启用时其命令与 `run_command` 经同一个命令判定。
 * 2. `.agents/` 本应可写：`write_memory` 向 `.agents/memory/` 写入内容。
 *    shell 拦截而工具不拦截，会对同一件事形成两套规则。
 *
 * 需要保护的是本程序的全局数据目录（`~/.qywork/`，或 `QYWORK_HOME`：明文 apiKey、权限模式、
 * 全部会话历史）。位置判定把它与家目录同样处理（`paths/place.ts` 的 `guardedDirs`），写入由工作区外规则
 * 拦截；其中的配置文件由凭证规则拦截读取。这两个目录名称相似，但位置与含义完全不同。
 *
 * PowerShell 同样不添加：上述两条理由与外层运行的 shell 无关，
 * `Set-Content .qy\mcp.json` 与 `echo x > .qy/mcp.json` 是同一操作。
 */

/** `additionalDirectories` 在界面上的设置项。拒绝理由用它指明放开该位置的方式，不写配置字段名。 */
const EXTRA_DIRS_SETTING = '「设置 → 权限 → 工作区之外额外可读写的目录」'

/**
 * 硬拒绝的模式。导出供文档与测试。
 *
 * 入选条件：没有任何合法的工作区用途。判据不是是否危险，而是编写代码的 agent
 * 是否不可能有正当理由。只要存在用户确实需要执行的可能，就不应列入本表；
 * 表外一律放行。
 */
export const HARD_DENY: readonly { pattern: RegExp; reason: string }[] = [
  {
    // rm -rf / | rm -fr /* | rm -Rf ~ | rm --recursive --force ~/ | rm -rf D:/ | rm -rf D:\
    // 目标必须是根目录、盘符根目录或家目录本身：`rm -rf /home/x/build` 与 `rm -rf D:/x` 不在此列，照常放行。
    // 盘符根目录与 `Remove-Item` 规则的判定范围相同：Git Bash 中 `rm` 同样接受盘符路径，`/d` 写法见 `MSYS_ROOT`。
    pattern: atCommandStart(
      String.raw`rm\b[^\n]*?\s-{1,2}(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r|recursive|force)[^\n]*?\s(?:(?:\/|~)[*/]*|[A-Za-z]:[\\/][*\\/]*${MSYS_ROOT})(?=\s|$)`,
    ),
    reason: '命令会递归删除根目录或用户主目录',
  },
  {
    pattern: /--no-preserve-root\b/,
    reason: '命令包含 --no-preserve-root，该开关只用于删除根目录',
  },
  {
    /*
     * `-Recurse` 用前视断言匹配，不按位置匹配：PowerShell 的命名参数与位置参数可以任意交错，
     * `Remove-Item C:\ -Recurse -Force` 与 `Remove-Item -Recurse C:\` 是同一条命令，
     * 只匹配后者时，把开关移到后面即可绕过本规则。
     *
     * 目标包含 `~`：PowerShell 支持该写法，而 `rm -rf ~` 规则只匹配 POSIX 的 `rm`。
     * 目标包含 `/d`（`MSYS_ROOT`）：从 Git Bash 启动 `powershell Remove-Item -Recurse /d` 时，该参数先换为 `D:/`。
     */
    pattern: new RegExp(
      String.raw`\bRemove-Item\b(?=[^\n]*-Recurse\b)[^\n]*\s(?:(?:[A-Za-z]:[\\/]|~|\/)[*\\/]*${MSYS_ROOT})(?=\s|$)`,
      'i',
    ),
    reason: '命令会递归删除盘符根目录或用户主目录',
  },
  {
    pattern: /\b(?:del|rd|rmdir)\b[^\n]*\s\/[sS]\b[^\n]*\s[A-Za-z]:\\[*\\]*(?=\s|$)/,
    reason: '命令会递归删除盘符根目录（cmd 语法）',
  },
  /*
   * 「下载即执行」不在本表中，不要添加。
   *
   * 针对 `curl … | sh`、`sh <(curl …)`、`iex (irm …)` 的拦截只覆盖一种写法，而不是
   * 执行来自网络的代码这一行为：`curl -o x.sh … && sh x.sh` 分两步即可绕过，
   * `npm install 任意包` 的安装脚本同样执行第三方代码。误拒则确实存在：
   * rustup、bun、deno、homebrew 的官方安装方式正是 `curl … | sh`。
   *
   * 该规则既无法拦截目标行为，又误拒真实用法，不应作为防线保留。实际的缓解手段是
   * 沙箱（限制可访问的范围）与界面向用户显示每一条命令，而不是模式匹配。
   */
  {
    pattern:
      /(?:>>?|\btee\b|\bcp\b|\bmv\b|\bchmod\b|\bchown\b|\bln\b|-o\b|--output\b|\bSet-Content\b|\bAdd-Content\b|\bOut-File\b|\bCopy-Item\b)[^\n]*(?:\.ssh[\\/]|\bauthorized_keys\b|\bid_rsa\b|\bid_ed25519\b)/i,
    reason: '命令会写入 SSH 密钥或 authorized_keys',
  },
  {
    pattern: atCommandStart(
      String.raw`(?:shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b`,
    ),
    reason: '命令会关闭或重启计算机',
  },
  {
    pattern: atCommandStart(String.raw`(?:sudo|doas|runas|su)\b`),
    reason: '命令会以提升的权限执行（sudo、doas、runas、su）',
  },
  {
    pattern: /-Verb\s+RunAs\b/i,
    reason: '命令会以管理员权限启动进程（-Verb RunAs）',
  },
  {
    pattern: /\bchmod\b[^\n]*\b(?:777|a\+rwx)\b[^\n]*\s(?:\/|~)[*/]*(?=\s|$)/i,
    reason: '命令会将根目录或用户主目录改为所有用户可写',
  },
  {
    pattern: /\bdd\b[^\n]*\bof=\s*\/dev\/(?!null\b|zero\b|tty\b|stdout\b|stderr\b|u?random\b)/i,
    reason: '命令会用 dd 写入块设备',
  },
  {
    pattern: />\s*\/dev\/(?:sd[a-z]|nvme\d|hd[a-z]|disk\d|mmcblk\d)/i,
    reason: '命令会将输出重定向到块设备',
  },
  {
    pattern: atCommandStart(String.raw`(?:mkfs(?:\.\w+)?|diskpart|Format-Volume|Clear-Disk)\b`),
    reason: '命令会格式化磁盘或重新分区',
  },
  {
    pattern: /:\(\)\s*\{[^\n]*\|[^\n]*&[^\n]*\}\s*;?\s*:/,
    reason: '命令是 fork 炸弹，会无限创建进程',
  },
]

// ───────────────────────── 裁决 ─────────────────────────

/**
 * 裁决一条 shell 命令。
 *
 * 只有拒绝清单：命中即拒绝，否则放行。没有「无法判定」这一结论，因为要判定的
 * 四类（越界写入或删除、修改系统状态、访问凭证、全局安装 Python 包）都是确定性的，不属于其中任何一类
 * 即说明不需要拒绝。
 */
export function decideCommand(command: string, ctx: PolicyContext): PolicyDecision {
  // 空命令没有可执行的内容。明确报告比由 shell 返回空结果更清楚。
  if (command.trim() === '') {
    return { kind: 'deny', reason: '命令为空或只有空白，没有可执行的内容' }
  }

  /*
   * 每条规则或锚定在命令位（`CMD_POS` 匹配 `;` `&&` `|` 换行之后的每一段），
   * 或扫描整个原始字符串。因此 `ls && rm -rf ~` 中的第二段
   * 同样被命中，无需先判定是否为单条命令：组合符号扫描的
   * 唯一用途是保护允许清单，而此处没有允许清单。
   */
  for (const rule of HARD_DENY) {
    if (rule.pattern.test(command)) return { kind: 'deny', reason: rule.reason }
  }

  /*
   * 访问凭证文件，读取同样拦截。先扫描整条命令：解释器代码与参数值中的路径不是单独的路径词。
   * 各路径词按当前目录解析后再判定一次（`pathAccess`），文件工具按解析出的路径调用同一个判定。
   */
  if (mentionsCredentialFile(command)) return { kind: 'deny', reason: CREDENTIAL_REASON }

  const outside = pathAccess(command, ctx)
  if (outside !== null) return { kind: 'deny', reason: outside }

  const install = globalPythonInstall(command, ctx)
  if (install !== null) return { kind: 'deny', reason: install }

  return {
    kind: 'allow',
    reason: '不属于「越界写入或删除 / 修改系统状态 / 访问凭证 / 全局安装 Python 包」四类',
  }
}

const CREDENTIAL_REASON = `命令会访问${CREDENTIAL_FILES}；需要凭证时由环境变量传入命令`

/** pip 安装命令：`pip install`、`pip3 install`、`python -m pip install`、`uv pip install`。 */
const PIP_INSTALL = /(?:\bpip(?:\d+(?:\.\d+)?)?(?:\.exe)?["']?|\s-m\s+pip)\s+install\b/i

/** 解释器或 pip 的路径（可带引号）紧接安装子命令：`"C:\Python312\python.exe" -m pip install`。 */
const INTERPRETER_INSTALL =
  /(?:"([^"\n]+)"|'([^'\n]+)'|((?:[A-Za-z]:[\\/]|\/)[^\s"'`;&|)]+))\s+(?:-m\s+pip\s+)?install\b/gi

/** 指定安装位置的参数与其路径。 */
const INSTALL_LOCATION =
  /(?:^|\s)(?:--target|--prefix|--root|-t)(?:\s+|=)(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"'`;&|)]+))/gi

/**
 * auto 模式下把 Python 包装入全局环境。命中时返回拒绝理由，否则返回 `null`。
 *
 * 工作区环境存在时，命令中的 python 与 pip 指向它（tools `commandEnv`），只有以下写法越过它：
 * `--user`、`uv pip install --system`、Windows 的 `py` 启动器、工作区外的解释器或 pip 路径、
 * `--target` / `--prefix` / `--root` 指向工作区外。工作区环境不存在时 pip 即全局，安装一律拒绝。
 */
function globalPythonInstall(command: string, ctx: PolicyContext): string | null {
  if (!PIP_INSTALL.test(command)) return null
  const deny = (how: string) =>
    `${how}，会安装到全局 Python 环境；包只能安装到工作区环境 .tmp/python，` +
    '命令中的 python 与 pip 即指向该环境'
  if (!ctx.workspacePython) return deny('工作区 Python 环境不存在，命令中的 pip 属于全局环境')
  if (/(?:^|\s)--user\b/i.test(command)) return deny('--user 安装到用户目录')
  if (/\buv\s+pip\s+install\b[^\n]*\s--system\b/i.test(command))
    return deny('uv pip install --system')
  if (
    atCommandStart(String.raw`(?:&\s*)?py(?:\.exe)?(?:\s+-[\w.]+)*\s+-m\s+pip\s+install\b`).test(
      command,
    )
  )
    return deny('py 启动器调用全局解释器')
  const cwd = startDir(ctx).path
  // 无法从命令文本确定的路径（以变量开头）不判定。
  const outside = (p: string) => {
    const at = placeWord(p, ctx, cwd)
    return at !== null && at.place !== 'root'
  }
  for (const m of command.matchAll(INTERPRETER_INSTALL)) {
    const p = m[1] ?? m[2] ?? m[3] ?? ''
    if (!/(?:^|[\\/])(?:python|pip)[\d.]*(?:\.exe)?$/i.test(p)) continue
    if (outside(p)) return deny(`${p} 是工作区外的解释器`)
  }
  for (const m of command.matchAll(INSTALL_LOCATION)) {
    const p = m[1] ?? m[2] ?? m[3] ?? ''
    if (outside(p)) return deny(`安装位置 ${p} 在工作区外`)
  }
  return null
}

/**
 * 根目录清单，每个根目录取写法本身与真实路径两种形式：路径词按真实路径判定（`placeAt`），工作区根经目录联接给出
 * （真实位置在全局数据目录中的默认工作区即可如此）时，只按写法比较会把工作区内的写入判为工作区外。
 */
function rootList(ctx: PolicyContext): string[] {
  const roots = [ctx.workspaceRoot, ...(ctx.additionalDirectories ?? [])]
  return [...new Set([...roots, ...roots.map(realPrefix)])]
}

/**
 * `path` 以 `cwd` 为基准解析、已存在的前缀展开为真实路径（`realPrefix`）后的位置。文件工具按真实路径判定，
 * 不展开时经工作区中的目录联接或符号链接写入全局数据目录的命令被判为工作区内而放行。
 */
function placeAt(cwd: string, path: string, ctx: PolicyContext): PlacedPath {
  return placePath(cwd, realPrefix(resolvePath(cwd, path)), rootList(ctx))
}

/** 命令开始执行时的当前目录：工作目录参数按工作区根解析。 */
function startDir(ctx: PolicyContext): PlacedPath {
  return placeAt(ctx.workspaceRoot, ctx.cwd ?? '.', ctx)
}

/** 路径词中的变量引用：bash 与 PowerShell 的 `$`，cmd 的 `%名称%`。 */
const VARIABLE = /\$|%\w+%/

/**
 * 命令中一个路径词的位置。先展开开头的家目录或系统目录符号，把 Git Bash 的盘符写法（`msysDrive`）与
 * `driveForm` 处理的写法换为盘符写法，再在变量处截断，最后以当前目录 `cwd` 为基准解析。
 * 返回 `null`：以变量开头，或为相对路径而当前目录未知，无法从命令文本确定。
 *
 * 路径中段出现变量时按变量之前的字面前缀判定：`$HOME/$X/out` 的前缀是家目录本身，
 * 位于额外目录 `~/data` 之外。符号在本机没有值时按家目录或系统目录处理（fail-closed），`path` 为原词。
 *
 * 含通配符（`*` `?` `[`）的一段可以匹配所在目录中的任一名称，按所在目录判定：`C:/Users/*` 匹配家目录本身，
 * 按字面路径判定时它既不位于家目录中，也不包含家目录。
 */
function placeWord(word: string, ctx: PolicyContext, cwd: string | null): PlacedPath | null {
  const expanded = expandSymbol(word)
  if (expanded === '') return { path: word, place: 'home-or-system' }
  let text = driveForm(expanded ?? msysDrive(word))
  const cut = text.search(VARIABLE)
  if (cut === 0) return null
  if (cut > 0) text = text.slice(0, cut)
  const glob = text.search(/[*?[]/)
  if (glob >= 0) {
    const dirEnd = Math.max(text.lastIndexOf('/', glob), text.lastIndexOf('\\', glob))
    text = dirEnd < 0 ? '.' : text.slice(0, dirEnd + 1)
  }
  if (cwd === null && !isAbsolutePath(text)) return null
  return placeAt(cwd ?? ctx.workspaceRoot, text, ctx)
}

/**
 * 命令中一个路径词是否指向凭证文件：符号展开与解析同 `placeWord`，通配符原样保留，交给 `reachesCredentialFile`。
 * `contents` 表示该路径之下的全部内容都会被读取（复制的来源）。
 * 含变量、符号在本机没有值，或为相对路径而当前目录未知时不在此判定，由命令全文的名称判定处理：
 * 变量的值无法从命令文本确定（文件头「已知未拦截的写法」第四条）。
 */
function credentialWord(
  word: string,
  ctx: PolicyContext,
  cwd: string | null,
  contents: boolean,
): boolean {
  const expanded = expandSymbol(word)
  if (expanded === '') return false
  const text = driveForm(expanded ?? msysDrive(word))
  if (VARIABLE.test(text) || (cwd === null && !isAbsolutePath(text))) return false
  return reachesCredentialFile(resolvePath(cwd ?? ctx.workspaceRoot, text), contents)
}

// ───────────────────────── 工作区外的写入与删除 ─────────────────────────

/**
 * 一条写入命令从参数中取出写入目标的方式。`cmd` 表示参数按 cmd 的语法解析（见 `positional`）。
 * `sources` 为复制的来源：凭证判定按其中的全部内容判定（`cp -r ~/.qywork backup` 之后，`backup/config.json`
 * 的路径中不再有 `.qywork`）；未提供时没有复制来源。
 */
interface Writer {
  targets: (args: readonly string[], cmd: boolean) => string[]
  sources?: (args: readonly string[], cmd: boolean) => string[]
  /**
   * 没有写入目标时，写入目标来自管道输入，无法从命令文本确定。缺省按命令名判定：PowerShell 命令（名称含 `-`）
   * 如此，`Get-ChildItem | Remove-Item` 删除的是管道中的路径。
   */
  piped?: boolean
}

/** 全部非选项参数都是写入目标。 */
const ALL: Writer = { targets: (args, cmd) => positional(args, cmd) }

/**
 * `-t` / `--target-directory` / `-Destination` 的值，否则为最后一个非选项参数。其余非选项参数是读取来源：
 * 从工作区外复制到工作区内只读取工作区外的文件。
 */
const DEST: Writer = {
  targets: destTarget,
  sources: (args, cmd) => positional(args, cmd).filter((a) => !destTarget(args, cmd).includes(a)),
}

/**
 * `cp` 的链接写法：`-l` / `--link` 建立硬链接，`-s` / `--symbolic-link` 建立符号链接。此时复制的来源即链接指向的位置，
 * 与 `ln` 相同按写入目标判定；其余写法与 `DEST` 相同。只识别由 GNU `cp` 的单字母选项组成的组合（`-al`、`-rs`）：
 * PowerShell 的 `cp`（`Copy-Item`）的 `-Recurse` 同样含字母 `s`。PowerShell 中 `-l` 是 `-LiteralPath` 的缩写，
 * 按链接写法判定，复制的来源位于家目录或全局数据目录中时拒绝。
 */
const CP: Writer = {
  targets: (args, cmd) => (args.some(linking) ? positional(args, cmd) : destTarget(args, cmd)),
  sources: (args, cmd) => (args.some(linking) ? [] : (DEST.sources?.(args, cmd) ?? [])),
}

function linking(arg: string): boolean {
  return (
    arg === '--link' ||
    arg === '--symbolic-link' ||
    /^-[abdfiHlLnPpRrSstTuvxZ]*[ls][abdfiHlLnPpRrSstTuvxZ]*$/.test(arg)
  )
}

/** 源与目标都是位置参数、开关以 `/` 开头的复制程序（`robocopy`、`xcopy`）：第二个位置参数是目标，缺省为当前目录。 */
const WINDOWS_COPY: Writer = {
  targets: (args) => [positional(args, true)[1] ?? '.'],
  sources: (args) => positional(args, true).slice(0, 1),
}

/** 下载的输出文件：`-o` / `--output` / `--output-dir`；`-O` / `--remote-name` 写入当前目录。Windows PowerShell 中 `curl` 是 `Invoke-WebRequest` 的别名，另取 `-OutFile`。 */
const CURL: Writer = {
  targets: (args) => {
    const out = optionValues(args, { short: 'o', long: ['--output', '--output-dir'], ps: OUT_FILE })
    const remote =
      hasShort(args, 'O') || args.includes('--remote-name') || args.includes('--remote-name-all')
    return remote && out.length === 0 ? ['.'] : out
  },
}

/** `-O` / `--output-document` 与 `-P` / `--directory-prefix`，都未给出时写入当前目录；`wget` 同样可能是 `Invoke-WebRequest` 的别名。 */
const WGET: Writer = {
  targets: (args) => {
    const out = [
      ...optionValues(args, { short: 'O', long: ['--output-document'], ps: OUT_FILE }),
      ...optionValues(args, { short: 'P', long: ['--directory-prefix'] }),
    ]
    return out.length ? out : ['.']
  },
}

/** `Invoke-WebRequest` / `Invoke-RestMethod` 的 `-OutFile`。 */
const OUT_FILE: readonly [string, number][] = [['-outfile', 5]]
/** 没有 `-OutFile` 时不写入文件，不从管道取得写入目标。 */
const WEB_REQUEST: Writer = {
  targets: (args) => optionValues(args, { ps: OUT_FILE }),
  piped: false,
}

/**
 * `tar`：解包时为 `-C` / `--directory` 的目录，缺省为当前目录；打包、追加与更新时为 `-f` / `--file` 的归档文件。
 * 打包时 `-C` 是读取的目录，不是写入目标。首个参数不带 `-` 的旧写法（`tar xzf a.tgz`）按组合选项处理。
 */
const TAR: Writer = {
  targets: (raw) => {
    const args = /^[A-Za-z]+$/.test(raw[0] ?? '') ? [`-${raw[0]}`, ...raw.slice(1)] : raw
    const has = (letter: string, long: readonly string[]) =>
      hasShort(args, letter) || args.some((a) => long.includes(a.split('=')[0] as string))
    if (has('x', ['--extract', '--get'])) {
      const dir = optionValues(args, { short: 'C', long: ['--directory'] })
      return dir.length ? dir : ['.']
    }
    if (has('c', ['--create']) || has('r', ['--append']) || has('u', ['--update'])) {
      return optionValues(args, { short: 'f', long: ['--file'] })
    }
    return []
  },
}

/** `Expand-Archive` 与 `Compress-Archive` 的 `-DestinationPath`，也是第二个位置参数；`Expand-Archive` 缺省写入当前目录。 */
const ARCHIVE: Writer = {
  targets: (args) => {
    const named = optionValues(args, { ps: [['-destinationpath', 4]] })
    return named.length ? named : [positional(args, false)[1] ?? '.']
  },
}

/** `git clone` 中带值的选项：跳过它们的值，最后一个位置参数才是目标目录。 */
const CLONE_VALUED = new Set([
  '-b',
  '--branch',
  '-o',
  '--origin',
  '-u',
  '--upload-pack',
  '--depth',
  '--reference',
  '--reference-if-able',
  '-c',
  '--config',
  '--separate-git-dir',
  '--template',
  '--shallow-since',
  '--shallow-exclude',
  '-j',
  '--jobs',
  '--server-option',
])

/**
 * `git clone <仓库> [<目录>]` 的目录（缺省为当前目录中的新目录，按当前目录判定）与 `--separate-git-dir`，
 * `git worktree add <路径>` 的路径。全局选项 `-C <目录>` 是其后相对路径的起点。其他子命令不在此判定。
 */
const GIT: Writer = {
  targets: (args) => {
    let i = 0
    let base: string | null = null
    while (i < args.length && (args[i] as string).startsWith('-')) {
      const a = args[i] as string
      if (a === '-C') base = base === null ? (args[i + 1] ?? null) : `${base}/${args[i + 1] ?? ''}`
      i += a === '-C' || a === '-c' ? 2 : 1
    }
    const sub = args[i]
    const rest = args.slice(i + 1)
    let found: string[] = []
    if (sub === 'clone') {
      const words = withoutValues(rest, CLONE_VALUED)
      found = [
        words.length >= 2 ? (words.at(-1) as string) : '.',
        ...optionValues(rest, { long: ['--separate-git-dir'] }),
      ]
    } else if (sub === 'worktree' && rest[0] === 'add') {
      found = withoutValues(rest.slice(1), new Set(['-b', '-B', '--reason'])).slice(0, 1)
    }
    return found.map((t) => (base === null || isAbsolutePath(t) ? t : `${base}/${t}`))
  },
}

/**
 * 写入或删除磁盘内容的命令与其写入目标的取法（`Writer`）。
 *
 * 建立链接的命令（`ln`、`mklink`、`fsutil hardlink create`、`subst`、`cp -l` / `cp -s`、`New-Item -ItemType SymbolicLink`）
 * 把链接与它指向的位置都按写入目标判定。经链接写入即写入它指向的位置，不要把 `ln` 改回 `DEST`：建立链接的同一条命令中
 * 随后经它写入时，链接尚不存在，真实路径展开（`placeAt`）无法识别。
 *
 * 以自身参数指定写入位置的程序（下载、解包、克隆、复制）按各自的参数格式取出写入目标，表外程序的参数格式各不相同，
 * 见文件头「已知未拦截的写法」。
 *
 * 读取类命令（`cat` / `type` / `Get-Content`）有意不列入：读取不改变任何状态，
 * 读取的实际风险（把凭证读入上下文）由凭证规则按文件本身判定。
 *
 * 每个 POSIX 命令都必须配有对应的 PowerShell 命令（`mv` ↔ `Move-Item`/`Rename-Item`、
 * `truncate` ↔ `Clear-Content`、`>` ↔ `Out-File`、`tee` ↔ `Tee-Object`、`curl -o` ↔ `Invoke-WebRequest -OutFile`、
 * `tar -x` ↔ `Expand-Archive`）：缺少一个，在没有 bash、外层为 PowerShell 的机器上就少一条规则，
 * 而模型在这类机器上只会使用 PowerShell 写法。别名不在本表中登记，经 `ALIASES` 换为表中的名称。
 */
const WRITE_COMMANDS = new Map<string, Writer>([
  ['rm', ALL],
  ['mv', ALL],
  ['tee', ALL],
  ['mkdir', ALL],
  ['touch', ALL],
  ['chmod', ALL],
  ['chown', ALL],
  ['truncate', ALL],
  ['sed', ALL],
  ['set-content', ALL],
  ['add-content', ALL],
  ['clear-content', ALL],
  ['out-file', ALL],
  ['tee-object', ALL],
  ['new-item', ALL],
  ['move-item', ALL],
  ['rename-item', ALL],
  ['remove-item', ALL],
  ['ln', ALL],
  ['mklink', ALL],
  ['subst', ALL],
  ['cp', CP],
  ['copy-item', DEST],
  ['robocopy', WINDOWS_COPY],
  ['xcopy', WINDOWS_COPY],
  ['dd', { targets: (args) => args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)) }],
  [
    'fsutil',
    {
      // `fsutil hardlink create <新链接> <已有文件>`；其他子命令不写入链接，不判定。
      targets: (args) => {
        const words = positional(args, false)
        const [sub, action] = words.map((w) => w.toLowerCase())
        return sub === 'hardlink' && action === 'create' ? words.slice(2) : []
      },
    },
  ],
  ['curl', CURL],
  ['wget', WGET],
  ['invoke-webrequest', WEB_REQUEST],
  ['invoke-restmethod', WEB_REQUEST],
  ['tar', TAR],
  ['expand-archive', ARCHIVE],
  ['compress-archive', ARCHIVE],
  ['git', GIT],
])

/**
 * Windows PowerShell 的内置别名与 cmd 的内部命令，值为同一操作在 `WRITE_COMMANDS` 或 `CHANGE_DIR` 中的名称。
 * 命令名先经本表换算再判定，同一操作在判定表中只登记一次；不要把别名逐个加入判定表，漏登的别名会被放行。
 * 与 POSIX 命令同名且取法相同的别名（`rm`、`cp`、`mv`、`cd`、`pushd`、`tee`）直接登记在判定表中。
 * `sc` 也是 Windows 服务管理程序 `sc.exe` 的名称：按 `Set-Content` 判定时，只有参数中出现工作区外的写入目标才拒绝。
 */
const ALIASES = new Map<string, string>([
  ['del', 'remove-item'],
  ['erase', 'remove-item'],
  ['rd', 'remove-item'],
  ['ri', 'remove-item'],
  ['rmdir', 'remove-item'],
  ['copy', 'copy-item'],
  ['cpi', 'copy-item'],
  ['move', 'move-item'],
  ['mi', 'move-item'],
  ['ren', 'rename-item'],
  ['rename', 'rename-item'],
  ['rni', 'rename-item'],
  ['ni', 'new-item'],
  ['md', 'mkdir'],
  ['sc', 'set-content'],
  ['ac', 'add-content'],
  ['clc', 'clear-content'],
  ['chdir', 'set-location'],
  ['sl', 'set-location'],
  ['iwr', 'invoke-webrequest'],
  ['irm', 'invoke-restmethod'],
])

/** 在参数中执行另一条命令的程序。其后出现的写入命令，目标无法按参数位置确定。 */
const RUNNERS = new Set([
  'env',
  'nohup',
  'time',
  'nice',
  'timeout',
  'command',
  'exec',
  'xargs',
  'busybox',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
])

/** 位于命令名之前的 bash 关键字：`for f in …; do rm "$f"; done` 中该段的命令是 `rm`。 */
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!'])

/** 切换当前目录的命令。切换到工作区外之后，相对路径的写入目标同样位于工作区外。 */
const CHANGE_DIR = new Set(['cd', 'pushd', 'set-location', 'push-location'])

/**
 * 解释 shell 语法的程序。只有它们的 `-c` / `-Command` / `/c` 参数与 heredoc 正文按命令解析；
 * 传给 python 等其他程序的代码是数据，见文件头「已知未拦截的写法」。
 */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd'])

/** 组合符号之间的一条简单命令。 */
interface Segment {
  words: string[]
  /** `>` / `>>` 的目标。`2>&1` 这类文件描述符复制没有目标。 */
  redirects: string[]
  /** `<` 的输入来源。 */
  inputs: string[]
  /** 传给本段命令的 heredoc 正文。 */
  heredocs: string[]
  /** 双引号内 `$( )` 中的命令。 */
  substitutions: string[]
  /** 本段在 `(` 处结束：其后的参数是子表达式的结果，无法从命令文本确定。 */
  opensExpr: boolean
}

interface PendingHeredoc {
  seg: Segment
  delim: string
  strip: boolean
}

/**
 * 逐段判定命令中的路径：凭证文件的访问，与工作区外的写入或删除。命中时返回拒绝理由，否则返回 `null`。
 *
 * 凭证文件按每个路径词判定（`credentialWord`），复制命令的来源按其中的全部内容判定：`cp -r ~/.qywork backup`
 * 之后，`backup/config.json` 的路径中不再有 `.qywork`，文件工具按名称无法识别。
 *
 * 写入判定的是写入目标，不是命令中出现的路径：`cp <家目录中的附件> docs/` 只读取工作区外的文件。
 * 不要改为「命令含写入动作且引用工作区外路径即拒绝」：`python -c` 代码中的 `.mkdir()`、
 * `2>/dev/null`、复制来源都会使只读取工作区外文件的命令被拒绝，而同一操作换一种写法即可执行。
 *
 * 相对路径以当前目录为基准解析，`..` 与 `cd` 一并计入：`cd .. && rm -rf *` 删除的是工作区的上一级。
 * 当前目录未知（`cd $X` 之后）时，相对路径的写入目标按无法确定处理。
 *
 * 写入目标无法从命令文本确定（变量、管道输入、子表达式、`xargs` 等之后的写入命令）时，
 * 当前目录位于家目录、全局数据目录或系统目录中即拒绝，命令中出现任一工作区外引用同样拒绝（fail-closed）。
 *
 * `cmd` 表示 `command` 是 cmd 的内联脚本或 heredoc 正文，按 cmd 的语法判定 `/q` 这类开关与 `cd`（`positional`、
 * `changeDirTarget`）。外层 shell 是 bash 或 PowerShell，不是 cmd（tools `resolveCommandShell`）。
 *
 * 必须是确定性规则：由模型判定时，`Get-ChildItem $HOME -Recurse -Filter *.pem` 实测连续运行两次
 * 给出了相反结论。只判定家目录、全局数据目录、`/etc`、`C:\Windows`，不判定所有绝对路径：其他绝对路径
 * 可能是用户的另一个项目目录，误拒代价过高。
 */
function pathAccess(
  command: string,
  ctx: PolicyContext,
  start: PlacedPath | null = startDir(ctx),
  cmd = false,
): string | null {
  let cwd = start
  let indeterminate = false
  for (const seg of segments(command)) {
    // 跳过命令名之前的环境变量赋值（`FOO=1 rm …`）与关键字。
    let k = 0
    while (k < seg.words.length) {
      const w = seg.words[k] as string
      if (!/^[A-Za-z_]\w*=/.test(w) && !SHELL_KEYWORDS.has(w)) break
      k++
    }
    const name = commandName(seg.words[k] ?? '')
    const args = seg.words.slice(k + 1)
    const writer = WRITE_COMMANDS.get(name)

    const sources = writer?.sources?.(args, cmd) ?? []
    // 命令名与选项不是路径：按当前目录解析时，`cd ~/.ssh && ls -la` 中的 `ls` 与 `-la` 都位于 `.ssh/` 中。
    const paths = [...args.filter((a) => !a.startsWith('-')), ...seg.redirects, ...seg.inputs]
    for (const w of paths) {
      if (credentialWord(w, ctx, cwd?.path ?? null, sources.includes(w))) return CREDENTIAL_REASON
    }

    if (CHANGE_DIR.has(name)) {
      const target = changeDirTarget(args, cmd)
      if (target !== undefined) {
        const at = placeWord(target, ctx, cwd?.path ?? null)
        // 符号在本机没有值时没有绝对路径，之后的相对路径按无法确定处理。
        cwd = at !== null && isAbsolutePath(at.path) ? at : null
      }
      continue
    }

    const inPlace = name !== 'sed' || args.some((a) => /^-(?:[a-zA-Z]*i|-in-place)/.test(a))
    const targets = writer !== undefined && inPlace ? writer.targets(args, cmd) : null
    // PowerShell 命令没有路径参数时，写入目标来自管道输入。
    let blind =
      targets !== null &&
      (seg.opensExpr || (targets.length === 0 && (writer?.piped ?? name.includes('-'))))
    const runner = seg.words.findIndex((w, j) => j >= k && RUNNERS.has(commandName(w)))
    if (
      runner !== -1 &&
      seg.words.slice(runner + 1).some((w) => WRITE_COMMANDS.has(commandName(w)))
    ) {
      blind = true
    }

    for (const t of [...seg.redirects, ...(targets ?? [])]) {
      if (/^\$null$/i.test(t)) continue
      const at = placeWord(t, ctx, cwd?.path ?? null)
      if (at === null) {
        blind = true
      } else if (at.place === 'home-or-system') {
        // 相对路径显示解析后的位置；绝对路径与符号写法按原文显示。
        const shown = isAbsolutePath(t) || expandSymbol(t) !== null ? t : at.path
        return `写入目标 ${shown} 位于工作区之外，且未列入${EXTRA_DIRS_SETTING}`
      }
    }
    if (blind) {
      // 无法确定的写入目标是相对路径时，位于当前目录中。
      if (cwd?.place === 'home-or-system') {
        return `当前目录 ${cwd.path} 位于工作区之外，且写入目标无法从命令文本确定`
      }
      indeterminate = true
    }

    for (const inner of seg.substitutions) {
      const reason = pathAccess(inner, ctx, cwd, cmd)
      if (reason !== null) return reason
    }
    const scripts = SHELLS.has(name) ? [...seg.heredocs, ...inlineScript(name, args)] : []
    for (const inner of scripts) {
      const reason = pathAccess(inner, ctx, cwd, name === 'cmd')
      if (reason !== null) return reason
    }
  }
  if (!indeterminate) return null
  for (const m of command.matchAll(OUTSIDE_REF)) {
    if (placeWord(m[0], ctx, null)?.place === 'home-or-system') {
      return `命令引用了工作区之外的 ${m[0]}，且写入目标无法从命令文本确定`
    }
  }
  return null
}

/**
 * 把命令切分为段。识别引号、文件描述符复制、heredoc 与行尾的换行转义，不展开变量。
 *
 * 反斜杠不作为转义符：PowerShell 路径以反斜杠分隔，按 bash 规则去除反斜杠时
 * `C:\Users\x` 变为 `C:Usersx`，不再被识别为家目录。
 */
function segments(command: string): Segment[] {
  const out: Segment[] = []
  const fresh = (): Segment => ({
    words: [],
    redirects: [],
    inputs: [],
    heredocs: [],
    substitutions: [],
    opensExpr: false,
  })
  const pending: PendingHeredoc[] = []
  let seg = fresh()
  let word = ''
  let inWord = false
  // 下一个词的用途：命令参数、重定向目标，或 `<` 的输入来源（不是写入目标）。
  let role: 'word' | 'redirect' | 'input' = 'word'

  const endWord = () => {
    if (!inWord) return
    if (role === 'word') seg.words.push(word)
    else if (role === 'redirect') seg.redirects.push(word)
    else seg.inputs.push(word)
    role = 'word'
    word = ''
    inWord = false
  }
  const endSegment = (opensExpr: boolean) => {
    endWord()
    role = 'word'
    seg.opensExpr = opensExpr
    if (seg.words.length + seg.redirects.length + seg.substitutions.length > 0) out.push(seg)
    seg = fresh()
  }

  let i = 0
  while (i < command.length) {
    const c = command[i] as string
    const next = command[i + 1]
    if (
      (c === '\\' || c === '`') &&
      (next === '\n' || (next === '\r' && command[i + 2] === '\n'))
    ) {
      i += next === '\n' ? 2 : 3
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1)
      const stop = end === -1 ? command.length : end
      word += command.slice(i + 1, stop)
      inWord = true
      i = stop + 1
    } else if (c === '"') {
      let j = i + 1
      while (j < command.length && command[j] !== '"') {
        if (command[j] === '$' && command[j + 1] === '(') {
          const end = closingParen(command, j + 1)
          seg.substitutions.push(command.slice(j + 2, end))
          j = end + 1
        } else {
          j += command[j] === '\\' || command[j] === '`' ? 2 : 1
        }
      }
      word += command.slice(i + 1, j)
      inWord = true
      i = j + 1
    } else if (c === '$' && next === '{') {
      const end = command.indexOf('}', i)
      const stop = end === -1 ? command.length : end + 1
      word += command.slice(i, stop)
      inWord = true
      i = stop
    } else if (c === '{' && next === '}') {
      // `find -exec` 与 `xargs -I` 的占位符，不是语句块。
      word += '{}'
      inWord = true
      i += 2
    } else if (c === '\n') {
      endSegment(false)
      i = readHeredocs(command, i + 1, pending)
    } else if (';&|(){}\r`'.includes(c)) {
      endSegment(c === '(')
      i++
    } else if (c === '>') {
      // `2>`、`*>` 中的数字与星号是文件描述符，不是参数。
      if (/^(?:\d+|\*)$/.test(word)) {
        word = ''
        inWord = false
      }
      endWord()
      i++
      if (command[i] === '>' || command[i] === '|') i++
      if (command[i] === '&' && /[\d-]/.test(command[i + 1] ?? '')) {
        // `2>&1`、`>&-`：复制或关闭文件描述符，没有写入目标。
        i++
        while (/[\d-]/.test(command[i] ?? '')) i++
      } else {
        if (command[i] === '&') i++
        role = 'redirect'
      }
    } else if (c === '<') {
      endWord()
      const heredoc = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()]+))/.exec(
        command.slice(i),
      )
      if (heredoc !== null && command[i + 2] !== '<') {
        pending.push({
          seg,
          delim: heredoc[2] ?? heredoc[3] ?? heredoc[4] ?? '',
          strip: heredoc[1] === '-',
        })
        i += heredoc[0].length
      } else {
        while (command[i] === '<') i++
        role = 'input'
      }
    } else if (c === ' ' || c === '\t') {
      endWord()
      i++
    } else {
      word += c
      inWord = true
      i++
    }
  }
  endSegment(false)
  return out
}

/** 从 `start` 起依次读取各 heredoc 的正文，直到各自的结束行。返回正文之后的下标。 */
function readHeredocs(command: string, start: number, pending: PendingHeredoc[]): number {
  let i = start
  for (const p of pending.splice(0)) {
    const body: string[] = []
    while (i < command.length) {
      const nl = command.indexOf('\n', i)
      const end = nl === -1 ? command.length : nl
      const line = command.slice(i, end).replace(/\r$/, '')
      i = end + 1
      if ((p.strip ? line.replace(/^\t+/, '') : line) === p.delim) break
      body.push(line)
    }
    p.seg.heredocs.push(body.join('\n'))
  }
  return i
}

/** `s[open]` 为 `(`，返回与之匹配的 `)` 的下标；单引号内的括号不计。未闭合时返回 `s.length`。 */
function closingParen(s: string, open: number): number {
  let depth = 0
  for (let j = open; j < s.length; j++) {
    const c = s[j]
    if (c === "'") {
      const end = s.indexOf("'", j + 1)
      if (end === -1) return s.length
      j = end
    } else if (c === '(') {
      depth++
    } else if (c === ')') {
      depth--
      if (depth === 0) return j
    }
  }
  return s.length
}

/** 命令名：去除目录与 `.exe` 后转为小写，别名换为 `ALIASES` 中的名称。PowerShell 命令不区分大小写。 */
function commandName(word: string): string {
  const name = word
    .replace(/^.*[\\/]/, '')
    .replace(/\.exe$/i, '')
    .toLowerCase()
  return ALIASES.get(name) ?? name
}

/**
 * 非选项参数。`cmd` 时 `/Y`、`/-Y`、`/A:H` 是 cmd 内部命令的开关，不是路径：计为参数时 `copy a.txt <目标> /Y`
 * 的最后一个参数是开关，写入目标随之被略过。
 *
 * cmd 之外不按开关处理：Git Bash 中 `/c` 是盘符根目录（`msysDrive`），`rm -r /c` 删除的是 C 盘；bash 中没有 cmd 的内部命令，
 * PowerShell 的同名别名不接受这类开关（`del /q x` 有两个位置参数，绑定失败）。
 */
function positional(args: readonly string[], cmd: boolean): string[] {
  return args.filter((a) => !a.startsWith('-') && !(cmd && /^\/-?[A-Za-z](?::\S*)?$/.test(a)))
}

/**
 * `cd` 切换到的目录；`undefined` 表示当前目录不变。
 *
 * cmd 中目录是开关（`/d`）之后的整行：含空格的目录可以不加引号。不带目录时只显示当前目录。
 * cmd 之外不带参数时切换到家目录（bash）；以 cmd 的写法 `cd /d <目录>` 给出时 bash 与 PowerShell 都报错而不切换，
 * 按该目录判定（fail-closed）；只有 `/c` 这类参数时按路径判定，Git Bash 中即盘符根目录。
 */
function changeDirTarget(args: readonly string[], cmd: boolean): string | undefined {
  if (cmd) return positional(args, true).join(' ') || undefined
  if (args.length === 0) return '~'
  return positional(args, true)[0] ?? positional(args, false)[0]
}

/** `DEST` 的写入目标：`-t` / `--target-directory` / `-Destination` 的值，否则为最后一个非选项参数。`cmd` 见 `positional`。 */
function destTarget(args: readonly string[], cmd: boolean): string[] {
  for (const [j, a] of args.entries()) {
    if (a.startsWith('--target-directory=')) return [a.slice('--target-directory='.length)]
    const flag = a.toLowerCase()
    // PowerShell 参数名可以写为任意无歧义的前缀。
    if (
      flag === '-t' ||
      flag === '--target-directory' ||
      (flag.length >= 4 && '-destination'.startsWith(flag))
    ) {
      return args.slice(j + 1, j + 2)
    }
  }
  return positional(args, cmd).slice(-1)
}

/** 单字母组合选项中是否含 `letter`（`-xzf` 含 `x`）。区分大小写。 */
function hasShort(args: readonly string[], letter: string): boolean {
  return args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(letter))
}

/**
 * 选项的值。`short` 为单字母选项：`-o x`、以该字母结尾的组合 `-sSo x`、紧接的 `-ox`；`long` 为长选项：`--output x`、
 * `--output=x`；`ps` 为 PowerShell 参数名（小写）与最短前缀长度，按不区分大小写的前缀匹配：PowerShell 参数可写为
 * 任意无歧义的前缀，最短前缀须排除同一命令的其他参数（`-OutFile` 与 `-OutVariable`）。
 */
function optionValues(
  args: readonly string[],
  spec: { short?: string; long?: readonly string[]; ps?: readonly [string, number][] },
): string[] {
  const out: string[] = []
  for (const [i, a] of args.entries()) {
    const next = args[i + 1]
    const eq = a.indexOf('=')
    if (spec.long && a.startsWith('--')) {
      const name = eq > 0 ? a.slice(0, eq) : a
      if (!spec.long.includes(name)) continue
      if (eq > 0) out.push(a.slice(eq + 1))
      else if (next !== undefined) out.push(next)
      continue
    }
    const flag = a.toLowerCase()
    if (spec.ps?.some(([name, min]) => flag.length >= min && name.startsWith(flag))) {
      if (next !== undefined) out.push(next)
      continue
    }
    const s = spec.short
    if (s === undefined || a.startsWith('--') || !a.startsWith('-')) continue
    if (/^-[A-Za-z]+$/.test(a) && a.endsWith(s)) {
      if (next !== undefined) out.push(next)
    } else if (a.startsWith(`-${s}`) && a.length > 2) {
      out.push(a.slice(2))
    }
  }
  return out
}

/** 去除选项与 `valued` 中选项的值之后的位置参数。 */
function withoutValues(args: readonly string[], valued: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (valued.has(a)) i++
    else if (!a.startsWith('-')) out.push(a)
  }
  return out
}

/**
 * shell 的内联脚本：bash 的 `-c`（可与其他单字母选项合写，如 `-lc`），PowerShell 的 `-Command`
 * 及其前缀缩写，cmd 的 `/c` 与 `/k`。PowerShell 与 cmd 把该参数之后的全部参数作为命令，因此拼接其后全部参数。
 *
 * cmd 的 `/c` 可以与命令连写（`cmd /cdel x`，`cmd /c"del x"` 去除引号后相同）；Git Bash 中写为 `//c`，
 * 写为 `/c` 时该参数被换为盘符路径 `C:/`。cmd 的其他开关都不以 `c` 或 `k` 开头。
 *
 * 不要对 PowerShell 使用 bash 的判据：`-Exec`（`-ExecutionPolicy` 的缩写）以 `c` 结尾，
 * 会被当作 `-c`，真正的 `-Command` 脚本因此不被解析。
 */
function inlineScript(name: string, args: readonly string[]): string[] {
  if (name === 'cmd') {
    const flag = /^\/{1,2}[ck]/i
    const at = args.findIndex((a) => flag.test(a))
    return at === -1
      ? []
      : [[(args[at] as string).replace(flag, ''), ...args.slice(at + 1)].join(' ')]
  }
  const powershell = name === 'pwsh' || name === 'powershell'
  const at = args.findIndex((a) => {
    const flag = a.toLowerCase()
    return powershell
      ? flag.length >= 2 && '-command'.startsWith(flag)
      : /^-[a-z]*c[a-z]*$/.test(flag)
  })
  return at === -1 ? [] : [args.slice(at + 1).join(' ')]
}

/** 把开头的家目录或系统目录符号展开为本机路径。没有符号时返回 `null`，符号在本机没有值时返回空串。 */
function expandSymbol(word: string): string | null {
  if (/^~(?:[\\/]|$)/.test(word)) {
    const home = homedir()
    return home === '' ? '' : home + word.slice(1)
  }
  for (const sym of OUTSIDE_SYMBOLS) {
    const m = new RegExp(`^(?:${sym.re})(?!\\w)`, 'i').exec(word)
    if (m === null) continue
    const value = sym.value()
    return value === '' ? '' : value + word.slice(m[0].length)
  }
  return null
}

/**
 * 命令文本中可能位于工作区外的引用：`~`、各符号写法与绝对路径（含 `\\` 开头的 UNC 路径），连同其后的路径尾部。
 * `~` 必须单独成词或后接分隔符：`git diff HEAD~1` 中的 `~` 不是家目录。
 */
const OUTSIDE_REF = new RegExp(
  String.raw`(?<=^|[\s"'=(,])(?:~(?=[\\/\s"',)]|$)|${OUTSIDE_SYMBOL_RE}|\/|\\\\|[A-Za-z]:[\\/])` +
    '[^\\s"\'`;&|),]*',
  'gi',
)
