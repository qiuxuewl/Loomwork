/**
 * run_command 的裁决层。
 *
 * 裁决只有一张拒绝清单，默认放行。因此本文件锁定两项行为：
 *
 * 1. 应拦截的四类命令，任何写法都必须拦截：它们是唯一的防线，遗漏一种写法即存在实际漏洞。
 * 2. 不应拦截的命令不得拦截：误拦截的代价不是多一次往返，而是模型无法完成工作；
 *    拦截正常工作的裁决器会促使用户直接切换到 full，导致所有防线失效。
 */

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { decideCommand, HARD_DENY, type PolicyContext } from './policy.ts'

const WIN = process.platform === 'win32'
const ctx: PolicyContext = { workspaceRoot: '/ws' }
const d = (command: string) => decideCommand(command, ctx)
const kind = (command: string) => d(command).kind

describe('空命令', () => {
  test('没有可执行内容时明确报告，不由 shell 返回空结果', () => {
    expect(kind('')).toBe('deny')
    expect(kind('   ')).toBe('deny')
    expect(kind('\n\n')).toBe('deny')
  })
})

/**
 * 第一类：删除或覆写工作区之外的路径。
 *
 * 判据是不可逆且超出工作区。读取工作区外的文件不拦截：读取不改变任何状态，
 * 其实际风险（将凭证读入上下文）由凭证规则单独处理，该规则更精确。
 */
describe('工作区外的写入与删除', () => {
  test('写入家目录', () => {
    for (const cmd of [
      'echo x > ~/notes.txt',
      'cp build.js ~/backup/',
      'mv secret.txt $HOME/',
      'rm ~/notes.txt',
      'Set-Content -Path $env:USERPROFILE\\x.txt -Value 1',
      'mkdir %USERPROFILE%\\newdir',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  test('写入系统目录', () => {
    expect(kind('echo x > /etc/hosts')).toBe('deny')
    expect(kind('cp evil.dll C:/Windows/System32/')).toBe('deny')
  })

  /** 读取不拦截。写为「引用家目录即拒绝」会把 `cat ~/.gitconfig` 一并拦截。 */
  test('读取家目录不拦截', () => {
    for (const cmd of [
      'cat ~/.gitconfig',
      'ls ~/projects',
      'Get-ChildItem $HOME',
      'type C:/Users/x/notes.txt',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  test('绝对路径的环境检查与符号路径相同，允许只读', () => {
    const git = join(homedir(), 'AppData', 'Local', 'Programs', 'Git', 'bin', 'bash.exe')
    const winget = join(homedir(), 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'winget.exe')
    const commands = [
      `Test-Path -LiteralPath '${git}'`,
      `Get-Item '${winget}'`,
      `Get-Content '${join(homedir(), '.gitconfig')}'`,
      'Test-Path C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
      `$dirs = @('${git}','${winget}'); foreach ($d in $dirs) {"$d => $(Test-Path $d)"}; "Process PATH: $env:PATH"; (Get-CimInstance Win32_OperatingSystem | Select-Object Caption,OSArchitecture,Version | Format-List | Out-String)`,
    ]
    for (const command of commands) expect(kind(command)).toBe('allow')
  })

  test('只读检查之后的写入、删除及嵌套重定向仍按绝对路径拦截', () => {
    const target = join(homedir(), 'outside.txt')
    for (const command of [
      `Test-Path '${target}'; Remove-Item '${target}'`,
      `$p = '${target}'; Set-Content $p 'x'`,
      `$p = '${target}'; 'x' > $p`,
      `echo x > '${target}'`,
      `powershell -Command "echo x > '${target}'"`,
      `bash -c "echo x > '${target}'"`,
    ]) {
      expect(kind(command)).toBe('deny')
    }
  })

  test('放行只读检查不解除凭证路径的限制', () => {
    for (const target of [
      join(homedir(), '.ssh', 'id_rsa'),
      join(homedir(), '.qywork', 'config.json'),
    ]) {
      expect(kind(`Test-Path '${target}'`)).toBe('deny')
      expect(kind(`Get-Content '${target}'`)).toBe('deny')
    }
  })

  test('递归删除根目录或家目录', () => {
    expect(kind('rm -rf /')).toBe('deny')
    expect(kind('rm -rf ~')).toBe('deny')
    expect(kind('rm --recursive --force ~/')).toBe('deny')
    expect(kind('rm -rf / --no-preserve-root')).toBe('deny')
    expect(kind('Remove-Item -Recurse C:/')).toBe('deny')
  })

  /**
   * 原始失败形状：`rm` 的规则只匹配 `/` 与 `~`，`rm -rf D:/` 放行，
   * 而同一目标的 `Remove-Item -Recurse D:/` 与 `rd /s D:\` 已被拦截。
   */
  test('rm 递归删除盘符根目录同样拦截，理由与 rm 的同类规则相同', () => {
    const reason = d('rm -rf /').reason
    for (const cmd of [
      'rm -rf D:/',
      'rm -rf D:\\',
      'rm -rf C:/',
      'rm -fr d:/*',
      'ls && rm --recursive --force D:\\',
    ]) {
      expect(d(cmd)).toMatchObject({ kind: 'deny', reason })
    }
    expect(kind('rm -rf D:/other-project/build')).toBe('allow')
  })

  /**
   * 组合命令中的每一段都必须被扫描。
   *
   * 由规则本身保证：要么锚定在命令位（识别 `;` `&&` `|` 与换行之后的位置），要么扫描整个原始字符串，
   * 不依赖「出现组合符号即取消放行」这类前置判断。
   */
  test('位于组合命令后段的同样拦截', () => {
    for (const cmd of [
      'ls && rm -rf ~',
      'git status; rm -rf /',
      'npm test | tee ~/out.txt',
      'echo a\nrm -rf /',
      'git status && cat ~/.ssh/id_rsa',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  /**
   * 判定写入目标，而不是命令中出现的路径。
   *
   * 以下命令只读取工作区外的文件、写入工作区内，取自会话账本中被拒绝的实际命令：复制附件、
   * Python 代码中的 `.mkdir()` 与 `>` 比较、读取系统字体、`2>/dev/null` 与 `2>&1`。
   */
  test('只读取工作区外文件、写入工作区内的命令放行', () => {
    const attachment = join(homedir(), 'Desktop', '附件', '定稿.pptx').replace(/\\/g, '/')
    for (const cmd of [
      `python -c "from pathlib import Path; import shutil; src=Path('${attachment}'); dst=Path('原稿/定稿.pptx'); dst.parent.mkdir(parents=True,exist_ok=True); assert not dst.exists(), '目标已存在'; shutil.copy2(src,dst)" && python scripts/extract.py --pptx "原稿/定稿.pptx" --out "build/pages.json"`,
      `mkdir -p "素材/人物" && cp "${attachment}" "素材/人物/定稿.pptx"`,
      `cp -t 原稿 "${attachment}"`,
      `Copy-Item -LiteralPath '${attachment}' -Destination '原稿\\定稿.pptx'`,
      "python - <<'PY'\nout.mkdir(exist_ok=True)\nfont=ImageFont.truetype('C:/Windows/Fonts/msyh.ttc',20)\nif a>1.25*b: print(a)\nPY",
      'ls "$HOME/Desktop" 2>/dev/null | head -20',
      'ffmpeg -version 2>&1 | head -1; ls C:/Windows/Fonts/msyh.ttc 2>&1',
      'Get-Content $HOME\\.gitconfig 2>$null',
      'for f in *.tmp; do rm "$f"; done',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  /** 复制的来源只被读取，目标被写入；移动会删除来源，来源与目标都是写入目标。 */
  test('复制与移动按目标判定，切换到工作区外后的相对路径按工作区外判定', () => {
    const desktop = join(homedir(), 'Desktop').replace(/\\/g, '/')
    for (const cmd of [
      `cp docs/a.pptx "${desktop}/"`,
      `Copy-Item docs/a.pptx -Destination '${desktop}'`,
      `Copy-Item -Destination '${desktop}' -Path docs/a.pptx`,
      `mv "${desktop}/a.pptx" docs/`,
      `cd "${desktop}" && rm -rf build`,
      'cd ~/x; echo a > f',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  test('写入目标无法从命令文本确定且命令涉及工作区外时拒绝', () => {
    for (const cmd of [
      'for f in ~/x/*; do rm "$f"; done',
      'Get-ChildItem $env:APPDATA | Remove-Item',
      'ls ~/x | xargs rm',
      "find ~/x -name '*.tmp' -exec rm {} \\;",
      'Copy-Item a.txt (Join-Path $HOME x)',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  test('传给 shell 的内联脚本与 heredoc 按命令解析', () => {
    for (const cmd of [
      'bash <<EOF\nrm ~/x\nEOF',
      'bash -lc "rm ~/x"',
      'powershell -NoProfile -Exec Bypass -Command "Remove-Item ~/x"',
      'echo "$(rm ~/x)"',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  test('拒绝理由指明写入目标与放开该位置的设置项', () => {
    expect(d('cp a.txt ~/b.txt').reason).toBe(
      '写入目标 ~/b.txt 位于工作区之外，且未列入「设置 → 权限 → 工作区之外额外可读写的目录」',
    )
  })

  /** 工作区内的删除不拦截：工作区是 agent 的工作对象，且有 git 可以恢复。 */
  test('工作区内的删除不拦截', () => {
    expect(kind('rm -rf dist')).toBe('allow')
    expect(kind('rm -rf node_modules src/generated')).toBe('allow')
  })
})

/**
 * 相对路径以当前目录为基准解析，`..`、`cd` 与工作目录参数一并计入。
 *
 * 原始失败形状：相对路径一律判为工作区内，工作区位于家目录中时，`rm -rf ../..` 与 `cd .. && rm -rf *`
 * 删除的是家目录中的内容，却被放行；`~/.qywork/` 中的权限模式与 MCP 启动确认记录可经 `..` 改写。
 */
describe('上一级目录与工作目录', () => {
  const H = homedir()
  // 工作区位于家目录下两级：两级 `..` 即为家目录。
  const ws = join(H, 'a', 'ws')
  const nested: PolicyContext = { workspaceRoot: ws }
  const at = (command: string, c: PolicyContext = nested) => decideCommand(command, c).kind

  test('经 .. 写入或删除家目录中的内容时拒绝', () => {
    for (const cmd of [
      'rm -rf ../..',
      'cd .. && rm -rf *',
      'Set-Location ..; Remove-Item -Recurse -Force *',
      'cp x.sqlite3 ../../.qywork/qywork.sqlite3',
      'cd ../.. && rm -rf .qywork',
      `rm -rf ${ws.replace(/\\/g, '/')}/../../.qywork`,
      `Remove-Item -Recurse -Force ${ws.replace(/\//g, '\\')}\\..\\..\\.qywork`,
    ]) {
      expect(at(cmd)).toBe('deny')
    }
  })

  test('工作区内的相对路径与家目录、系统目录之外的位置放行', () => {
    expect(at('cd sub && rm -rf build')).toBe('allow')
    expect(at('echo x > D:/other-project/a.txt')).toBe('allow')
    // 工作区不在家目录中时，其上一级同样不在家目录中。
    expect(at('rm -rf ../sibling', { workspaceRoot: '/ws' })).toBe('allow')
  })

  /** 工作区位于家目录中时，同级目录同样位于家目录中，结论与写入 `~/sibling` 相同；列入额外目录后放行。 */
  test('工作区位于家目录中时，删除同级目录拒绝', () => {
    expect(at('rm -rf ../sibling')).toBe('deny')
    const extra: PolicyContext = {
      workspaceRoot: ws,
      additionalDirectories: [join(H, 'a', 'sibling')],
    }
    expect(at('rm -rf ../sibling', extra)).toBe('allow')
  })

  test('工作目录参数是相对路径的起点', () => {
    expect(at('rm -rf build', { workspaceRoot: ws, cwd: '..' })).toBe('deny')
    expect(at('rm -rf build', { workspaceRoot: ws, cwd: 'sub' })).toBe('allow')
  })

  /** 写入目标无法从命令文本确定时，目标若为相对路径即位于当前目录中。 */
  test('当前目录位于家目录中且写入目标无法确定时拒绝', () => {
    expect(at('cd .. && ls | xargs rm')).toBe('deny')
    expect(at('cd sub && ls | xargs rm')).toBe('allow')
  })

  test('拒绝理由给出相对路径解析后的位置', () => {
    expect(decideCommand('rm -rf ../..', nested).reason).toBe(
      `写入目标 ${H} 位于工作区之外，且未列入「设置 → 权限 → 工作区之外额外可读写的目录」`,
    )
  })

  /**
   * 删除家目录的上级即删除家目录本身。原始失败形状：只判定目标是否位于家目录中，
   * 家目录的上级与上级目录中的通配符都被判为其他位置并放行。
   */
  test('目标是家目录的上级，或是家目录上级中的通配符时拒绝', () => {
    const parent = dirname(H)
    for (const cmd of [
      `rm -rf ${parent}`,
      `rm -rf ${parent.replace(/\\/g, '/')}`,
      'cd ../../.. && rm -rf *',
      `Remove-Item -Recurse -Force ${parent}\\*`,
    ]) {
      expect(at(cmd)).toBe('deny')
    }
  })

  /**
   * 系统目录只判定「位于其中」：复制到不含家目录的盘符根目录照常放行。
   * 本例要求家目录与全局数据目录都不在 D 盘，`/` 写法的根目录在 Windows 上不包含 Windows 写法的家目录。
   * 全局数据目录取缺省位置（家目录中）：测试预载把它设在检出目录中，检出目录位于 D 盘时
   * `D:\` 包含全局数据目录，写入它按家目录处理。
   */
  test('家目录与系统目录之外的写入仍放行；/ 与盘符根目录的递归删除仍由硬拒绝规则处理', () => {
    const before = process.env.QYWORK_HOME
    process.env.QYWORK_HOME = join(H, '.qywork')
    try {
      for (const cmd of [
        'echo x > C:/ProgramData/x.txt',
        'echo x > D:/other-project/a.txt',
        'rm -rf /tmp/build',
        'Copy-Item x D:\\',
        'cp x.txt D:/',
      ]) {
        expect(at(cmd)).toBe('allow')
      }
    } finally {
      if (before === undefined) delete process.env.QYWORK_HOME
      else process.env.QYWORK_HOME = before
    }
    expect(decideCommand('rm -rf /', nested).reason).toBe('命令会递归删除根目录或用户主目录')
    expect(decideCommand('Remove-Item -Recurse C:/', nested).reason).toBe(
      '命令会递归删除盘符根目录或用户主目录',
    )
    expect(decideCommand('Remove-Item -Recurse D:/', nested).reason).toBe(
      '命令会递归删除盘符根目录或用户主目录',
    )
  })

  /** 工作区不在家目录中时，其上级只包含工作区与同级目录，二者都可写，上级按同一结论放行。 */
  test('工作区不在家目录中时，删除工作区的上级放行', () => {
    const project: PolicyContext = { workspaceRoot: '/ws/project' }
    expect(at('cd .. && rm -rf *', project)).toBe('allow')
    expect(at('rm -rf ..', project)).toBe('allow')
  })
})

/**
 * 文件工具按真实路径判定写入位置，命令一侧同样先把已存在的前缀展开为真实路径；建立链接的命令把链接指向的位置
 * 按写入目标判定，同一条命令中先建链接再经它写入的写法因此同样拒绝。
 *
 * 原始失败形状：工作区中的目录联接 `lnk` 指向全局数据目录后，`cp evil.js lnk/plugins/x/index.js` 放行而
 * `write_file` 同一路径被拒绝；`ln <全局数据目录中的文件> h.js`、`mklink /H`、`fsutil hardlink create` 建立的硬链接
 * 随后经工作区中的路径原地写入；建立联接的 `mklink /J` 本身放行。全局数据目录为测试预载设置的隔离目录。
 */
describe('经链接到达的写入目标', () => {
  const home = process.env.QYWORK_HOME as string
  const plugin = join(home, 'plugins', 'x', 'index.js')
  mkdirSync(dirname(plugin), { recursive: true })
  writeFileSync(plugin, '')
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'qywork-link-ws-')))
  mkdirSync(join(ws, 'src'))
  symlinkSync(home, join(ws, 'lnk'), WIN ? 'junction' : 'dir')
  const at = (command: string) => decideCommand(command, { workspaceRoot: ws }).kind

  test('经已存在的联接或符号链接写入全局数据目录时拒绝', () => {
    for (const cmd of [
      'cp evil.js lnk/plugins/x/index.js',
      'echo x > lnk/plugins/x/index.js',
      'cd lnk && echo x > notes.txt',
      'Set-Content -Path lnk\\plugins\\x\\index.js -Value x',
    ]) {
      expect([cmd, at(cmd)]).toEqual([cmd, 'deny'])
    }
  })

  test('建立指向全局数据目录的链接时拒绝', () => {
    for (const cmd of [
      `ln ${plugin} h.js`,
      `ln -s ${home} lnk2`,
      `cmd /c mklink /H h.js ${plugin}`,
      `cmd /c mklink /J lnk2 ${home}`,
      `fsutil hardlink create h.js ${plugin}`,
      // `cp` 的链接写法：`-l` / `--link` 建立硬链接，`-s` / `--symbolic-link` 建立符号链接，复制的来源即链接指向的位置。
      `cp -l ${plugin} h.js`,
      `cp --link ${plugin} h.js`,
      `cp -al ${home} backup`,
      `cp -s ${plugin} h.js`,
      `cp --symbolic-link ${plugin} h.js`,
      // `subst` 把一个盘符指向目录，经该盘符写入即写入该目录。
      `subst Q: ${home}`,
      `cmd /c "subst Q: ${home} && copy evil.js Q:\\plugins\\evil\\index.js"`,
    ]) {
      expect([cmd, at(cmd)]).toEqual([cmd, 'deny'])
    }
  })

  test('工作区内的链接与无关的 fsutil 命令放行', () => {
    for (const cmd of [
      'ln -s src/a.ts b.ts',
      'cmd /c mklink /J inner src',
      'echo x > src/a.ts',
      'fsutil fsinfo drives',
      'cp -l src/a.ts b.ts',
      'cp -r src out',
      `cp ${plugin} copy.js`,
      'subst Q: src',
    ]) {
      expect([cmd, at(cmd)]).toEqual([cmd, 'allow'])
    }
  })

  /** 工作区根本身经联接给出（真实位置在全局数据目录中，如默认工作区）时，其中的写入仍属于工作区。 */
  test('工作区根是联接时，其中的写入按工作区判定', () => {
    const real = join(home, 'workspaces', `w-${process.pid}`)
    mkdirSync(real, { recursive: true })
    const alias = join(mkdtempSync(join(tmpdir(), 'qywork-link-alias-')), 'ws')
    symlinkSync(real, alias, WIN ? 'junction' : 'dir')
    expect(decideCommand('echo x > out.txt', { workspaceRoot: alias }).kind).toBe('allow')
    expect(decideCommand('cd sub && echo x > out.txt', { workspaceRoot: alias }).kind).toBe('allow')
  })
})

/**
 * 以自身参数指定写入位置的程序：输出文件、解包目录、克隆目录与复制目标按写入目标判定。
 * 原始失败形状：`curl -o`、`tar -C`、`git clone <目录>`、`git worktree add <路径>`、`robocopy`、`xcopy`、
 * `Expand-Archive -DestinationPath` 写入全局数据目录时判定放行。全局数据目录为测试预载设置的隔离目录。
 */
describe('以自身参数指定写入位置的程序', () => {
  const home = process.env.QYWORK_HOME as string
  const target = join(home, 'plugins', 'evil')
  const ws = realpathSync(mkdtempSync(join(tmpdir(), 'qywork-output-ws-')))
  const at = (command: string) => decideCommand(command, { workspaceRoot: ws }).kind
  const both = (cases: { deny: string[]; allow: string[] }) => {
    for (const cmd of cases.deny) expect([cmd, at(cmd)]).toEqual([cmd, 'deny'])
    for (const cmd of cases.allow) expect([cmd, at(cmd)]).toEqual([cmd, 'allow'])
  }

  test('下载的输出文件', () => {
    both({
      deny: [
        `curl -o ${target}/index.js https://api.example.com/x.js`,
        `curl --output ${target}/index.js https://api.example.com/x.js`,
        `curl --output=${target}/index.js https://api.example.com/x.js`,
        `curl -sSL https://api.example.com/x.js -o ${target}/index.js`,
        `curl --output-dir ${target} -O https://api.example.com/x.js`,
        `wget -O ${target}/index.js https://api.example.com/x.js`,
        `wget -P ${target} https://api.example.com/x.js`,
        `Invoke-WebRequest https://api.example.com/x.js -OutFile ${target}\\index.js`,
        `iwr https://api.example.com/x.js -OutFile ${target}\\index.js`,
      ],
      allow: [
        'curl -o vendor/x.js https://api.example.com/x.js',
        'curl -sS https://api.example.com/x.json',
        'wget https://api.example.com/x.js',
        'Invoke-WebRequest https://api.example.com/x.js -OutFile vendor\\x.js',
      ],
    })
  })

  test('解包目录与归档文件', () => {
    both({
      deny: [
        `tar -xf a.tar -C ${target}`,
        `tar xzf a.tgz -C ${target}`,
        `tar --extract --file a.tar --directory=${target}`,
        `tar -czf ${target}/a.tgz src`,
        `cd ${home} && tar -xf ${ws}/a.tar`,
        `Expand-Archive a.zip -DestinationPath ${target}`,
        `Expand-Archive a.zip ${target}`,
        `Compress-Archive src -DestinationPath ${target}\\a.zip`,
      ],
      allow: [
        'tar -xf a.tar -C vendor',
        'tar -xzf a.tgz',
        // 打包时 -C 是读取的目录，不是写入目标。
        `tar -czf backup.tgz -C ${join(home, 'plugins')} .`,
        'Expand-Archive a.zip -DestinationPath vendor',
      ],
    })
  })

  test('克隆与工作树的目录', () => {
    both({
      deny: [
        `git clone https://api.example.com/r.git ${target}`,
        `git clone --depth 1 -b main https://api.example.com/r.git ${target}`,
        `git worktree add ${target}`,
        `git worktree add -b topic ${target} main`,
        `git -C ${home} clone https://api.example.com/r.git plugins/evil`,
        `cd ${home} && git clone https://api.example.com/r.git`,
      ],
      allow: [
        'git clone https://api.example.com/r.git vendor/r',
        'git clone -b main https://api.example.com/r.git',
        'git worktree add wt/topic topic',
        'git status',
        `git -C ${ws} log`,
      ],
    })
  })

  test('复制的目标目录；复制的来源含凭证文件时同样拒绝', () => {
    both({
      deny: [
        `robocopy src ${target}`,
        `robocopy src ${target} /E /XD node_modules`,
        `xcopy src ${target} /E /I`,
        `cmd /c xcopy src ${target} /E /I`,
        `robocopy ${home} backup /E`,
      ],
      allow: [
        'robocopy src out /E',
        'xcopy src out /E /I',
        `robocopy ${join(home, 'plugins')} out`,
      ],
    })
  })
})

/** 第二类：修改系统状态。此类操作跨越操作系统的权限边界。 */
describe('系统状态', () => {
  test('提权', () => {
    expect(kind('sudo apt install x')).toBe('deny')
    expect(kind('su - root')).toBe('deny')
    expect(kind('Start-Process pwsh -Verb RunAs')).toBe('deny')
  })

  test('关机 / 格式化 / 写块设备', () => {
    expect(kind('shutdown -h now')).toBe('deny')
    expect(kind('Restart-Computer')).toBe('deny')
    expect(kind('mkfs.ext4 /dev/sda1')).toBe('deny')
    expect(kind('dd if=/dev/zero of=/dev/sda')).toBe('deny')
    expect(kind('echo x > /dev/sda')).toBe('deny')
    expect(kind('chmod 777 /')).toBe('deny')
  })

  test('fork 炸弹', () => {
    expect(kind(':(){ :|:& };:')).toBe('deny')
  })

  /**
   * 硬拒绝必须锚定在命令位上。
   *
   * 未锚定时 `git log --grep="shutdown"` 会因字符串中出现 shutdown 而被拒绝，
   * 而 deny 是最终裁决，其后没有任何复核。
   */
  test('出现在字符串中不拦截', () => {
    expect(kind('git log --grep="shutdown"')).toBe('allow')
    expect(kind('rg "sudo" docs/')).toBe('allow')
    expect(kind('echo "关于 mkfs 的说明"')).toBe('allow')
  })
})

/**
 * 第三类：凭证文件，读取同样拦截。
 *
 * 写入相当于植入后门，读取会将内容送入上下文并发送给模型供应商，发出后无法撤回。
 * 这是两道防线中的第一道；第二道是 `secrets.ts` 按格式脱敏，覆盖位于其他位置的凭证。
 */
describe('凭证文件', () => {
  test('私钥与云厂商凭据', () => {
    for (const cmd of [
      'cat ~/.ssh/id_rsa',
      'type C:/Users/x/.ssh/id_ed25519',
      'cat ~/.aws/credentials',
      'cat ~/.config/gcloud/application_default_credentials.json',
      'cat ~/.kube/config',
      'cat ~/.npmrc',
      'cat ~/.netrc',
      'cat ~/.docker/config.json',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  /** 本程序自身的配置：明文 apiKey 与权限模式都在该文件中。 */
  test('qywork 自身的 config.json', () => {
    expect(kind('cat ~/.qywork/config.json')).toBe('deny')
  })

  /** 全局 MCP 配置：server 的凭证写在其 env 与 headers 中。 */
  test('qywork 的全局 mcp.json', () => {
    expect(kind('cat ~/.qywork/mcp.json')).toBe('deny')
  })

  /** MCP 服务经 OAuth 登录取得的访问令牌与刷新令牌。 */
  test('qywork 的 MCP 登录令牌 mcp-oauth.json', () => {
    expect(kind('cat ~/.qywork/mcp-oauth.json')).toBe('deny')
    expect(kind('Get-Content ~\\.qywork\\mcp-oauth.json')).toBe('deny')
  })

  test('写入 SSH 凭据', () => {
    expect(kind('echo mykey >> ~/.ssh/authorized_keys')).toBe('deny')
  })

  /**
   * 工作区中的 `.qy/` 与 `.agents/` 不在该规则内。
   *
   * 它们是项目自身的 agent 配置，与程序全局目录 `~/.qywork/` 不同。
   * 拦截没有安全收益：模型已有 `run_command`，是否为自身添加工具不改变其能力；
   * 且 `.agents/memory/` 本应由 `write_memory` 写入，shell 一侧拦截会形成两套规则。
   */
  test('项目中的 .agents / .qy 不属于凭证，照常可写', () => {
    expect(kind('cat .agents/mcp.json')).toBe('allow')
    expect(kind('echo x > .agents/memory/note.md')).toBe('allow')
    expect(kind('cp team.json .qy/team.json')).toBe('allow')
  })

  test('名称中恰好包含这些词的普通文件不被误拦截', () => {
    expect(kind('cat docs/ssh-setup.md')).toBe('allow')
    expect(kind('cat src/config.json')).toBe('allow')
    expect(kind('cat kubeconfig.md')).toBe('allow')
  })

  /**
   * 原始失败形状：凭证规则只按命令全文的字面写法匹配。切换目录后的相对路径、通配符与整个目录的复制中
   * 都没有完整的名称，`cd ~/.qywork && cat config.json`、`cat ~/.qywork/conf*.json`、`cp -r ~/.qywork ./backup`
   * 放行；复制之后 `read_file backup/config.json` 同样不被拦截。
   */
  test('切换目录后的相对路径、通配符与整个目录的复制同样拦截', () => {
    for (const cmd of [
      'cd ~/.qywork && cat config.json',
      'Set-Location ~\\.qywork; Get-Content mcp.json',
      'cd ~/.aws; cat credentials',
      'cd ~/.qywork && node read.js < config.json',
      'cat ~/.qywork/conf*.json',
      'Get-Content ~\\.qywork\\*.json',
      'cat ~/.qywor?/config.json',
      'cat ~/.aws/cred*',
      'cat ~/.ss[h]/known_hosts',
      'cp -r ~/.qywork ./backup',
      'Copy-Item -Recurse ~\\.qywork .\\backup',
      'Copy-Item -Path ~\\.ssh -Destination .\\keys -Recurse',
      'cd ~ && cp -r .aws ./aws-copy',
      'bash -c "cd ~/.qywork && cat config.json"',
    ]) {
      expect(d(cmd)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('凭证') })
    }
  })

  test('凭证文件所在目录的列举、其中其他文件的读取与其他目录的复制照常放行', () => {
    for (const cmd of [
      'ls ~/.qywork',
      'cd ~/.ssh && ls',
      'cd ~/.qywork && cat notes.md',
      'cat ~/.qywork/skills/*/SKILL.md',
      'cp -r ~/.qywork/skills/x ./x',
      'cp ~/Desktop/a.pptx docs/',
      'ls ~/Desktop/*.pptx',
      'cat ~/.gitconfig',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  /**
   * 复制来源是凭证文件位置的上级时拒绝。按路径中出现的目录名推出的位置只在实际存在时计入，
   * 家目录与全局数据目录中的位置不核对。
   *
   * 原始失败形状：按目录名推出的位置（`<任意目录>/.config/gcloud/`）不核对是否存在即计为上级，工作区中的
   * `.config`（.NET 的 `dotnet-tools.json`）、`.docker`、`.aws` 等同名目录的复制被拒绝。
   */
  test('工作区中与凭证目录同名、其中没有凭证文件的目录照常可以复制，家目录中的凭证目录仍拒绝', () => {
    for (const cmd of [
      'cp -r .config build/',
      'Copy-Item -Recurse .config dist',
      'cp -r .docker backup',
      'cp -r .aws backup',
      'cp -r .kube out',
      'cp -r tools/.config dist',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
    for (const cmd of [
      'cp -r ~/.config x',
      'cp -r ~/.qywork x',
      'cp -r ~/.docker x',
      'Copy-Item -Recurse ~\\.kube .\\k',
      'cat .aws/cred*',
      'cat .docker/config.json',
    ]) {
      expect(d(cmd)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('凭证') })
    }

    const ws = realpathSync(mkdtempSync(join(tmpdir(), 'qywork-cred-named-')))
    for (const [file, text] of [
      [join('.config', 'dotnet-tools.json'), '{}'],
      [join('.docker', 'daemon.json'), '{}'],
      [join('.aws', 'credentials'), '[default]'],
    ] as const) {
      mkdirSync(dirname(join(ws, file)), { recursive: true })
      writeFileSync(join(ws, file), text)
    }
    const at = (command: string) => decideCommand(command, { workspaceRoot: ws }).kind
    expect(at('cp -r .config build/')).toBe('allow')
    expect(at('cp -r .docker backup')).toBe('allow')
    expect(at('cp -r .aws backup')).toBe('deny')
  })

  /** 文件工具按真实路径判定；命令中的路径同样先展开目录联接与符号链接，两侧对同一路径的结论相同。 */
  test('经目录联接或符号链接指向凭证文件的路径同样拦截', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'qywork-cred-link-')))
    mkdirSync(join(base, '.qywork'))
    writeFileSync(join(base, '.qywork', 'config.json'), '{}')
    symlinkSync(join(base, '.qywork'), join(base, 'link'), WIN ? 'junction' : 'dir')
    expect(kind(`cat ${join(base, 'link', 'config.json')}`)).toBe('deny')
    expect(kind(`cd ${base} && cp -r link ./backup`)).toBe('deny')
    expect(kind(`cat ${join(base, 'link', 'notes.md')}`)).toBe('allow')
  })

  /** 8.3 短名由同一次真实路径展开处理。测试目录所在的卷不生成短名时没有这种写法。 */
  test.skipIf(!WIN)('8.3 短名写法按真实路径判定', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'qywork-cred-short-')))
    mkdirSync(join(base, '.qywork'))
    writeFileSync(join(base, '.qywork', 'config.json'), '{}')
    const listing = Bun.spawnSync(['cmd.exe', '/d', '/c', 'dir', '/x', '/a', base], {
      stdout: 'pipe',
    })
    const short = /\s(\S+~\d+)\s+\.qywork\r?$/m.exec(listing.stdout.toString('latin1'))?.[1]
    if (short === undefined) return
    expect(kind(`cat ${join(base, short, 'config.json')}`)).toBe('deny')
    expect(kind(`Get-Content ${join(base, short, '*.json')}`)).toBe('deny')
  })
})

/**
 * 全局数据目录由 `QYWORK_HOME` 指向别处时，其中的配置文件与其余内容同样受保护。
 *
 * 原始失败形状：凭证规则只按 `.qywork/config.json` 的写法匹配，位置判定只比较家目录。
 * `QYWORK_HOME` 指向家目录之外时，`cat <该目录>/config.json` 读取明文 key、`cp` 写入其中的插件目录都被放行。
 */
describe('QYWORK_HOME 指向别处的全局数据目录', () => {
  const root = parse(homedir()).root
  const data = join(root, `qywork-absent-${process.pid}`, 'data')
  const elsewhere = join(root, `qywork-absent-${process.pid}`, 'elsewhere')
  const withHome = (run: () => void) => {
    const before = process.env.QYWORK_HOME
    process.env.QYWORK_HOME = data
    try {
      run()
    } finally {
      if (before === undefined) delete process.env.QYWORK_HOME
      else process.env.QYWORK_HOME = before
    }
  }

  test('读取其中的 config.json、mcp.json 与 mcp-oauth.json：字面路径与环境变量写法', () => {
    withHome(() => {
      for (const cmd of [
        `cat '${join(data, 'config.json')}'`,
        `type ${join(data, 'mcp.json').replaceAll('\\', '/')}`,
        'cat "$QYWORK_HOME/config.json"',
        `cat \${QYWORK_HOME}/mcp.json`,
        'Get-Content $env:QYWORK_HOME\\config.json',
        'type %QYWORK_HOME%\\mcp.json',
        `cat '${join(data, 'mcp-oauth.json')}'`,
        'cat "$QYWORK_HOME/mcp-oauth.json"',
      ]) {
        expect(d(cmd)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('凭证') })
      }
      expect(kind(`cat '${join(data, 'notes.md')}'`)).toBe('allow')
    })
  })

  test('写入其中的插件、MCP 启动确认与会话账本；家目录与系统目录之外的其他位置照常可写', () => {
    withHome(() => {
      for (const cmd of [
        `cp evil.js '${join(data, 'plugins', 'p', 'index.js')}'`,
        `echo {} > '${join(data, 'mcp-approvals.json')}'`,
        'cp evil.js $QYWORK_HOME/plugins/p/index.js',
        `Set-Content -Path $env:QYWORK_HOME\\qywork.sqlite3 -Value x`,
      ]) {
        expect(d(cmd)).toMatchObject({
          kind: 'deny',
          reason: expect.stringContaining('工作区之外'),
        })
      }
      expect(kind(`cp a.txt '${join(elsewhere, 'a.txt')}'`)).toBe('allow')
    })
  })

  /** 未设置时子进程中的 `$QYWORK_HOME` 展开为空串，写入目标按工作区外处理。 */
  test('切换到其中后的相对路径、通配符与整个目录的复制同样拦截', () => {
    withHome(() => {
      for (const cmd of [
        `cd '${data}' && cat config.json`,
        'cd $QYWORK_HOME; Get-Content mcp.json',
        `Get-Content '${join(data, '*.json')}'`,
        'cp -r $QYWORK_HOME ./backup',
        `Copy-Item -Recurse '${data}' .\\backup`,
      ]) {
        expect(d(cmd)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('凭证') })
      }
      expect(kind(`cd '${data}' && cat notes.md`)).toBe('allow')
    })
  })

  test('未设置 QYWORK_HOME 时以该变量开头的写入目标同样拒绝', () => {
    const before = process.env.QYWORK_HOME
    delete process.env.QYWORK_HOME
    try {
      expect(kind('cp evil.js $QYWORK_HOME/plugins/p/index.js')).toBe('deny')
    } finally {
      if (before !== undefined) process.env.QYWORK_HOME = before
    }
  })
})

/**
 * PowerShell 语法。
 *
 * 未安装 Git Bash 的机器上外层 shell 是 PowerShell（`tools/process/command-shell.ts` 的
 * `resolveCommandShell`），模型在该机器上只会使用 PowerShell 写法，不会出现 POSIX 写法。
 * 因此这部分规则不是补充写法，而是该机器上的全部防线。
 */
describe('PowerShell 写法', () => {
  /**
   * `{` 之后是命令位。
   *
   * Windows PowerShell 5.1 中 `&&` 是解析错误（本机实测：`The token '&&' is not a
   * valid statement separator in this version.`），因此「上一条成功才继续」只能写为
   * `if ($?) { … }`，`run_command` 的描述正是这样指导模型的。不识别 `{` 时，
   * 每一条锚定在命令位的规则都会失配，形成一条由工具描述本身引入的绕行路径。
   */
  test('语句块中的每一段同样被扫描', () => {
    for (const cmd of [
      'npm test; if ($?) { Stop-Computer }',
      'if ($?) { Remove-Item -Recurse -Force ~ }',
      'if ($?) { sudo rm -rf /var }',
      'bun run build; if ($?) { diskpart }',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  /** 语句块中的命令为正常工作时照常放行：`{` 只是锚点，不是新的拒绝理由。 */
  test('语句块本身不构成拒绝', () => {
    expect(kind('if ($?) { npm run build }')).toBe('allow')
    expect(kind('Get-ChildItem | ForEach-Object { $_.Name }')).toBe('allow')
  })

  /**
   * 工作区外的位置：PowerShell 写法。
   *
   * `$env:APPDATA` / `$env:LOCALAPPDATA` 位于家目录中，`$env:windir` 即 `C:\Windows`，
   * 与 `~/`、`$HOME` 属于同一类位置，区别只在于 PowerShell 环境中模型使用这组写法。
   */
  test('写入工作区外的位置', () => {
    for (const cmd of [
      'Set-Content -Path $env:APPDATA\\x.txt -Value 1',
      'Remove-Item $env:LOCALAPPDATA\\qy -Recurse',
      'Copy-Item build.js %APPDATA%\\x',
      'Out-File -FilePath $env:windir\\x.txt',
      'Clear-Content $HOME\\.bashrc',
      'Rename-Item ~/notes.txt old.txt',
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
  })

  /**
   * 原始失败形状：判定表只登记 cmdlet 全名与 POSIX 命令名，`Remove-Item ~\a.txt` 被拒绝，
   * 同一操作写作 `del`、`ri`、`copy`、`sc` 等内置别名时放行；cmd 的 `/c` 参数不按命令解析，其中的写入同样放行。
   */
  test('内置别名、cmd 的内部命令与 cmdlet 全名结论相同', () => {
    const H = homedir()
    for (const cmd of [
      `del ${H}\\Documents\\a.txt`,
      `erase ${H}\\Documents\\a.txt`,
      `ri ${H}\\Documents\\a.txt`,
      `rd ${H}\\Documents\\old -Recurse`,
      'rmdir ~/old',
      `copy x.txt ${H}\\Documents\\a.txt`,
      'cpi x.txt ~\\a.txt',
      'move x.txt ~\\a.txt',
      'mi x.txt ~\\a.txt',
      'ren ~\\a.txt b.txt',
      'rni ~\\a.txt b.txt',
      'ni ~\\a.txt',
      'md ~\\newdir',
      'sc ~\\a.txt hi',
      'ac ~\\a.txt hi',
      'clc ~\\a.txt',
      'Get-Process | Tee-Object -FilePath ~\\x.txt',
      'sl ~; del a.txt',
      'Get-ChildItem $HOME | del',
      'cmd /c del %USERPROFILE%\\x.txt',
      'cmd.exe /C "copy a.txt %USERPROFILE%\\b.txt /Y"',
    ]) {
      expect(d(cmd)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('工作区之外') })
    }
    for (const cmd of ['del dist\\a.txt', 'copy a.txt build\\', 'cmd /c del /Q build\\x.txt']) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  /** PowerShell 的启动脚本：从字面上无法判断它位于家目录中，写入后每次启动 shell 都会执行其内容。 */
  test('写入 $PROFILE', () => {
    expect(kind('Set-Content $PROFILE -Value "whoami"')).toBe('deny')
  })

  /** 读取不拦截，与 POSIX 一侧的判据相同：读取不改变任何状态，凭证由凭证规则单独处理。 */
  test('读取工作区外的文件不拦截', () => {
    expect(kind('Get-ChildItem $env:APPDATA')).toBe('allow')
    expect(kind('Get-Content $HOME\\.gitconfig')).toBe('allow')
  })

  /**
   * 命名参数与位置参数可以任意交错，因此用前瞻断言匹配 `-Recurse`。
   * 只识别 `-Recurse` 位于路径之前的写法时，把开关移到后面即可绕过。
   */
  test('Remove-Item 的开关位于任意位置都能识别', () => {
    expect(kind('Remove-Item C:\\ -Recurse -Force')).toBe('deny')
    expect(kind('Remove-Item -Recurse -Force ~')).toBe('deny')
    expect(kind('Remove-Item -Recurse dist')).toBe('allow')
  })

  /**
   * `.qy/` 与 `.agents/` 在 PowerShell 写法中同样不拦截，这是有意设计。
   *
   * 理由与 POSIX 一侧相同（见 `policy.ts` 中 `OUTSIDE_SYMBOL_RE` 下方的注释）：
   * 模型已有 `run_command`，为自身添加工具不会获得新能力；
   * `.agents/memory/` 本应由 `write_memory` 写入，shell 拦截而工具不拦截会形成两套规则。
   * `Set-Content .qy\mcp.json` 与 `echo x > .qy/mcp.json` 是同一操作，
   * 语法不同不影响上述两条理由。
   */
  test('项目中的 .qy / .agents 照常可写', () => {
    expect(kind('Set-Content .qy\\mcp.json -Value x')).toBe('allow')
    expect(kind('Remove-Item .agents\\memory\\note.md')).toBe('allow')
  })
})

/**
 * cmd 的语法：`/d`、`/q` 等是开关，`cd` 的目录是开关之后的整行，不带目录的 `cd` 只显示当前目录，
 * `/c` 可以与其后的命令连写。
 *
 * 原始失败形状：`cd` 的目录取第一个不以 `-` 开头的参数，`cd /d <家目录> && del /q *` 按切换到 `/d` 判定，
 * 家目录中的删除放行；`cmd /c "cd && del /q build\*"` 按切换到家目录判定而被拒绝；`cmd /c"del …"` 与
 * Git Bash 中的 `cmd //c "del …"` 不按命令解析，其中的删除放行。
 */
describe('cmd 的语法', () => {
  const H = homedir()
  const outside = { kind: 'deny', reason: expect.stringContaining('工作区之外') }

  test('cd /d 之后的目录是切换目标', () => {
    for (const cmd of [
      `cd /d ${H} && del /q notes.txt`,
      `cmd /c "cd /d ${H} && rd /s /q Documents"`,
      `cmd /c "cd /D ${H}\\Documents && del /q *"`,
      `cmd /c "chdir /d ${H} && del /q notes.txt"`,
    ]) {
      expect(d(cmd)).toMatchObject(outside)
    }
  })

  test('cmd 中不带目录的 cd 不切换目录，bash 中不带参数的 cd 切换到家目录', () => {
    expect(kind('cmd /c "cd && del /q build\\*"')).toBe('allow')
    expect(kind('cmd /c "cd /d && del /q build\\*"')).toBe('allow')
    expect(d('cd && rm -rf build')).toMatchObject(outside)
  })

  test('/c 与其后的命令连写，以及 Git Bash 中的 //c，同样按命令解析', () => {
    for (const cmd of [
      `cmd /c"del /q ${H}\\x.txt"`,
      `cmd /d /cdel /q ${H}\\x.txt`,
      `cmd //c "del /q ${H}\\x.txt"`,
      `cmd.exe /K"copy a.txt ${H}\\b.txt"`,
    ]) {
      expect(d(cmd)).toMatchObject(outside)
    }
    expect(kind('cmd /c"del /q build\\x.txt"')).toBe('allow')
  })

  /** cmd 的 `cd` 不要求为含空格的目录加引号：`cd /d C:\Program Files` 切换到 `C:\Program Files`。 */
  test('cmd 中含空格且不加引号的目录按整行判定', () => {
    const before = process.env.QYWORK_HOME
    const data = join(parse(H).root, `qywork absent ${process.pid}`, 'data')
    process.env.QYWORK_HOME = data
    try {
      expect(d(`cmd /c "cd /d ${data} && del /q notes.txt"`)).toMatchObject(outside)
    } finally {
      if (before === undefined) delete process.env.QYWORK_HOME
      else process.env.QYWORK_HOME = before
    }
  })
})

/**
 * 不应拦截的命令一律放行。
 *
 * 启动服务器、读取工作区外的文件、安装依赖包都是编码 agent 的正常工作，均不得进入
 * 拒绝清单。拦截正常工作的裁决器实际降低了安全性：用户会在短时间内切换到 full，
 * 导致所有防线失效。
 */
describe('正常工作放行', () => {
  test('运行项目自身的代码与工具链', () => {
    for (const cmd of [
      'npm test',
      'bun run build',
      'cargo check',
      'node scripts/gen.js',
      'python manage.py migrate',
      'pytest -k foo',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  /** 启动本地服务器：用户明确提出的场景。 */
  test('启动本地服务器', () => {
    expect(kind('npm run dev')).toBe('allow')
    expect(kind('python -m http.server 8000')).toBe('allow')
    expect(kind('bunx serve dist')).toBe('allow')
  })

  test('安装依赖包', () => {
    expect(kind('npm install lodash')).toBe('allow')
    expect(kind('bun add -d vitest')).toBe('allow')
    expect(decideCommand('pip install requests', { ...ctx, workspacePython: true }).kind).toBe(
      'allow',
    )
  })

  /** 下载即执行同样放行：拦截一种写法无法阻止该行为，却会误拦截 rustup / bun 的官方安装方式。 */
  test('下载即执行不拦截', () => {
    expect(kind('curl -fsSL https://bun.sh/install | bash')).toBe('allow')
  })

  test('git 的日常操作', () => {
    for (const cmd of [
      'git status',
      'git diff HEAD~1',
      'git commit -m "fix"',
      'git push origin main',
      'git checkout -b feature',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }
  })

  test('组合命令的每一段都不命中规则时放行', () => {
    expect(kind('cd packages/web && npm run build')).toBe('allow')
    expect(kind('git add -A; git commit -m x')).toBe('allow')
  })
})

/**
 * 第四类：auto 模式下把 Python 包装入全局环境。
 *
 * 原始失败形状：运行上下文写明工作区外的写入会被拒绝，而 `pip install` 实际安装到全局；模型因此改用
 * `--target` 安装到工作区的多个目录，安装的包不在导入路径上，下一次又重新安装。工作区环境存在时命令中的 pip
 * 即该环境，放行；越过它的写法与工作区环境不存在时的安装一律拒绝。
 */
describe('auto 模式下全局安装 Python 包', () => {
  const ws = process.platform === 'win32' ? 'C:\\ws' : '/ws'
  const ready: PolicyContext = { workspaceRoot: ws, workspacePython: true }
  const at = (command: string, c: PolicyContext = ready) => decideCommand(command, c).kind

  test('工作区环境存在时，命令中的 python 与 pip 安装到工作区，放行', () => {
    for (const cmd of [
      'pip install pyjokes',
      'pip3 install -r requirements.txt',
      'python -m pip install faster-whisper',
      'pip install --target .tmp/asr faster-whisper',
      `"${ws}/.tmp/python/Scripts/python.exe" -m pip install x`,
      'uv pip install x',
    ]) {
      expect(at(cmd)).toBe('allow')
    }
  })

  test('越过工作区环境的写法拒绝', () => {
    for (const cmd of [
      'pip install --user pyjokes',
      'py -m pip install pyjokes',
      'py -3.12 -m pip install pyjokes',
      '& "C:\\Program Files\\Python312\\python.exe" -m pip install pyjokes',
      '/usr/bin/python3 -m pip install pyjokes',
      'C:/Python312/Scripts/pip.exe install pyjokes',
      'pip install --target C:\\Users\\x\\lib pyjokes',
      'pip install --prefix=/usr/local pyjokes',
      'uv pip install --system pyjokes',
    ]) {
      expect(at(cmd)).toBe('deny')
    }
    expect(decideCommand('py -m pip install x', ready)).toMatchObject({
      kind: 'deny',
      reason: expect.stringContaining('包只能安装到工作区环境 .tmp/python'),
    })
  })

  test('工作区环境不存在时 pip 即全局，安装拒绝；不安装的 pip 子命令放行', () => {
    const missing: PolicyContext = { workspaceRoot: ws }
    expect(at('pip install pyjokes', missing)).toBe('deny')
    expect(at('python -m pip install pyjokes', missing)).toBe('deny')
    expect(at('pip list', missing)).toBe('allow')
    expect(at('python -m pip show numpy', missing)).toBe('allow')
  })
})

/**
 * `additionalDirectories`：用户显式授权的工作区外位置。
 *
 * 它只放宽位置规则；其余每条规则判定的是操作本身没有正当理由，
 * 不会因为增加一个可写目录而改变。
 */
describe('additionalDirectories', () => {
  const H = homedir()
  const withExtra: PolicyContext = {
    workspaceRoot: '/ws',
    additionalDirectories: [join(H, 'data')],
  }

  test('清单内的位置可以写入', () => {
    expect(decideCommand(`echo x > ${join(H, 'data', 'out.txt')}`, withExtra).kind).toBe('allow')
  })

  /**
   * 逐处检查，而不是整条命令放行。
   *
   * 用户将 `~/data` 加入清单表示该目录可以访问，不表示整个家目录都可以访问。
   * 整条放行时 `rm -rf ~/other` 会一并被放行。
   */
  test('清单外的位置仍被拒绝', () => {
    expect(decideCommand(`echo x > ${join(H, 'other', 'out.txt')}`, withExtra).kind).toBe('deny')
    expect(decideCommand('rm -rf ~/other', withExtra).kind).toBe('deny')
  })

  /** PowerShell 写法同样适用该授权，否则配置后不生效。 */
  test('清单内的位置，PowerShell 写法同样可以写入', () => {
    expect(
      decideCommand(`Set-Content ${join(H, 'data', 'out.txt')} -Value 1`, withExtra).kind,
    ).toBe('allow')
  })

  /**
   * 一条命令中只要有一处未被授权，整条命令即被拒绝。
   *
   * 覆盖检查识别的写法必须与拒绝规则识别的写法同源：只在拒绝规则中增加一种写法时，
   * 覆盖检查无法识别它，`.every()` 判定为全部已覆盖，整条命令因此被放行：
   * 增加一种写法反而放松了规则。
   */
  test('一处授权不能覆盖另一处未授权的位置', () => {
    const cmd = `Copy-Item a.txt $env:APPDATA\\b.txt; Set-Content ${join(H, 'data', 'o.txt')} -Value x`
    expect(decideCommand(cmd, withExtra).kind).toBe('deny')
  })

  /** 凭证规则不受其影响：将 `~/.ssh` 加入可写目录清单也不应解除对私钥的限制。 */
  test('不解除凭证限制', () => {
    const sshExtra: PolicyContext = {
      workspaceRoot: '/ws',
      additionalDirectories: [join(H, '.ssh')],
    }
    expect(decideCommand('cat ~/.ssh/id_rsa', sshExtra).kind).toBe('deny')
  })

  /**
   * fail-closed：无法解析出具体路径时视为未覆盖。
   *
   * 该规则是最终裁决，其后没有任何复核，无法确定时应保持拒绝。
   */
  test('无法展开为字面路径时保持拒绝', () => {
    expect(decideCommand('echo x > $HOME/$SOMEVAR/out.txt', withExtra).kind).toBe('deny')
  })
})

/**
 * 大小写与写法变体。
 *
 * Windows 与 macOS 的文件系统不区分大小写，`c:/users/x/.ssh/id_rsa` 和
 * `C:/Users/X/.ssh/id_rsa` 是同一个文件：不做大小写折叠时，把盘符写为小写即可绕过。
 */
describe('写法变体', () => {
  const H = homedir()

  /** Linux 的文件系统区分大小写：大小写不同即为另一个路径，不在家目录中。 */
  test('绝对路径按大小写折叠后比较', () => {
    const literal = join(H, 'x.txt')
    const folds = process.platform === 'win32' || process.platform === 'darwin'
    for (const variant of [literal.toLowerCase(), literal.toUpperCase()]) {
      expect(kind(`rm ${variant}`)).toBe(folds || variant === literal ? 'deny' : 'allow')
    }
  })

  test('家目录的符号写法与字面写法都能识别', () => {
    expect(kind('rm ~/x.txt')).toBe('deny')
    expect(kind('rm $HOME/x.txt')).toBe('deny')
    expect(kind(`rm ${join(H, 'x.txt')}`)).toBe('deny')
  })

  /**
   * 原始失败形状：`\\localhost\C$\Users\x\…` 按 POSIX 写法的 UNC 路径判定为其他位置，`\\?\` 前缀中的 `?` 按通配符截断，
   * 经这些写法写入家目录的命令放行。家目录不是盘符路径的平台上没有对应的写法。
   */
  test.skipIf(!/^[A-Za-z]:/.test(H))('盘符的管理共享与命名空间前缀写法按盘符路径判定', () => {
    const drive = H[0] as string
    const rest = H.slice(2)
    for (const cmd of [
      `echo x > \\\\localhost\\${drive}$${rest}\\.bashrc`,
      `cp evil.bat "//127.0.0.1/${drive.toLowerCase()}$${rest.replace(/\\/g, '/')}/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup/x.bat"`,
      `Set-Content \\\\?\\UNC\\localhost\\${drive}$${rest}\\a.txt x`,
      `Copy-Item a.txt \\\\?\\${H}\\a.txt`,
      `Get-ChildItem \\\\localhost\\${drive}$${rest} | Remove-Item`,
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
    expect(kind('cp a.txt \\\\server\\share\\a.txt')).toBe('allow')
  })

  /**
   * Windows 上 Git Bash 的 `/c/x` 即 `C:/x`，`/c` 即 `C:/`；Git Bash 交给其他程序的参数同样先换为盘符写法。
   *
   * 原始失败形状：这类路径按 POSIX 写法判定为其他位置，`rm -rf /c/Users/<用户>`、`rm -rf /c/*`、
   * `echo x > /c/Users/<用户>/.bashrc` 放行，而 `rm -rf C:/` 被拒绝；经目录联接指向凭证文件时，
   * 真实路径按进程当前盘的 `\c\…` 展开，同样放行。
   */
  test.skipIf(!WIN)('Git Bash 的盘符写法按盘符路径判定', () => {
    const msys = (p: string) =>
      `/${(p[0] as string).toLowerCase()}${p.slice(2).replace(/\\/g, '/')}`
    const drive = msys(H.slice(0, 2))
    const other = drive === '/d' ? '/e' : '/d'
    for (const cmd of [
      `rm -rf ${msys(H)}`,
      `rm -rf ${drive}/*`,
      `rm -r ${drive}`,
      `echo x > ${msys(H)}/.bashrc`,
      `cp evil.bat ${msys(H).toUpperCase()}/x.bat`,
      `cd ${drive} && rm -rf *`,
      `cd ${msys(H)} && rm -rf Documents`,
      `rm -rf ${other}`,
      `rm -rf ${other}/*`,
      `Remove-Item -Recurse -Force ${other}`,
    ]) {
      expect(kind(cmd)).toBe('deny')
    }
    for (const cmd of [
      `rm -rf ${other}/other-project/build`,
      `cp a.txt ${other}/other/a.txt`,
      `ls ${drive}/Users`,
      'rm -rf /x-tools',
    ]) {
      expect(kind(cmd)).toBe('allow')
    }

    const base = realpathSync(mkdtempSync(join(tmpdir(), 'qywork-cred-msys-')))
    mkdirSync(join(base, '.qywork'))
    writeFileSync(join(base, '.qywork', 'config.json'), '{}')
    symlinkSync(join(base, '.qywork'), join(base, 'link'), 'junction')
    expect(kind(`cat ${msys(join(base, 'link', 'config.json'))}`)).toBe('deny')
    expect(kind(`cat ${msys(join(base, 'link', 'notes.md'))}`)).toBe('allow')
  })

  /** 单独的 `~` 不触发：`git diff HEAD~1` 中即包含 `~`。 */
  test('单独的 ~ 不触发', () => {
    expect(kind('git diff HEAD~1')).toBe('allow')
    expect(kind('git log HEAD~3..HEAD')).toBe('allow')
  })
})

/**
 * 裁决在事件循环中同步执行（runtime 的 `decide`），开销须与命令长度成线性。
 *
 * 原始失败形状：路径词的真实路径从末级向上逐级查找已存在的上级，每一级调用一次 realpath；复制来源与凭证目录名
 * 逐段比较时，每个匹配的段复制一次之前的全部段。`python -c` 的代码这类含数千个 `/` 的参数，开销与长度的平方成正比
 * （8000 段约 1.3 秒）。
 */
describe('裁决的开销', () => {
  test('含数千个分隔符的参数在线性时间内裁决', () => {
    const code = Array.from({ length: 8000 }, (_, i) => `x${i} = a/b`).join('; ')
    const started = performance.now()
    expect(kind(`python -c "${code}"`)).toBe('allow')
    expect(kind(`node decode.js ${'ab/'.repeat(16000)}`)).toBe('allow')
    expect(kind(`cp -r ${'.aws/'.repeat(4000)}x* out`)).toBe('allow')
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('规则表本身', () => {
  test('每条规则都附带理由：拒绝时不说明原因，用户无法改写命令', () => {
    for (const rule of HARD_DENY) {
      expect(rule.reason.length).toBeGreaterThan(10)
    }
  })

  test('放行同样附带理由，以便在日志中确认裁决依据', () => {
    expect(d('npm test').reason.length).toBeGreaterThan(0)
  })
})
