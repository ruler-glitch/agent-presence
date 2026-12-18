# Agent Presence

> **See where AI agents work inside your editor** — which file, which line, which turn, and who asked for it.

**English** | [中文](https://github.com/ruler-glitch/agent-presence/blob/main/README.zh.md)

A zero-dependency VSCode extension + a local HTTP endpoint + CLI / hook adapters.
Any agent (Hermes, Claude Code, dsh, Gemini CLI, Cursor, Cline, Codex CLI…) that reports `{file, line}` to `127.0.0.1:8793/pos` gets:

- the file opened and scrolled to that line;
- the line highlighted in **that agent's colour** (inline label `◂ Hermes · 写·改 · #12`);
- status bar `◎ Hermes → app.py:76`;
- a trace record in the activity-bar **留痕 / Presence** panel (version / time / agent / file:line / action / prompt), grouped by **turn**;
- write operations **snapshot the file automatically** so the panel can diff-preview and **roll back** single records, whole turns, or offline from an exported JSON.


> Zero dependencies: `extension.js` is plain JS (no npm deps, no build step); the Python helpers use the standard library only.
>
> **UI language**: follows VSCode's display language — `zh-*` → Chinese, anything else → English (panel, status bar, notifications, command palette, settings descriptions).

---

## Quick start

1. **Install**: from the Marketplace — search *Agent Presence* in the Extensions view (publisher `youche`), or run

   ```bash
   code --install-extension youche.agent-presence
   ```

   Offline: download the `.vsix` and use *Extensions: Install from VSIX…*.
   From-source / dev install: see **From source (git clone)** below.

   An icon appears in the activity bar (right-click → *Move to Secondary Side Bar* to put it on the far right).

2. **Report a position** (the extension listens on `127.0.0.1:8793`):

   ```bash
   curl -s http://127.0.0.1:8793/ping       # → pong
   TOKEN=$(cat "$TMP/hermes-agent-presence.token")   # %TEMP%\hermes-agent-presence.token on Windows
   curl -s -X POST http://127.0.0.1:8793/pos \
     -H "Content-Type: application/json" -H "X-Presence-Token: $TOKEN" \
     -d '{"file":"C:/path/to/app.py","line":76,"action":"read","agent":"Hermes"}'
   ```

   Or use the bundled CLI (which reads the token file automatically):

   ```bash
   python agent_pos.py "C:/path/to/app.py" 76 --to 90 --action write --op edit \
          --agent Hermes --turn "#12" --prompt "what the user asked this turn" --note "edit login flow"
   ```

   > **Report `write` before editing the file** — the extension snapshots the file *before* the edit arrives; call `POST /done` after editing (or wait 1.5 s) to capture the *after* snapshot.

3. **Hook up your agent**: `presence_claude_hook.py` is a multi-platform hook adapter (auto-detects Claude Code / dsh / Gemini CLI / Cursor / Cline; Codex CLI gets turn info only). Config snippets per platform: [`docs/HOOKS.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/HOOKS.md) (Chinese).

## From source (git clone)

```bash
git clone https://github.com/ruler-glitch/agent-presence.git
cd agent-presence
```

There is **no build step and no `npm install`** — `extension.js` is plain JS. Pick one way to load it:

**A. Debug it as a dev extension (F5)** — open the folder in VSCode and press `F5` (`Run Extension` in `.vscode/launch.json`). A second VSCode window (Extension Development Host) starts with the extension active; every F5 run reloads your edits.

**B. Side-load it** — rename the folder to `youche.agent-presence-0.6.0` (must match `<publisher>.<name>-<version>`), move it into your extensions folder (`~/.vscode/extensions/` on macOS/Linux, `%USERPROFILE%\.vscode\extensions\` on Windows) and run **Developer: Reload Window**.

**C. Package a `.vsix` yourself**

```bash
npx --yes @vscode/vsce package          # → agent-presence-0.6.0.vsix
code --install-extension agent-presence-0.6.0.vsix
```

After that it behaves exactly like the Marketplace build: the activity-bar icon is there and the local endpoint `127.0.0.1:8793` is listening. `python agent_pos.py --help` lists the CLI flags (Python 3, standard library only); to wire an agent automatically follow [`docs/HOOKS.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/HOOKS.md).

---

## Features

| | |
|---|---|
| **Live position** | `POST /pos` → open file / center scroll / line highlight (read, write·add, write·edit, write·delete) / status bar; `agentPresence.autoOpen`, `preserveFocus` |
| **Multi-agent** | one colour per agent (8-colour palette + colour pickers in the panel); new names get the next colour |
| **Anonymous / aliases** | no `agent` → `Your Agent (unknown)` (grey); `agentPresence.agentAliases` only changes the display name; `defaultAgentName` names anonymous reports |
| **Trace ledger** | every `/pos` appends `{ts, version, agent, anonymous, file, lines, action, op, note, turn?, prompt?, before?, after?}` (3000 records max, persisted in `globalState`; the panel shows the latest 250). `version` = git branch name (detached → `@sha`; no git → `file · YYYY-MM-DD`) |
| **Turns** | a new `turn` clears the previous turn's editor marks (records stay); the panel groups by turn with the prompt summary and a `↩ 本轮` (roll back whole turn) button; `prompt` truncated to 200 chars |
| **Selection** | default = latest turn's marks; **click a record** = show its mark + jump to its line; **tick the box ☐** in front = keep (pin) that mark, accumulate multiple; `清除` returns to the default |
| **Snapshots & rollback** | `before` snapshot on write-`/pos` (sha256 blobs), `after` on `/done` or 1.5 s later; per-record `↩` → `vscode.diff` preview → confirm → restore `before` (or delete the file when `before` was `null`); the rollback itself is recorded and can be rolled back; offline: `presence_rollback.py export.json --list / --record <ts> / --at <ts> [--apply]` (dry-run by default, backs up to `.presence-bak.<ts>`) |
| **Export** | JSON `schema: "agent-presence-export.v2"` (with `blobs: {sha256: content}` for offline rollback) / Markdown table |
| **Hooks adapter** | `presence_claude_hook.py` normalises read/edit/write/apply_patch for Claude Code, dsh, Gemini CLI, Cursor, Cline; Codex CLI `notify` (turn only). Always exits 0 and prints nothing |
| **Local & safe** | binds `127.0.0.1` only; `Origin` header → 403; **local token** `X-Presence-Token` (auto-generated, written to `%TEMP%/hermes-agent-presence.token`, read automatically by the CLI and the hook adapter; `/ping` needs none); body > 64 KB → 413 |

---

## Panel (activity bar → Agent Presence)

- **Colours**: one swatch + native colour input per agent (8-colour palette: `#66C4FF #F2B441 #57DF9B #FF6B5E #B58CFF #FF8AC7 #7CE3E1 #E8E2D2`; `Your Agent (unknown)` is fixed grey `#8A8F98`)
- **Version**: current git branch (detached → `@sha`; no git → `file · date`)
- **Trace list**: grouped by turn (`轮 #2  prompt summary  [↩ 本轮]`); each row `☐ time · agent · action · file:line · note` with `↩` on the right when a snapshot exists
- **Click a row** → show its mark + jump (the previous unpinned row is replaced); **tick ☐** → pin (kept, multi-select); header shows `标注：选中 N 条 … [清除]`
- **Buttons**: `导出 JSON` · `导出 Markdown` · `清空`

Command palette: `Agent Presence: 清除位置高亮` · `跳到 Agent 当前位置` · `导出记录池 (JSON)` · `回滚（选一条写留痕 → 回到它之前）`.

---

## HTTP API (`127.0.0.1:8793`)

All endpoints except `GET /ping` require `X-Presence-Token: <token>` (401 otherwise). Requests with an `Origin` header get 403. Body limit 64 KB (413).

| Method & path | Description |
|---|---|
| `POST /pos` | `{file, line, lineEnd?, col?, action: "read"\|"write", op?: "add"\|"edit"\|"del", note?, agent?, turn?, prompt?}` → `200 {ok:true}` |
| `POST /done` | `{file?}` → capture the `after` snapshot of pending write records now |
| `POST /rollback` | `{ts}` → restore the file to before that write record |
| `POST /rollback-turn` | `{turn}` → restore every file touched in that turn to before the turn |
| `POST /clear` | clear highlights & selection (records untouched) |
| `POST /records/clear` | clear the trace ledger + snapshot blobs (same as the panel's 清空) |
| `POST /state/reset` | reset everything: records, blobs, selection, colours, turns |
| `GET /records?limit=N` | `{ok, total, pending, records:[…]}` |
| `GET /state` | `{ok, listening, port, version, latest, total, currentTurn, currentVersion, agentColors}` |
| `GET /ping` | `pong` |

Errors: bad JSON → 400; missing file → 422; file not found → 422; missing/wrong token → 401; `Origin` → 403; body > 64 KB → 413; unknown path → 404.

---

## Settings

| Setting | Default | Description |
|---|---|---|
| `agentPresence.port` | `8793` | local HTTP port (127.0.0.1 only) |
| `agentPresence.autoOpen` | `true` | open the file and scroll to the line |
| `agentPresence.preserveFocus` | `false` | `true` = highlight without stealing focus |
| `agentPresence.defaultAgentName` | `Your Agent` | display name for anonymous reports (still marked `(unknown)`) |
| `agentPresence.agentAliases` | `{}` | display-name map (display only), e.g. `{"Hermes": "H"}` |

---

## Connect your agent (hooks)

`presence_claude_hook.py` reads the hook JSON on stdin (`UserPromptSubmit` / `PreToolUse` / `BeforeTool` / `beforeSubmitPrompt` / …), maps file tools to `POST /pos`, and **always exits 0 with no stdout**.

| Platform | Events / tools recognised | How to wire | Notes |
|---|---|---|---|
| **Claude Code** | `UserPromptSubmit` / `PreToolUse`; `Read·Edit·MultiEdit·Write` | `hooks` in `~/.claude/settings.json` | tested; the VSCode extension and the CLI share the same settings |
| **dsh** (DeepSeek Harness) | same as Claude; `read·edit·write·apply_patch` (lowercase) | `~/.dsh/presence-hooks.json` + profile `cordis.patch.yml` | tested; sandbox drops TEMP writes → state file lives in the workspace |
| **Gemini CLI** | `BeforeAgent` / `BeforeTool`; `read_file·write_file·replace` | `hooks` block in `settings.json` | built from the official hooks docs |
| **Cursor** | `beforeSubmitPrompt` / `beforeReadFile` / `afterFileEdit` | `~/.cursor/hooks.json` | `afterFileEdit` fires *after* the write → its `before` snapshot is inaccurate |
| **Cline** | `hookName`: `UserPromptSubmit` / `PreToolUse` / `tool_call` | `.clinerules/hooks/` | both v3.36 and SDK payloads |
| **Codex CLI** | `notify` → `agent-turn-complete` | `~/.codex/config.toml` `notify = [...]` | turn/prompt only — no file position |
| anything else | — | — | `--dry-run` prints `{"kind":"unrecognized"}` |

Per-platform config snippets, field mapping, turn prefixes (`cc-` `gm-` `cl-` `cu-` `cx-`) and Windows notes: [`docs/HOOKS.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/HOOKS.md).

---

## Repository layout

| Path | Purpose |
|---|---|
| `extension.js` | the extension (≈1000 lines, zero deps): HTTP server, decorations/status bar, webview panel, trace ledger, snapshots/rollback, export |
| `package.json` | manifest: activity-bar container / webview view / commands / settings |
| `resources/icon.svg` | activity-bar icon |
| `agent_pos.py` | CLI reporter (`--to`, `--op`, `--agent`, `--turn`, `--prompt`, `--note`, `--clear`, `--state`) |
| `presence_claude_hook.py` | multi-platform hooks → `/pos` adapter |
| `presence_rollback.py` | offline rollback from an exported JSON |
| `docs/USAGE.md` | full manual (Chinese): fields, panel, rollback protocol, export schema, FAQ, limits |
| `docs/HOOKS.md` | hook setup guide per platform (Chinese) |
| `LICENSE` | MIT |

## Known limits

- **Agent identity is self-declared**: the `agent` field is whatever the caller sends; the token only stops *other local processes* from calling the API casually (no per-agent identity, no auth beyond the token file).
- Local only: `127.0.0.1`, `Origin` → 403, missing token → 401 (`/ping` excepted), body ≤ 64 KB, no rate limiting. Processes running as the same OS user can read the token file — this is a local-tool trust model, not a sandbox.
- **Single port, single instance**: with several VSCode windows only one listens on 8793; relative paths need an open workspace folder.
- **Snapshots are text-only**: binary files (NUL) and files > 512K chars are marked `oversize` and not rollbackable; blob pool ≈ 3M chars LRU; `before` relies on "report `write` before editing".
- Cursor's `afterFileEdit` fires after the write → its before-snapshot is inaccurate; Codex CLI has no per-tool hooks (turn/prompt only).
- `presence_rollback.py` trusts the exported JSON it is given (only run it on your own exports).
- `prompt` is stored in records and included in JSON exports (may be sensitive); ledger capped at 3000 records.

## Documentation

- Full manual (Chinese): [`docs/USAGE.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/USAGE.md)
- Hook setup guide (Chinese): [`docs/HOOKS.md`](https://github.com/ruler-glitch/agent-presence/blob/main/docs/HOOKS.md)
- Chinese README: [`README.zh.md`](https://github.com/ruler-glitch/agent-presence/blob/main/README.zh.md)

## License

[MIT](https://github.com/ruler-glitch/agent-presence/blob/main/LICENSE) © 2026 YOUCHE
