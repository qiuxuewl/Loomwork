# 钩子：在固定时机执行自己的命令

钩子是用户写在全局配置中的命令，在四个时机由 Loomwork 执行：

| 时机 | 何时执行 | 能做什么 |
|---|---|---|
| `PreToolUse` | 工具执行之前，可按工具名匹配 | 放行；拒绝并给出原因，原因作为该次调用的工具结果交给模型 |
| `PostToolUse` | 工具执行之后（执行器实际执行时），可按工具名匹配 | 附加一段反馈交给模型 |
| `UserPromptSubmit` | 用户发送的消息成为一轮之前，或注入运行中的一轮之前 | 附加上下文；拒绝并提示用户 |
| `Stop` | 一轮将正常结束时（模型认为已完成或等待用户） | 要求继续并给出原因 |

在设置页的「钩子」中按时机新增、修改、删除与启用停用，保存后下一次执行即使用新配置，无需重启。

---

## 边界

- **只读取全局配置**（`~/.qywork/config.json` 的 `hooks`，设置 `QYWORK_HOME` 时为该目录），不读取工作区中的文件。
  工作区文件中的钩子等于从仓库取得一条命令并在本机执行：项目 `.agents/mcp.json` 的服务因此需要用户确认后才启动，
  而钩子在每次工具调用时执行，没有可以插入确认的位置。
- **两种权限模式下都执行**。钩子是用户自己的规则，不是权限裁决：它只能拒绝，不能放行被权限规则拒绝的调用。
- **不经沙箱**：命令由用户写入，不是模型生成，以当前用户的身份运行。模型在「自动审批」下不能写入全局配置。
- **凭证剥离照常**：环境变量与 `run_command` 剥离同一批凭证（名称形似凭证的变量、值等于已配置 API Key 的变量；
  「权限」页的环境变量白名单同样适用），钩子输出中出现的 API Key 明文在交给模型与写入日志之前屏蔽。
- **子 agent、Agent Team 成员与 `qy exec` 同样执行**：四个时机都在会话层装配，桌面端、命令行与子 agent 共用。
  `UserPromptSubmit` 只用于用户本人写下的消息：子 agent 的任务由父会话的模型写下，回执与目标自动继续由系统发起，都不经过它。
  钩子可以从输入的 `parentConversationId` 区分子 agent 的会话。

## 配置格式

```json
{
  "hooks": [
    { "event": "PreToolUse", "matcher": "run_command|write_file", "command": "python ~/hooks/guard.py" },
    { "event": "PostToolUse", "matcher": "write_file|edit_file", "command": "bun ~/hooks/format.ts", "timeout": 30 },
    { "event": "UserPromptSubmit", "command": "bash ~/hooks/branch.sh" },
    { "event": "Stop", "command": "bash ~/hooks/tests.sh", "timeout": 300, "enabled": false }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `event` | `PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop` 之一 |
| `command` | 在 shell 中执行的命令 |
| `matcher` | 只用于 `PreToolUse` 与 `PostToolUse`：按工具名整名匹配的正则表达式，例如 `run_command|write_file`、`mcp__.*`。缺省匹配全部工具 |
| `timeout` | 超时秒数，1 至 600 的整数，缺省 60。超时即终止进程树，记为出错 |
| `enabled` | 只有 `false` 表示停用 |

保存时逐项校验，不合法（时机不在上表、命令为空、匹配规则不是合法的正则表达式、超时越界、含不认识的字段）时
写接口返回 422 且不落盘，设置页显示原因。

## 执行方式

- shell 与 `run_command` 相同：有 bash 时为 bash（Windows 上是 Git for Windows 自带的 bash），
  否则为 PowerShell 7，再否则为 Windows PowerShell 5.1。
- 工作目录是本会话的工作区。
- 事件内容以 JSON 经标准输入传入，输入结束后关闭。
- 标准输出与标准错误各读取前 16 KB。
- 同一时机的多条钩子按配置顺序依次执行。一条拒绝（`PreToolUse`、`UserPromptSubmit`）或要求继续（`Stop`）后不再执行其余的；
  `PostToolUse` 每一条都执行。
- `PreToolUse` 在权限裁决之前执行：被钩子拒绝的调用不再裁决；被钩子放行的调用仍经裁决。

## 输入

各时机共有的字段：

```json
{
  "event": "PreToolUse",
  "conversationId": "cv_…",
  "parentConversationId": null,
  "runId": "rn_…",
  "workspace": "D:\\projects\\demo"
}
```

`conversationId` 在 `qy exec` 的第一条消息之前为 `null`（会话尚未建立）；`runId` 在 `UserPromptSubmit` 判定一条新消息时
为 `null`（一轮尚未建立），判定注入运行中一轮的消息时为该轮的 id；`parentConversationId` 在子 agent 与 Agent Team 成员的会话中
为父会话的 id。

| 时机 | 另有的字段 |
|---|---|
| `PreToolUse` | `toolName`、`toolInput`（调用参数） |
| `PostToolUse` | `toolName`、`toolInput`、`toolResult`（`{ "status": "success" \| "failure", "message": "…" }`） |
| `UserPromptSubmit` | `prompt`（消息正文） |
| `Stop` | `continuations`（本轮已因钩子继续的次数） |

## 输出与退出码

| 退出码 | 含义 |
|---|---|
| 0 | 通过。标准输出以 `{` 开头时按下方 JSON 判定，否则不作判定 |
| 2 | 拒绝，标准错误是原因 |
| 其他 | 钩子出错：不阻断，写入日志，并作为执行事实交给模型（运行面板中可见） |

退出码 0 时的 JSON：

```json
{ "decision": "block", "reason": "原因" }
{ "context": "附加内容" }
```

- `decision`：`allow` 或 `block`。`block` 与退出码 2 相同，原因取 `reason`。
- `context`：只有 `PostToolUse` 与 `UserPromptSubmit` 接受。
- 无法解析的 JSON 与不支持的字段记为钩子出错，不按放行处理。

「拒绝」在各时机的含义：

| 时机 | 拒绝（退出码 2 或 `block`） | `context` |
|---|---|---|
| `PreToolUse` | 不执行该调用，原因作为工具结果交给模型 | 不接受 |
| `PostToolUse` | 调用已执行，不能撤销：原因与 `context` 同样作为反馈交给模型 | 反馈 |
| `UserPromptSubmit` | 消息不写入、不交给模型；界面显示原因（运行中注入的消息无法向发送方报错，拒绝的事实交给模型） | 附在该消息之后交给模型 |
| `Stop` | 本轮继续，原因交给模型 | 不接受 |

`Stop` 在同一轮中最多使本轮继续 3 次：与对话循环中其余不经用户的继续取同一个数（重复无进展连续三次停止、
输出连续三次截断停止、目标连续三轮未推进停止）。达到上限后钩子仍会执行，但本轮照常结束，用户发送下一条消息时计数从零开始。
以出错、用户中断、连续无进展或输出连续截断结束的一轮不经过 `Stop`。

## 在哪里看到结果

- `PreToolUse` 的拒绝：会话中该工具行显示为失败，正文是拒绝原因。
- `UserPromptSubmit` 的拒绝：会话中显示错误卡。
- 反馈、附加上下文、要求继续的原因与钩子出错：作为执行事实交给模型，在运行面板对应请求的消息条目中可见。
- 每次执行（时机、命令、工具名、耗时、结果、拒绝原因或出错原因）写入日志，范围为 `[hooks]`：
  桌面端与 `qy serve` 写入 `~/.qywork/logs/qy.log`，`qy exec` 输出到标准错误。

## 示例

拒绝写入 `.env`（`PreToolUse`，`matcher` 为 `write_file|edit_file`）：

```python
import json, sys
call = json.load(sys.stdin)
path = str(call["toolInput"].get("path", ""))
if path.endswith(".env"):
    print("不允许修改 .env 文件", file=sys.stderr)
    sys.exit(2)
```

写入后格式化并把结果交给模型（`PostToolUse`）：

```bash
#!/bin/bash
path=$(python -c 'import json,sys; print(json.load(sys.stdin)["toolInput"].get("path",""))')
prettier --write "$path" > /dev/null 2>&1 || echo '{"context": "prettier 格式化失败，文件保持原样"}'
```

测试通过之前不结束本轮（`Stop`）：

```bash
#!/bin/bash
cat > /dev/null
if ! out=$(bun test 2>&1); then
  echo "测试未通过，修复后再结束：$(echo "$out" | tail -n 20)" >&2
  exit 2
fi
```

为每条消息附加当前分支（`UserPromptSubmit`）：

```bash
#!/bin/bash
cat > /dev/null
echo "{\"context\": \"当前 git 分支：$(git branch --show-current)\"}"
```
