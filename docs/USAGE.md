# Agent Presence · 使用说明书

适用版本：v0.5.0（扩展）+ 多平台 hooks 适配器。
面板/高亮怎么用、HTTP 字段怎么填、回滚怎么算、出问题看哪——都在这。

---

## 1. 安装、更新、卸载

**安装**（无需构建、无 npm 依赖）：

```
Windows : 复制本目录 → %USERPROFILE%\.vscode\extensions\youche.agent-presence-0.5.0\
macOS/Linux : 复制本目录 → ~/.vscode/extensions/youche.agent-presence-0.5.0/
```

然后 VSCode 里 `Ctrl+Shift+P` → **Developer: Reload Window**（或直接重开 VSCode）。
活动栏会出现图标（名字「Agent Presence」）。想放窗口最右侧：**右键活动栏图标 → Move to Secondary Side Bar**（或拖过去）。

**必须包含的文件**：`extension.js`、`package.json`、`resources/icon.svg`（其余 `agent_pos.py` / `presence_*.py` / `docs/` 是给 CLI 与 hooks 用的，可一起放）。

**更新**：用新版本文件覆盖安装目录里的同名文件 → Reload Window（`/state` 的 `version` 会变）。
**卸载**：删掉那个扩展文件夹 → Reload Window。

**怎么确认在跑**：`curl -s http://127.0.0.1:8793/ping` → `pong`；或 `curl -s http://127.0.0.1:8793/state` 看 `version / total / currentTurn`。

---

## 2. 两种上报方式

### 2.1 HTTP：`POST 127.0.0.1:8793/pos`

```jsonc
{
  "file": "C:/repo/app.py",   // 必填：绝对路径；或工作区相对路径（需已打开工作区文件夹）
  "line": 76,                  // 必填：1-based 行号
  "lineEnd": 90,              // 可选：行范围终点（含）
  "col": 1,                    // 可选
  "action": "read",            // "read" | "write"（缺省 read）
  "op": "edit",                // action=write 时可选："add" 增 | "edit" 改 | "del" 删
  "agent": "Hermes",           // 可选：不写 → 记为 Your Agent (unknown)
  "note": "在读登录逻辑",       // 可选：备注
  "turn": "#12",               // 可选：轮次 id（新 turn 到达会清掉上一轮代码标注）
  "prompt": "用户这轮说了什么"  // 可选：≤200 字（超出截断）
}
```

**鉴权**：除 `GET /ping` 外都要带 header `X-Presence-Token: <令牌>`。令牌由扩展启动时自动生成（32 位 hex），写在 `%TEMP%/hermes-agent-presence.token`（或 `$TMPDIR`），重载后同名重写；`agent_pos.py` 与 `presence_claude_hook.py` 会自动读；环境变量 `AGENT_PRESENCE_TOKEN` 优先。缺/错令牌 → `401 {"ok":false,"error":"unauthorized (X-Presence-Token)"}`。

成功 `200 {"ok":true}`。语义：

- 若 `autoOpen=true`（默认）：打开该文件并滚到 `line`；`preserveFocus=true` 时不抢焦点。
- 高亮范围 `line..lineEnd`（或单行），颜色按 `agent`，行尾文字 `◂ <agent> · 读/写[·增|改|删] [· turn]`；状态栏 `◎ <agent> → 文件名:行`。
- 记一条记录（见 §4）。`action=write` 时抓 **before 快照**（见 §5）。
- **写之前先报**：`write` 的 `/pos` 要在真正改文件**之前**发；改完 `POST /done {"file":…}` 立即抓 after（不调也行，1.5 s 后自动抓）。
- 同一文件连续 write：后一条 `/pos` 会先把上一条的 after 收掉再记新 before。

### 2.2 CLI：`agent_pos.py`

```bash
python agent_pos.py <file> <line> [--to N] [--col N] [--action read|write] [--op add|edit|del]
                    [--agent 名字] [--turn ID] [--prompt "摘要"] [--note "…"] [--port 8793]
python agent_pos.py --clear      # 清高亮/选中（记录池不动）
python agent_pos.py --state      # 读 /state
```

- 不带 `--agent` → 记 `Your Agent (unknown)`（灰 `#8A8F98`）。
- `--port` 也可用环境变量 `AGENT_PRESENCE_PORT`。
- 文件若存在会自动转绝对路径；不存在则原样传（扩展按工作区相对路径再找）。
- 退出码：HTTP 200 → 0；否则 1（连接被拒是 1 并提示重载 VSCode 窗口）。

### 2.3 hooks 适配器：`presence_claude_hook.py`

给 Claude Code / dsh / Gemini CLI / Cursor / Cline / Codex CLI 用——读 stdin 的 hook JSON → `/pos`。
配置见 [`HOOKS.md`](HOOKS.md)。自带 `--dry-run`（只打印归一化 JSON）与 `--state-file`（调试用）。

---

## 3. 侧栏面板 · 操作说明

活动栏「Agent Presence」→ 视图「留痕」：

| 区块 | 怎么用 |
|---|---|
| **留痕颜色** | 每个 agent 一个颜色块 + 原生取色器；点色块/取色器改色，改完已画的高亮立刻换色；**↺** 回到色板色。色板 8 色：`#66C4FF #F2B441 #57DF9B #FF6B5E #B58CFF #FF8AC7 #7CE3E1 #E8E2D2`；新 agent 自动拿下一个；`Your Agent (unknown)` 固定灰 `#8A8F98` 不进色板 |
| **版本** | 显示当前 git 分支名（detached → `@短sha`；无 git/无分支 → `文件名 · YYYY-MM-DD`），每 5 s 刷新 + `/pos` 时刷新 |
| **记录池头** | `标注：最新轮（点记录=看+跳转；前面打勾=保留）`；有选中（打勾或点过）时变 `标注：选中 N 条（打勾=保留 · 点记录=看+跳转）[清除]` |
| **轮头** | 带 turn 的记录按轮分组：`轮 #2  第二轮：…（提示词）  [↩ 本轮]`；无 turn 的记录不分组，按时间倒序混排 |
| **一条记录** | `☐ 时间 · agent · 动作 · 文件:行 · 备注`；左侧竖条 = agent 色；最前面的复选框 = 「保留」 |
| **点记录**（记录本体） | **看 + 跳转**：显示这条的标注（agent 色 + 行尾 `· 轮id`），并打开它的文件、滚动到那一行居中。上一条没打勾的会被这条替换；再点别的就换过去（不会关掉） |
| **打勾 ☐ → ☑** | **保留**：这条的标注一直显示（可勾多条累积）；再点一下取消勾 = 移除。打勾**不跳转**（想跳就点记录本体） |
| **↩** | 出现在**带快照的写记录**右侧：点 → `vscode.diff`（左=当前，右=回滚后）→ 弹窗确认 → 写回 before（`before=null` 的 add → **删掉该文件**）→ 同时追加一条 `rollback` 记录（可再回滚） |
| **↩ 本轮** | 出现在轮头（该轮有可回滚的写）：把这一轮改过的**每个文件**还原到该轮开始前（每个文件取该轮最早的写记录 before）；弹窗列出文件名 |
| **导出 JSON / 导出 Markdown** | 系统「另存为」，默认文件名 `agent-presence-<版本>_<yyyyMMdd-HHmm>.json|md`，默认目录=工作区根（无工作区则家目录） |
| **清空** | 清掉记录池全部记录（含快照）；高亮/选中一并清 |

**命令面板**（`Ctrl+Shift+P`）：

- `Agent Presence: 清除位置高亮`
- `Agent Presence: 跳到 Agent 当前位置`
- `Agent Presence: 导出记录池 (JSON)`
- `Agent Presence: 回滚（选一条写留痕 → 回到它之前）`（QuickPick 倒序）

---

## 4. 记录、版本、轮次

记录字段（`GET /records` / 导出 JSON 的 `records[]`）：

| 字段 | 说明 |
|---|---|
| `ts` | ISO 时间戳（UTC，如 `2026-12-18T06:57:39.123Z`） |
| `version` | 上报时的 `currentVersion()`：git 分支名 → detached `@短sha` → `文件名 · YYYY-MM-DD` |
| `agent` / `anonymous` | 原名（或 `Your Agent`），`anonymous=true` 表示没带 agent 名 |
| `file` / `lines` | 绝对路径 / 行（`"76"` 或 `"60–100"`） |
| `action` / `op` | `read` 或 `write`；`op` ∈ `add · edit · del`（写专用，缺省即“写”） |
| `note` | 备注（自由文本） |
| `turn` / `prompt` | 可选：轮次 id / 提示词摘要（≤200） |
| `before` / `after` | 写记录：快照 sha256 引用；`"oversize"`=太大没存；缺省=没抓到 |
| `hasBefore` / `hasAfter` / `canRollback` | `/records` 里算好的布尔 |

**显示名**：面板/状态栏用 `agentAliases` 映射后的名字 + `(unknown)` 标记；记录与导出存原名。

**轮次（turn）规则**：

- 新 turn（与 `currentTurn` 不同）到达：**上一轮的代码标注全部清掉**（`latestByAgent` 重置），只显示当前轮；记录池**不动**。
- 没有 turn 的上报：不清空标注，按老规则每个 agent 保留“最近一个位置”。
- `currentTurn` 也在 `GET /state` 里。

**标注选择规则（v0.5 修订）**：

- 显示集合 = 打勾（保留）的记录 ∪ 最近点的那一条（active）。两者都空 → 显示“最新轮”标注（每 agent 最近一个位置）。
- **点记录** = 把 active 设成它：显示标注 + 打开文件滚到该行（`InCenter`）。active 只有一条——点别的记录就替换（原来那条若没打勾就不显示了）。再点同一条不会取消（只是重新跳一次）。
- **打勾** = 加入/移出保留集（`pinned`，多条累积）；不跳转。
- 有选中（打勾或 active）时只显示选中项的标注（跨文件也记着：切到哪个文件显示那个文件上的选中项）；新 `/pos` 不抢显示；按「清除」→ 清空两者 → 回到最新轮。
- 记录被清空/被回滚后找不到的 ts 自动忽略。

---

## 5. 快照与回滚（协议 + 机制）

**快照怎么来的**

1. `write` 的 `/pos` 到达时：读该文件全文 → `sha256` → 存 `blobs[sha]`；记录 `before = sha`（文件不存在 → `before: null`，表示“新建”，回滚 = 删文件）。
2. `after` 的抓取：`POST /done {file?}` 立即抓；或 `/pos` 后 1.5 s ticker 自动抓；或同文件下一条 write 时先收上一条。
3. 大小限制：单文件 >512K 字符→ `before="oversize"`，`canRollback=false`；blob 池 ~3M 字符上限，按时间淘汰最旧（被淘汰的引用回滚时按失败处理）。

**回滚语义**

- 单条（↩ / `POST /rollback {ts}` / `presence_rollback.py --record <ts>`）：把该文件内容写回 `before` 的内容；`before=null` → 删除该文件。
- 回滚前会把**当前内容**也存一份快照并追加一条 `agent:"rollback"` 的写记录（`note` 形如 `↩ 回滚到 <ts> 之前（撤销 [Hermes] 写·改）`）→ 这条 rollback 自己也可以再被回滚（redo）。
- 整轮（`↩ 本轮` / `POST /rollback-turn {turn}`）：对该 turn 里**每个被写过的文件**，取该轮最早的一条写记录（先按 ts 升序）→ 逐个按单条回滚（before=null 则删）。返回 `{ok, count, results:[{file, ok, error}]}`。
- 冲突不管：回滚是“无条件写回 before”，不检查这之后是否被别人改过（自己担责；写前有 `.presence-bak` 离线备份 / UI 里有 rollback 记录可反悔）。

**离线回滚**（用导出 JSON，不需要 VSCode）：

```bash
python presence_rollback.py export.json --list                 # 列出可回滚的写记录（倒序，带 before/after）
python presence_rollback.py export.json --record <ts>          # 预览：这一条回滚会改什么（不写盘）
python presence_rollback.py export.json --record <ts> --apply  # 真写盘
python presence_rollback.py export.json --at <ts> --apply      # 回到 <ts> 之前：每个文件取 ts 之后最早的写记录 before
# 选项：--no-bak 不写 .presence-bak.<ts> 备份；默认先备份再写
```

`--at` 语义：对所有被写过的文件，找 `ts` 之后最早的一条写记录，恢复它的 `before`；`before=null` → 删文件。

**导出 JSON（v2）字段**

```jsonc
{
  "schema": "agent-presence-export.v2",
  "tool": "hermes-agent-presence",
  "version": "0.5.0",
  "exportedAt": "2026-12-18T07:00:00.000Z",
  "versionLabel": "feat/xxx",         // 当前分支
  "agentColors": { "Hermes": "#66C4FF" },
  "count": 34,
  "blobs": { "<sha256>": "<全文>" },   // 只含被 records 引用的
  "records": [ /* 上面 §4 的字段 */ ]
}
```

Markdown 导出：表格 `时间 | 版本 | Agent | 文件 | 行 | 动作 | 备注`。

---

## 6. 设置项

| 设置 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `agentPresence.port` | number | `8793` | 本地 HTTP 端口（仅 127.0.0.1；改后需重载窗口，且 CLI 要带 `--port` / `AGENT_PRESENCE_PORT`） |
| `agentPresence.autoOpen` | boolean | `true` | 收到位置是否自动打开文件并滚动 |
| `agentPresence.preserveFocus` | boolean | `false` | `true` = 只高亮不抢焦点 |
| `agentPresence.defaultAgentName` | string | `Your Agent` | 无名上报的显示名（仍带 `(unknown)` 与灰） |
| `agentPresence.agentAliases` | object | `{}` | 显示名映射，如 `{"Hermes":"小赫","dsh":"小d"}`（只改显示） |

---

## 7. 故障排查 FAQ

| 现象 | 原因 / 处理 |
|---|---|
| `curl 127.0.0.1:8793/ping` 连不上 | 扩展没加载/没重载；看 输出面板 → `Agent Presence`；端口被占时日志会写 `EADDRINUSE`（换 `agentPresence.port` 或杀掉占用进程） |
| 上报 200 但没打开文件 | 文件路径不对（相对路径需打开工作区文件夹）；`autoOpen=false`；文件被删 / 仅存在于未打开工作区 |
| 422 `unknown` / 422 文件不存在 | `/pos` 文件不存在 → 422 **但仍会记一条记录**（写操作 before=null → 回滚=删）；想避免就先建文件再报 |
| 401 `unauthorized (X-Presence-Token)` | 没带/带错令牌：看 `%TEMP%/hermes-agent-presence.token` 是否存在（扩展重载后会重写）；自写脚本加 header `X-Presence-Token` 或设 `AGENT_PRESENCE_TOKEN`；`/ping` 不需要令牌 |
| 403 | 请求带了 `Origin` 头（浏览器页面发起）——这是防跨源的保护；从 CLI/脚本发不要带 Origin |
| 413 `body too large` | body >64KB；`/pos` 不该这么大，检查是否误把大文件内容塞进 note |
| 400 `bad json` | body 不是合法 JSON（或空） |
| 回滚按钮 `↩` 不出现 | 该记录没有 `before`（旧记录 / 没在写前报 `/pos` / 文件 >512K 记 `oversize` / blob 已被 LRU 淘汰） |
| 回滚失败 | 目标目录无权限 / 文件被占用 / 文件已被删且 before=null（删除成功）/ blob 没了 |
| 相对路径解析 | 以工作区文件夹根为准；多个根时取第一个 |
| `Your Agent (unknown)` 出现了 | 上报没带 `agent` —— 让 agent 带名字，或设 `agentPresence.defaultAgentName` / `agentAliases` |
| 新建文件后回滚没反应 | before=null 的记录回滚 = 删除文件，看文件是否被删 |
| 选中标注切文件就没了 | 跨文件会记着；该文件需被打开（选中时会自动打开它）；若文件已被删则无标注 |
| 工作区没有 git | `version` 退化为 `文件名 · YYYY-MM-DD`，正常 |
| dsh 的 hook 不触发 | 插件版本要对齐运行时（`@deepseek-ai/dsh-hooks-claude-code@0.3.0-rc.2` + `@deepseek-ai/dsh-hook-protocol@0.3.0-rc.2`）；headless CLI 要 `DEEPSEEK_API_KEY`；命令在 pwsh 下要 `& "python.exe" "hook.py"`；详见 `HOOKS.md` |
| dsh 记录没有 turn/prompt | dsh 沙箱会丢 TEMP 写入 → 它用工作区 `.presence-hook-state.json`；看工作区是否可写（workspace-write 沙箱内可写） |
| Codex CLI 只有轮次没有位置 | 正常：Codex 只有 `notify`（`agent-turn-complete`），没有逐工具 hook —— 见 `HOOKS.md` |
| hook 有报错但不敢乱试 | `HERMES_PRESENCE_HOOK_DEBUG=1` 打开调试日志（`~/.dsh/presence-hook-debug.log` 与 cwd `.presence-hook-debug.log`）；`--dry-run` 看归一化结果 |

---

## 8. 边界与安全

- **本机自用**：只绑 `127.0.0.1:8793`；**本地令牌** `X-Presence-Token`（自动生成，文件 `%TEMP%/hermes-agent-presence.token`；`/ping` 免）；带 `Origin` 一律 403；body ≤64KB；无限流。
- **信任模型**：令牌挡的是「本机其它程序/其它用户/沙箱随手调接口」；同一 OS 用户下能读到令牌文件的进程仍可调用。`agent` 名仍是自报（无 per-agent 身份）。
- **单端口单实例**：多个 VSCode 窗口只有一个能监听；记录存该窗口的 `globalState`（`state.vscdb`）。
- **快照只做文本**：含 `\0` 的二进制文件、超大文件（>512K 字符）记 `oversize` 不可回滚；blob 池 LRU ~3M 字符；回滚时若当前文件 oversize 会记 `oversize`（不可再回滚，不会误删文件）。
- **prompt 隐私**：`prompt` 会存进记录并随导出 JSON 出去；共享导出前留意。
- **records 上限 3000 条**（超出丢最旧）；面板只渲染最近 250 条。
- **回滚不检查并发修改**：无条件写回 before；离线工具会先留 `.presence-bak.<ts>` 备份。
