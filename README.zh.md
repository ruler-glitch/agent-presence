# Agent Presence

> **让 AI agent 在 IDE 里的工作看得见。** 它读到哪一行、改了哪一行、哪一轮、谁让它改的——都留在代码上。

**中文** | [English](https://github.com/ruler-glitch/agent-presence/blob/main/README.md)

一个 VSCode 扩展 + 本地 HTTP 接口 + 一组 CLI / hooks 适配器。
任何 agent（Hermes、Claude Code、dsh、Gemini CLI、Cursor、Cline、Codex CLI…）只要把 `{file, line}` 往 `127.0.0.1:8793/pos` 报一下，VSCode 就会：

- 自动打开文件、滚动到那一行居中；
- 按 **agent 颜色**高亮该行（行尾标签 `◂ Hermes · 写·改 · #12`）；
- 状态栏显示 `◎ Hermes → app.py:76`；
- 在活动栏「**留痕**」面板记一条流水（版本 / 时间 / agent / 文件:行 / 动作 / 提示词），按**轮次**分组；
- 写操作**自动存快照**，可在面板里 diff 预览后 **↩ 回滚**（单条 / 整轮 / 离线）；
- 记录池可导出 **JSON（含快照，可离线回滚）** / **Markdown**。


> 零依赖：`extension.js` 纯 JS，没有 npm 依赖、没有构建步骤；Python 脚本只用标准库。
>
> **界面语言**：跟随 VSCode 的显示语言 —— `zh-*` → 中文，其它 → English（面板、状态栏、通知、命令面板、设置说明）。

---

## 快速开始

1. **装扩展**：在 VSCode 扩展面板搜 `Agent Presence` / `留痕`（发布者 `youche`），或命令行 `code --install-extension youche.agent-presence`；离线可下载 `.vsix` 用 *Extensions: Install from VSIX…*。开发方式见下文「从源码使用（git clone）」。活动栏会出现一个图标；想放到窗口最右侧：**右键图标 → Move to Secondary Side Bar**，或直接拖到右侧。

2. **上报一个位置**（扩展在启动时会监听 `127.0.0.1:8793`）：

   ```bash
   curl -s http://127.0.0.1:8793/ping       # → pong
   TOKEN=$(cat "$TEMP/hermes-agent-presence.token")
   curl -s -X POST http://127.0.0.1:8793/pos \
     -H "Content-Type: application/json" -H "X-Presence-Token: $TOKEN" \
     -d '{"file":"C:/path/to/app.py","line":76,"action":"read","agent":"Hermes"}'
   ```

   或者用自带的 CLI（参数表见下文）：

   ```bash
   python agent_pos.py "C:/path/to/app.py" 76 --to 90 --action write --op edit \
          --agent Hermes --turn "#12" --prompt "用户这轮说了什么" --note "改登录逻辑"
   ```

   > **写操作请先报 `/pos` 再改文件** —— 扩展在收到 write 的 `/pos` 时抓「改前」快照，回滚才有依据；改完可以 `POST /done` 立即收尾「改后」快照（不调也行，1.5 s 后自动收）。

3. **接 agent**：不想手搓 curl？`presence_claude_hook.py` 是 hooks 适配器（自动识别 Claude Code / dsh / Gemini CLI / Cursor / Cline，Codex CLI 仅轮次），配置示例见 [`docs/HOOKS.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/HOOKS.md)。

## 从源码使用（git clone）

```bash
git clone https://github.com/ruler-glitch/agent-presence.git
cd agent-presence
```

**不需要构建、不需要 `npm install`**——`extension.js` 是纯 JS。装法三选一：

**A. 按 F5 调试运行** —— 用 VSCode 打开这个文件夹，按 `F5`（`.vscode/launch.json` 里的 `Run Extension`）。会弹出一个「Extension Development Host」窗口并带着扩展跑；每次 F5 都会重载改动。

**B. 手动放进扩展目录** —— 把文件夹改名为 `youche.agent-presence-0.6.0`（必须是 `<发布者>.<名字>-<版本>` 格式），移进扩展目录（macOS/Linux：`~/.vscode/extensions/`；Windows：`%USERPROFILE%\.vscode\extensions\`），然后执行 **Developer: Reload Window**。

**C. 自己打一个 `.vsix`**

```bash
npx --yes @vscode/vsce package          # → agent-presence-0.6.0.vsix
code --install-extension agent-presence-0.6.0.vsix
```

装好之后用法和商店版一模一样：活动栏有图标、本地接口 `127.0.0.1:8793` 在监听。`python agent_pos.py --help` 看 CLI 参数（Python 3，只用标准库）；想让 agent 自动上报见 [`docs/HOOKS.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/HOOKS.md)。

---

## 特性一览

| 能力 | 说明 |
|---|---|
| **实时位置** | `POST /pos` → 打开文件 / 居中滚动 / 行高亮（读、写·增、写·改、写·删）/ 状态栏；`agentPresence.autoOpen`、`preserveFocus` 可关自动打开或保留焦点 |
| **多 agent** | 按 agent 记色：8 色板自动分配 + 面板取色器改色 + 已存 `globalState`；新名字自动拿下一个色 |
| **匿名 / 改名** | 不带 agent → `Your Agent (unknown)`（灰 `#8A8F98`）；`agentPresence.agentAliases` 只改显示不改记录；`defaultAgentName` 可给无名上报起名 |
| **记录池** | 每条 `/pos` 追加 `{ts, version, agent, anonymous, file, lines, action, op, note, turn?, prompt?, before?, after?}`（上限 3000，`globalState` 持久化，面板展示最近 250 条）。`version` = git 分支名（detached→`@短sha`；无 git→`文件名 · YYYY-MM-DD`）。**记录只给人看，agent 不需要读取它** |
| **轮次（turn）** | 新 turn 到达 → 自动清掉上一轮代码标注（记录仍在）；面板按轮分组，轮头显示提示词摘要与 `↩ 本轮`；`prompt` 截断 200 字 |
| **标注选择** | 默认显示最新一轮标注；**点记录** = 看这条标注并**跳转**到那一行（点别的记录就换掉）；记录**前面打勾** = **保留**（多选累积，取消打勾移除，打勾不跳转）；顶部 `标注：选中 N 条 [清除]` |
| **快照 & 回滚** | write 前抓 before 快照（整文件 sha256 → blob）、after 自动/`/done` 收尾；面板 `↩` → `vscode.diff` 预览 → 确认 → 写回 before（before=null 则删文件）；回滚本身也留记录（可再回滚）；`↩ 本轮` 把整轮涉及文件还原；命令面板 `Agent Presence: 回滚…` |
| **离线回滚** | `presence_rollback.py export.json --list / --record <ts> / --at <ts> [--apply]`，默认 dry-run、写前 `.presence-bak.<ts>` 备份 |
| **导出** | JSON `schema: "agent-presence-export.v2"`（含 `blobs: {sha256: 全文}`）/ Markdown 表格；走系统「另存为」 |
| **hooks 适配器** | `presence_claude_hook.py` 自动识别：Claude Code / dsh / Gemini CLI / Cursor / Cline（`read·write·edit·apply_patch` 等归一）；Codex CLI 只给 `notify` 轮次 |
| **本地 & 安全** | 只绑 `127.0.0.1`；带 `Origin` 头的浏览器请求 → 403；**本地令牌**：`X-Presence-Token`（扩展启动时自动生成 32 位 hex，写到 `%TEMP%/hermes-agent-presence.token`，CLI 与 hooks 适配器自动读取；`/ping` 免令牌）；body >64KB → 413 |

---

## 侧栏面板（活动栏「Agent Presence」）

- **留痕颜色**：每个 agent 一个取色器 + 8 色板（`#66C4FF #F2B441 #57DF9B #FF6B5E #B58CFF #FF8AC7 #7CE3E1 #E8E2D2`）
- **版本**：当前 git 分支名
- **记录池**：按轮分组，轮头 `轮 #2  提示词摘要  [↩ 本轮]`；每条 `时间 · agent · 动作 · 文件:行 · 备注`，带快照的写记录右侧有 `↩`
- **顶部状态行**：`标注：最新轮（点记录=看+跳转；前面打勾=保留）` / `标注：选中 N 条（打勾=保留 · 点记录=看+跳转）[清除]` 
- **每条记录前面有复选框**：打勾 = 保留这条标注；记录本体的点击 = 显示标注并跳转到该行
- **按钮**：`导出 JSON` · `导出 Markdown` · `清空`

命令面板（`Ctrl+Shift+P`）里还有：`Agent Presence: 清除位置高亮` · `跳到 Agent 当前位置` · `导出记录池 (JSON)` · `回滚（选一条写留痕 → 回到它之前）`。

---

## HTTP 接口（`127.0.0.1:8793`）

| 方法 & 路径 | 说明 |
|---|---|
| `POST /pos` | body：`{file, line, lineEnd?, col?, action: "read"\|"write", op?: "add"\|"edit"\|"del", note?, agent?, turn?, prompt?}` → `200 {ok:true}`；未知 agent 自动分色；`agent` 缺省 → `Your Agent`(unknown) |
| `POST /done` | `{file?}` → 立刻抓 pending 写记录的 after 快照（否则 1.5 s 后自动抓） |
| `POST /rollback` | `{ts}` → 回滚到那条写记录之前（程序化直生效；UI 入口带 diff 预览） |
| `POST /rollback-turn` | `{turn}` → 把该轮改过的每个文件还原到该轮开始前（每个文件取该轮最早写记录的 before） |
| `POST /clear` | 清掉所有高亮与选中（记录池不动） |
| `POST /records/clear` | 清空记录池 + 快照 blob（= 面板「清空」） |
| `POST /state/reset` | 重置全部状态：记录池、快照、选中、颜色、轮次（= 干净初始状态） |
| `GET /records?limit=N` | `{ok, total, pending, records:[…]}`（倒序/按 limit） |
| `GET /state` | `{ok, listening, port, version, latest, total, currentTurn, currentVersion, agentColors}` |
| `GET /ping` | `pong` |

错误约定：坏 JSON → 400 `{"ok":false,"error":"bad json"}`；缺 `file` → 422；文件不存在 → 422；带 `Origin` → 403；**没带/带错 `X-Presence-Token` → 401**（`/ping` 除外）；body >64KB → 413；未知路径 → 404。

> 令牌文件：`%TEMP%/hermes-agent-presence.token`（或 `$TMPDIR`）。自写脚本带 header `X-Presence-Token: <令牌>`；也可用环境变量 `AGENT_PRESENCE_TOKEN` 覆盖。

字段级细节、快照协议与导出 schema 见 [`docs/USAGE.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/USAGE.md)。

---

## 设置项（Settings → Agent Presence）

| 设置 | 默认 | 说明 |
|---|---|---|
| `agentPresence.port` | `8793` | 本地 HTTP 监听端口（仅 127.0.0.1） |
| `agentPresence.autoOpen` | `true` | 收到位置后自动打开文件并滚动到该行 |
| `agentPresence.preserveFocus` | `false` | `true` = 不抢编辑器焦点（只看高亮） |
| `agentPresence.defaultAgentName` | `Your Agent` | 不带 agent 名的上报记成这个名字（仍带 `(unknown)`） |
| `agentPresence.agentAliases` | `{}` | 显示名映射（只改显示，记录/导出仍是原名），如 `{"Hermes": "小赫"}` |

---

## 接入真实 agent（hooks）

`presence_claude_hook.py` 读 hook 的 stdin JSON（`UserPromptSubmit` / `PreToolUse` / `BeforeTool` / `beforeSubmitPrompt` / …），把「读/写文件」工具转成 `POST /pos`，并且**永远 `exit 0`、默认不写 stdout**——不会影响工具本身。

| 平台 | 识别到的事件 / 工具 | 怎么接 | 备注 |
|---|---|---|---|
| **Claude Code** | `UserPromptSubmit` / `PreToolUse`；`Read·Edit·MultiEdit·Write` | `~/.claude/settings.json` 的 `hooks` | 已实测；VSCode 插件与 CLI 共用同一份 settings |
| **dsh**（DeepSeek Harness） | 同 Claude 格式；`read·edit·write·apply_patch`（小写） | `~/.dsh/presence-hooks.json` + profile `cordis.patch.yml` | 已实测；apply_patch 支持多文件；沙箱会丢 TEMP 写入 → 状态落工作区 |
| **Gemini CLI** | `BeforeAgent`（prompt） / `BeforeTool`；`read_file·write_file·replace` | `settings.json` 的 `hooks` 块 | 按官方 hooks 文档样例 |
| **Cursor** | `beforeSubmitPrompt` / `beforeReadFile` / `afterFileEdit` | `~/.cursor/hooks.json` 或 `.cursor/hooks.json` | ⚠️ afterFileEdit 在写**之后** → 该记录 before 快照不准 |
| **Cline** | `hookName`：`UserPromptSubmit` / `PreToolUse` / `tool_call` | `.clinerules/hooks/` 或 `~/Documents/Cline/Hooks/` | v3.36 与 SDK 两种 payload 都认；v3.36 Windows 暂不支持 hooks |
| **Codex CLI** | `notify` 的 `agent-turn-complete` | `~/.codex/config.toml` 的 `notify = [...]` | ⚠️ **只有轮次/提示词，没有文件位置**（没有逐工具 hook） |
| 其它 / 未知 | — | — | `--dry-run` 输出 `{"kind":"unrecognized"}` |

每个平台的**完整配置片段**、字段映射、turn 命名（`cc-` / `gm-` / `cl-` / `cu-` / `cx-`）、Windows 注意事项 → [`docs/HOOKS.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/HOOKS.md)。

---

## 仓库结构

| 路径 | 作用 |
|---|---|
| `extension.js` | 扩展主体（~960 行，零依赖）：HTTP 服务、装饰/状态栏、Webview 侧栏、记录池、快照/回滚、导出 |
| `package.json` | 扩展清单：活动栏容器 / webview 视图 / 命令 / 设置项 |
| `resources/icon.svg` | 活动栏图标（文件轮廓 + 扫描行 + 渐淡留痕光点） |
| `agent_pos.py` | CLI 上报工具（`--to` 行范围、`--op`、`--agent`、`--turn`、`--prompt`、`--note`、`--clear`、`--state`） |
| `presence_claude_hook.py` | 多平台 hooks → `/pos` 适配器（Claude Code / dsh / Gemini CLI / Cursor / Cline / Codex CLI） |
| `presence_rollback.py` | 离线回滚：用导出的 JSON 把文件还原到某条记录之前 / 某个时刻之前 |
| `docs/USAGE.md` | **使用说明书**（字段、面板、回滚、导出、FAQ、边界） |
| `docs/HOOKS.md` | **接入指南**（各平台 hooks 配置 + 映射 + 排查） |
| `LICENSE` | MIT |

## 已知边界

- **身份是自报的**：`agent` 字段全靠调用方如实填写（令牌只挡“别的进程随手调接口”，不做 per-agent 身份甄别）。
- **只绑 127.0.0.1** + 本地令牌：`Origin` → 403、无/错 `X-Presence-Token` → 401（`/ping` 除外）、body ≤64KB、无限流。同一用户下的进程能读令牌文件——这是本地工具的信任模型，不是沙箱。
- **单端口单实例**：多个 VSCode 窗口时，只有一个进程在监听 8793；相对路径需要打开工作区文件夹。
- **快照限制**：只支持 UTF-8 文本；单文件 >512K 字符 → 记 `oversize` 不可回滚；blob 池 ~3M 字符按 LRU 淘汰最旧；`before` 依赖「写前先报 `/pos`」协议。
- **Cursor** 的 `afterFileEdit` 在写之后 → 其 before 快照不准；**Codex CLI** 没有逐工具 hook，只能记轮次/提示词。
- 记录里的 `prompt` 会进导出 JSON（可能含敏感内容）；记录池上限 3000 条。

## License

[MIT](https://github.com/ruler-glitch/agent-presence/blob/main/LICENSE) © 2026 YOUCHE (由彻)

---

> English reader? See the English README: [`README.md`](https://github.com/ruler-glitch/agent-presence/blob/main/README.md) — the full manual (`docs/`) is still in Chinese.
