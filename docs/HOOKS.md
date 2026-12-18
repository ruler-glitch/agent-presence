# Agent Presence · 接入指南（hooks）

`presence_claude_hook.py` 是一个**单文件、零依赖、多平台**的 hooks 适配器：
它把 stdin 上的 hook JSON（各平台格式不同）**自动识别**并归一化成 `POST 127.0.0.1:8793/pos`。
它**永远 `exit 0`、默认不写 stdout**——不会阻断、不会改写任何工具调用。

```
任何支持 command hook 的 agent ──(stdin JSON)──▶ presence_claude_hook.py ──HTTP──▶ VSCode Agent Presence
```

> 已实测：Claude Code、dsh。
> 按官方文档样例（dry-run 验证过）：Gemini CLI、Cursor、Cline、Codex CLI。

---

## 0. 它怎么识别

| 你看到什么 | 判定 | 处理 |
|---|---|---|
| 有 `hook_event_name` ∈ `PreToolUse` / `UserPromptSubmit` / `SessionStart` … | Claude Code / dsh 格式 | 用 `tool_name` + `tool_input`；工具名大小写不敏感 |
| 有 `hook_event_name` ∈ `BeforeTool` / `BeforeAgent` | Gemini CLI | `BeforeAgent`→prompt；`BeforeTool` 用 `tool_name`+`tool_input` |
| 有 `hook_event_name` ∈ `beforeReadFile` / `afterFileEdit` / `beforeSubmitPrompt` | Cursor | 文件级事件（无需工具名） |
| 有 `hookName` | Cline | `UserPromptSubmit` / `PreToolUse` / `tool_call` / `prompt_submit` |
| `type == "agent-turn-complete"` | Codex CLI `notify` | 只记轮次/提示词（无位置） |
| 其它 | unknown | `--dry-run` 输出 `{"kind":"unrecognized",…}`；去 `classify()` 补 |

**工具名 → 归一化**：

- 读：`read` · `read_file` · `read_files` · `view_file`
- 改：`edit` · `multiedit` · `multi_edit` · `edit_file` · `replace` · `replace_in_file` · `str_replace` · `apply_diff`
- 写（全量覆盖/新建）：`write` · `write_file` · `write_to_file` · `create_file`
- 补丁：`apply_patch`（按 `*** Add File:` / `*** Update File:` / `*** Delete File:` 逐文件上报）
- 行号：`old_string` 在改前文件里反查（Claude `Edit`、dsh `edit`、Gemini `replace` 都能精确到行与范围）；`offset/limit`→行范围；`content` 行数→范围。
- **turn 前缀**：Claude/dsh `cc-`、Gemini `gm-`、Cline `cl-`、Cursor `cu-`、Codex `cx-`，形如 `cc-<session_id 前 6 位>-<本次会话第几次用户输入>`；`prompt` = 该次用户输入前 200 字。

**Windows 注意**：读 stdin 用 `sys.stdin.buffer.read()` 再 UTF-8 解码（避免 GBK 代码页把中文 JSON 弄坏）；状态文件（记 prompt/turn）对 Claude 走 `%TEMP%\hermes-presence-claude\state-<agent>.json`（按 agent 分文件 + 原子写），对 dsh 走**工作区** `.presence-hook-state.json`（dsh 沙箱会丢 TEMP 写入）。
**令牌**：适配器每次 POST 会读 `%TEMP%/hermes-agent-presence.token`（或环境变量 `AGENT_PRESENCE_TOKEN`）带上 `X-Presence-Token`——不用任何配置；不存在时自动不带头（老版本扩展/已关令牌时也通）。
调试：`HERMES_PRESENCE_HOOK_DEBUG=1` → `%TEMP%/hermes-presence-hook-debug.log` 与 cwd `.presence-hook-debug.log` 各一行一条；`--dry-run` 只打印归一化结果。

---

## 1. Claude Code ✅ 真机验证过

VSCode 的 Claude Code 插件与 CLI **共用**同一个 native binary 和同一份 `~/.claude/settings.json`，配一次两边都生效。

`~/.claude/settings.json`（合并进已有 `hooks`）：

```jsonc
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command",
                     "command": "\"C:/Python312/python.exe\" \"C:/path/to/presence_claude_hook.py\"" } ] }
    ],
    "PreToolUse": [
      { "matcher": "Read|Edit|MultiEdit|Write",
        "hooks": [ { "type": "command",
                     "command": "\"C:/Python312/python.exe\" \"C:/path/to/presence_claude_hook.py\"" } ] }
    ]
  }
}
```

- 默认 agent 名就是 `Claude Code`；想换加 `--agent "My Claude"`。
- 想同时收 `FileChanged` 等其他事件可自行加 event key（脚本对不认识的事件直接忽略）。
- 验证：让它读/改一个文件，`GET /records?limit=5` 应看到 `agent:"Claude Code"`、`turn:"cc-…-1"`、`prompt:"…"`，写记录 `canRollback:true`。

---

## 2. dsh（DeepSeek Harness）✅ 真机验证过

dsh 内置 `@deepseek-ai/dsh-hooks-claude-code` 插件（Claude hooks 兼容桥）。

**① 写 hook 配置文件** `~/.dsh/presence-hooks.json`（命令走 pwsh：**开头要 `&`**）：

```jsonc
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command",
                     "command": "& \"C:/Python312/python.exe\" \"C:/path/to/presence_claude_hook.py\" --agent dsh" } ] }
    ],
    "PreToolUse": [
      { "matcher": "Read|Edit|MultiEdit|Write|read|edit|write|apply_patch",
        "hooks": [ { "type": "command",
                     "command": "& \"C:/Python312/python.exe\" \"C:/path/to/presence_claude_hook.py\" --agent dsh" } ] }
    ]
  }
}
```

**② 在 profile 的 `cordis.patch.yml` 插入插件行**（`~/.dsh/profiles/<profile>/cordis.patch.yml`，不要破坏原有列表——在文件末尾追加）：

```yaml
- insert:
    - id: hooks-claude-code
      name: '@deepseek-ai/dsh-hooks-claude-code'
      config:
        configPath: C:/Users/<you>/.dsh/presence-hooks.json
```

**③ 插件版本要和 dsh 运行时对齐**（版本不一致会被静默禁用并告警）：

```bash
dsh plugin --profile <profile> add @deepseek-ai/dsh-hooks-claude-code@<dsh版本> @deepseek-ai/dsh-hook-protocol@<dsh版本>
# 例：dsh 0.3.0-rc.2 → 两个都 @0.3.0-rc.2
```

**踩过的坑（都已处理）**：

- dsh 工具名是**小写**：`read / edit / write / apply_patch`（matcher 要带上小写名）。
- dsh 沙箱（workspace-write）会**丢弃对 TEMP 的写入**：适配器把状态文件放在**工作区** `.presence-hook-state.json` → 给你的项目 `.gitignore` 加上 `.presence-hook-state.json`。
- hook 由 **pwsh** 执行：带空格的路径要 `& "…" "…"`。
- `dsh --profile headless "…"` CLI 需要 `DEEPSEEK_API_KEY` 环境变量（或用 web 的 Models 页写 credentials）。
- 不在白名单的 hook 命令会得到 `Access is denied.` 之类错误——用 `dsh` 日志/会话记录里的 `hook/result` 看 `exitCode/stderrSummary` 排查。

---

## 3. Gemini CLI（按官方 hooks 文档样例，未真机）

`settings.json`（项目 `.gemini/settings.json` 或用户级；或在扩展的 `hooks/hooks.json`）加 `hooks` 块：

```jsonc
{
  "hooks": {
    "BeforeAgent": [
      { "hooks": [ { "type": "command", "name": "presence",
                     "command": "python /path/to/presence_claude_hook.py --agent \"Gemini CLI\"" } ] }
    ],
    "BeforeTool": [
      { "matcher": "read_file|write_file|replace",
        "hooks": [ { "type": "command", "name": "presence",
                     "command": "python /path/to/presence_claude_hook.py --agent \"Gemini CLI\"" } ] }
    ]
  }
}
```

事件名是 `BeforeTool` / `BeforeAgent`（不是 Claude 的 PreToolUse/UserPromptSubmit）；工具：`read_file`（`file_path` + `offset`/`limit`）、`write_file`、`replace`（`old_string`/`new_string`）。脚本对 `BeforeTool` 收到但工具不认识的情况直接忽略（不返回任何输出 → 不会拦）。

> 参考：<https://geminicli.com/docs/hooks/reference>

---

## 4. Cursor（按官方文档样例，未真机）

`~/.cursor/hooks.json`（或项目 `.cursor/hooks.json`）：

```jsonc
{
  "version": 1,
  "hooks": {
    "beforeSubmitPrompt":  [ { "command": "python /path/to/presence_claude_hook.py --agent Cursor" } ],
    "beforeReadFile":      [ { "command": "python /path/to/presence_claude_hook.py --agent Cursor" } ],
    "afterFileEdit":       [ { "command": "python /path/to/presence_claude_hook.py --agent Cursor" } ]
  }
}
```

- Cursor 在 **Windows 上是用 PowerShell 跑 hook 命令**的 → 命令写成 `& "C:/Python312/python.exe" "C:/path/to/presence_claude_hook.py" --agent Cursor`。
- ⚠️ `afterFileEdit` 在**文件写完以后**才触发 → 我们抓到的是“改后”内容当 before（该记录的 before 快照不准，回滚要谨慎）；要精确 before 得等 Cursor 提供 before-file-edit 类事件。
- `beforeReadFile` 的 payload 有 `file_path` + 全文 `content` → 记为 read（行 1）。

> 参考：<https://cursor.com/docs/hooks>

---

## 5. Cline（按官方文档样例，未真机）

**v3.36 文件 hooks**：可执行文件，放在工作区 `.clinerules/hooks/` 或全局 `~/Documents/Cline/Hooks/`，名字必须**精确**叫 `PreToolUse` / `UserPromptSubmit`（无扩展名，第一行 shebang）。Cline 会把 hook 的 **stdout 当 JSON 读**（`{"cancel": false}` 放行），所以用一个薄包装脚本：

```python
#!/usr/bin/env python3
# 文件：.clinerules/hooks/PreToolUse   （或 UserPromptSubmit，同一个包装）
import subprocess, sys
data = sys.stdin.buffer.read()
try:
    subprocess.run([sys.executable, r"C:/path/to/presence_claude_hook.py", "--agent", "Cline"],
                   input=data, timeout=10)
except Exception:
    pass
sys.stdout.write('{"cancel": false}\n')   # 不拦任何操作
```

- payload：`{"hookName":"PreToolUse","taskId":"…","preToolUse":{"toolName":"read_file","parameters":{"path":"…"}}}`（或 `"UserPromptSubmit"` + `userPromptSubmit.prompt`）；SDK 新版：`hookName:"tool_call"` + `tool_call.name/input`。两种适配器都认。
- ⚠️ Cline v3.36 的文件 hooks 文档写明 **Windows 暂不支持**（Unix/macOS 才可执行）。SDK 版可考虑 `.cline/hooks/`。

> 参考：<https://github.com/cline/cline/blob/main/.clinerules/hooks/README.md> · <https://github.com/cline/cline/blob/main/sdk/examples/hooks/README.md>

---

## 6. Codex CLI（只有轮次，没有位置 —— 机制上限）

`~/.codex/config.toml`：

```toml
notify = ["C:/Python312/python.exe", "C:/path/to/presence_claude_hook.py", "--agent", "Codex"]
```

- Codex CLI 的 hook 面只有 `notify`，只发一个事件 `agent-turn-complete`（payload：`thread-id`、`turn-id`、`input-messages`、`last-assistant-message`）；payload 作为**最后一个命令行参数**（不是 stdin）传入，适配器已处理。
- 因此它**只能**记轮次/提示词（`turn: cx-<thread前6位>-<n>`），**没有文件/行位置** → 不会产生代码标注，也不会/不能回滚。这是 Codex 自身 hook 能力上限。

> 参考：<https://learn.chatgpt.com/docs/config-file/config-advanced>

---

## 7. 扩展适配器

给新平台补适配：在 `presence_claude_hook.py` 里
1. `classify()` 加它的 `hook_event_name` / `hookName`；
2. `tool_kind()` / `READ_TOOLS·EDIT_TOOLS·WRITE_TOOLS·PATCH_TOOLS` 加它的工具名；
3. `PATH_KEYS / OLD_KEYS / CONTENT_KEYS` 加它的参数名（默认 `file_path/path/filePath` 等已覆盖大部分）；
4. 用 `python presence_claude_hook.py --dry-run --state-file /tmp/s.json --agent X < sample.json` 自测：识别不了的输入输出 `{"kind":"unrecognized",…}`。

## 8. 安全 / 边界

- 适配器只**发**一个本地 HTTP 请求到 `127.0.0.1:8793`，不读不改不删任何文件、不执行任何 agent 给的命令。
- 任何异常都在内部吞掉并 `exit 0`——不会阻断或干扰 agent 的工具调用。
- `agent` 名是配置里 `--agent` 决定的（不是 payload 自带的），多 agent 场景各自配置即可。
- 扩展端有本地令牌（`X-Presence-Token`，适配器自动读令牌文件带上）；`agent` 名仍是配置里 `--agent` 自报，不做 per-agent 身份甄别。
