/**
 * 凭证文件的判定。命令裁决（`policy.ts`）按命令全文与命令中的各个路径词判定，文件工具的路径解析
 * （tools 的 `resolveInWorkspace`）按解析出的真实路径判定，两侧共用本文件的 `mentionsCredentialFile`，对同一路径给出
 * 相同的结论。内置浏览器经 file 协议读取的文件经由文件工具的路径解析判定。
 *
 * 读取的后果不比写入轻：内容进入上下文，随下一次请求发送给 provider，发送后无法撤回。模型也没有正当理由读取用户的
 * 私钥或云凭据。因此读写一律拒绝，判据是路径的写法，与位置无关：工作区与额外目录中的同名文件同样拒绝。
 *
 * 这是两道防线中的第一道。第二道是输出脱敏（tools 的 `secrets.ts`），它按 PEM 包头、`sk-`、`ghp_` 等固定形状匹配，
 * 而形状无法穷举：自建服务的 token、连接串中的密码、没有包头的 base64 私钥都无法识别。路径拦截已知位置，
 * 形状规则处理位于其他位置的凭证，例如项目中的 `.env`：它是项目文件，读取不拦截，其中的值不原样进入上下文。
 *
 * 命令一侧不判定的写法：花括号展开（`{config,mcp}.json`）；递归读取目录的其他程序（`grep -r`、`tar`、`zip`）
 * 以凭证文件所在目录或其上级为参数（复制命令 `cp`、`Copy-Item`、`robocopy`、`xcopy` 的来源按其中的全部内容判定）；家目录与全局数据目录之外的凭证目录，以其上级作为复制来源
 * （`cp -r <项目> backup`，其中有 `.aws/credentials`）；解释器代码中的路径。文件工具一侧没有这些写法。
 *
 * 全局数据目录（`globalScopeRoot`）中的 `config.json` 是本程序的全局配置（明文 apiKey、权限模式、额外根目录），
 * `mcp.json` 是全局 MCP 配置（server 的凭证写在 `env` 与 `headers` 中），`mcp-oauth.json` 是 MCP 服务经 OAuth 登录
 * 取得的访问令牌、刷新令牌与注册得到的客户端信息。工作区中的 `.qy/` 与 `.agents/` 是项目自身的 agent 配置，不在其中。
 */

import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { parse } from 'node:path'
import { globalScopeRoot, pathForms } from './global-root.ts'
import { driveForm, foldCase } from './place.ts'

/** MCP 服务的 OAuth 令牌文件的名称，位于全局数据目录中。读写它的模块与凭证判定使用同一个名称。 */
export const MCP_OAUTH_FILE = 'mcp-oauth.json'

/** 全局数据目录中的凭证文件。 */
const GLOBAL_CONFIG_FILES = ['config.json', 'mcp.json', MCP_OAUTH_FILE]

/**
 * 按名称判定的凭证文件：相对路径，`/` 分隔，以 `/` 结尾的是目录，其中的文件都是凭证文件。在任何目录中都按名称判定，
 * 两种分隔符都识别，不区分大小写；目录本身（末尾没有分隔符）不匹配，其中的文件匹配。
 *
 * 任何 `.qywork` 目录中的 `GLOBAL_CONFIG_FILES` 都按名称拒绝：`QYWORK_HOME` 指向别处时，
 * 家目录中的 `~/.qywork` 仍可能保存着用户的密钥。
 */
const CREDENTIAL_NAMES = [
  '.ssh/',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  '.aws/credentials',
  '.config/gcloud/',
  '.kube/config',
  '.npmrc',
  '.netrc',
  '.pgpass',
  '.docker/config.json',
  ...GLOBAL_CONFIG_FILES.map((file) => `.qywork/${file}`),
]

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 一个名称的模式：分隔符两种都识别，以字母或数字开头、结尾的一侧要求词边界（`id_rsa` 不匹配 `myid_rsa2`）。 */
function namePattern(name: string): string {
  const body = escapeRegExp(name).replace(/\//g, '[\\\\/]')
  return `${/^\w/.test(name) ? '\\b' : ''}${body}${/\w$/.test(name) ? '\\b' : ''}`
}

const GLOBAL_FILE = `(?:${GLOBAL_CONFIG_FILES.map(escapeRegExp).join('|')})`

/**
 * 按名称判定的凭证文件，另加命令中以环境变量引用全局数据目录的写法：子进程环境中保留了 `QYWORK_HOME`。
 */
const CREDENTIAL_FILE = new RegExp(
  `${CREDENTIAL_NAMES.map(namePattern).join('|')}|` +
    `(?:\\$\\{?QYWORK_HOME\\}?|\\$env:QYWORK_HOME|%QYWORK_HOME%)[\\\\/]${GLOBAL_FILE}`,
  'i',
)

/** 拒绝理由中对这类文件的称呼，两侧共用。 */
export const CREDENTIAL_FILES =
  '凭证文件（SSH 私钥、云服务凭据、包管理器令牌、Loomwork 配置或 MCP 登录令牌）'

/** 上一次构造的全局配置文件模式及其所依据的目录。`grep` 逐个文件判定，不为每个文件重新解析目录。 */
let built: { root: string; pattern: RegExp | null } | null = null

/**
 * 全局数据目录中的凭证文件（`GLOBAL_CONFIG_FILES`），按该目录的实际位置判定。目录名不是 `.qywork` 时
 * （设置了 `QYWORK_HOME`）名称规则无法识别它们；目录经链接指向别处时，文件工具判定的真实路径中同样没有目录的字面路径。
 */
function globalConfigFile(): RegExp | null {
  const root = globalScopeRoot()
  if (built?.root === root) return built.pattern
  const dirs = pathForms(root)
  const alternatives = dirs.map((dir) =>
    dir
      .replace(/[\\/]+$/, '')
      .split(/[\\/]+/)
      .map(escapeRegExp)
      .join('[\\\\/]+'),
  )
  const pattern =
    alternatives.length === 0
      ? null
      : new RegExp(`(?:${alternatives.join('|')})[\\\\/]+${GLOBAL_FILE}`, 'i')
  built = { root, pattern }
  return pattern
}

/**
 * `text` 中是否出现凭证文件的路径。`text` 是一条命令的全文或一个已解析的路径。
 * 管理共享与 Win32 命名空间前缀的写法先换为盘符写法（`driveForm`）：全局数据目录按盘符写法的位置判定。
 */
export function mentionsCredentialFile(text: string): boolean {
  const path = driveForm(text)
  return CREDENTIAL_FILE.test(path) || (globalConfigFile()?.test(path) ?? false)
}

const GLOB = /[*?[]/

/** 上一次构造的凭证文件位置及其所依据的两个目录。 */
let located: { key: string; locations: string[][] } | null = null

/**
 * 家目录与全局数据目录中凭证文件的位置，各取绝对路径与真实路径（`pathForms`），按 `segments` 分段；
 * 目录（`CREDENTIAL_NAMES` 中以 `/` 结尾的项）末尾加一个空段，表示其中的文件。
 */
function credentialLocations(): string[][] {
  const home = homedir()
  const root = globalScopeRoot()
  const key = `${home}\0${root}`
  if (located?.key === key) return located.locations
  const under = (dirs: string[], names: readonly string[]) =>
    dirs.flatMap((dir) => names.map((name) => segments(`${dir}/${name}`, true)))
  const locations = [
    ...under(pathForms(home), CREDENTIAL_NAMES),
    ...under(pathForms(root), GLOBAL_CONFIG_FILES),
  ]
  located = { key, locations }
  return locations
}

/** 路径按 `/` 分段，大小写按文件系统的规则折叠（`foldCase`）。`keepDir` 时末尾的分隔符保留为一个空段。 */
function segments(path: string, keepDir = false): string[] {
  const parts = foldCase(driveForm(path)).split('/')
  return parts.filter((part, i) => part !== '' || (keepDir && i === parts.length - 1 && i > 0))
}

/** 一段通配符（`*`、`?`、`[…]`，`[!…]` 与 `[^…]` 为排除）是否匹配一段名称。 */
function globMatches(pattern: string, name: string): boolean {
  let source = ''
  for (const m of pattern.matchAll(/\[([!^]?)([^\]]*)\]|\*|\?|[^*?[]+|\[/g)) {
    const token = m[0]
    if (token === '*') source += '.*'
    else if (token === '?') source += '.'
    else if (m[2] !== undefined) source += `[${m[1] ? '^' : ''}${m[2].replace(/\\/g, '\\\\')}]`
    else source += escapeRegExp(token)
  }
  return new RegExp(`^${source}$`, 's').test(name)
}

/**
 * 通配符之前已存在的部分展开为真实路径（`realpathSync.native`：8.3 短名、目录联接与符号链接），其后原样拼接。
 * 文件工具判定的是真实路径，不展开时 `~/QYWORK~1/config.json` 中没有 `.qywork` 这一名称。根目录本身不展开。
 * 命令裁决的位置判定（`policy.ts` 的 `placeWord`）与凭证判定调用同一个展开。
 *
 * 从根目录向下逐级展开，第一个无法展开的一级即停止，调用次数是已存在的层数加一。不要改为从末级向上查找已存在的上级：
 * 命令中不是路径的参数（`python -c` 的代码）可含数千个 `/`，每一级调用一次时开销与长度的平方成正比，
 * 而裁决在事件循环中同步执行。
 */
export function realPrefix(path: string): string {
  const glob = path.search(GLOB)
  const dir =
    glob < 0
      ? path
      : path.slice(0, Math.max(path.lastIndexOf('/', glob), path.lastIndexOf('\\', glob)))
  const segmentEnd = /[^\\/](?=[\\/]|$)/g
  segmentEnd.lastIndex = parse(dir).root.length
  if (segmentEnd.lastIndex === 0) return path
  let real = ''
  let end = 0
  for (let m = segmentEnd.exec(dir); m !== null; m = segmentEnd.exec(dir)) {
    try {
      real = realpathSync.native(dir.slice(0, m.index + 1))
    } catch {
      break
    }
    end = m.index + 1
  }
  return end === 0 ? path : real + path.slice(end)
}

/**
 * 路径 `have` 自第 `from` 段起（可含通配符段）是否指向凭证文件位置 `want` 或其中的文件；`contents` 时 `want` 的上级
 * 同样计入。两者都由 `segments` 分段，`want` 末尾的空段表示目录中的文件。
 */
function denotes(
  have: readonly string[],
  want: readonly string[],
  contents: boolean,
  from = 0,
): boolean {
  const rest = have.length - from
  for (let i = 0; i < Math.min(rest, want.length); i++) {
    const part = have[from + i] as string
    const name = want[i] as string
    if (name === '' || !(GLOB.test(part) ? globMatches(part, name) : part === name)) {
      return name === '' && i === want.length - 1
    }
  }
  return rest >= want.length || contents
}

/**
 * 命令中的一个路径词（已解析为绝对路径，可含通配符）是否指向凭证文件。命令裁决调用；文件工具的参数中没有通配符，
 * 按真实路径调用 `mentionsCredentialFile`。
 *
 * 先展开为真实路径，按名称判定（`mentionsCredentialFile`）。含通配符时再逐段比较：`~/.qywork/conf*.json` 中
 * 没有完整的名称，名称规则无法识别。比较的位置有两类：家目录与全局数据目录中的凭证文件；路径中按字面出现的
 * 目录名（`.qywork`、`.ssh` 等）之下的多段名称，与名称规则一样不限位置。单段名称（`.npmrc`、`id_rsa`）只按前一类比较：
 * 不限位置时 `ls *` 中的 `*` 即可匹配。
 *
 * `contents` 表示该路径之下的全部内容都会被读取（复制的来源），此时它是凭证文件位置的上级同样计入：
 * 复制到别处后，路径中不再有按名称识别所依据的目录名（`~/.qywork` 复制为 `backup` 后，其中的 `config.json`
 * 不再位于 `.qywork` 中）。只是上级而不读取全部内容的路径（`ls ~`、`cd ~/.ssh`）不计入。
 * 按目录名推出的位置只在实际存在时计为上级（`namedExists`）：工作区中的 `.config`（.NET 的 `dotnet-tools.json`）、
 * `.docker` 等同名目录中通常没有凭证文件，不核对时它们的复制被拒绝。家目录与全局数据目录中的位置不核对。
 */
export function reachesCredentialFile(path: string, contents: boolean): boolean {
  const real = realPrefix(path)
  if (mentionsCredentialFile(real)) return true
  if (!contents && !GLOB.test(real)) return false
  const have = segments(real)
  const nested = CREDENTIAL_NAMES.filter((name) => name.includes('/')).map((name) =>
    segments(name, true),
  )
  return (
    credentialLocations().some((want) => denotes(have, want, contents)) ||
    have.some((part, j) =>
      nested.some(
        (want) =>
          want[0] === part &&
          denotes(have, want, contents, j) &&
          (have.length - j >= want.length || namedExists(real, have, j, want)),
      ),
    )
  )
}

/**
 * 按目录名推出的凭证文件位置是否存在：`real` 分段为 `have`，第 `at` 段是凭证目录名 `want[0]`，位置是前 `at + 1` 段
 * 之后接 `want` 的其余各段。前 `at + 1` 段含通配符时位置无法确定，按存在处理。
 */
function namedExists(
  real: string,
  have: readonly string[],
  at: number,
  want: readonly string[],
): boolean {
  const dir = have.slice(0, at + 1)
  if (dir.some((part) => GLOB.test(part))) return true
  const lead = (/^[\\/]*/.exec(real)?.[0] ?? '').replace(/\\/g, '/')
  return existsSync(lead + [...dir, ...want.slice(1)].filter((part) => part !== '').join('/'))
}
