#!/usr/bin/env python3
"""presence_claude_hook.py — 多平台 hook → Agent Presence /pos 适配器。

自动识别 stdin 上的 JSON 格式并归一化成 /pos 上报：
  - Claude Code hooks  (hook_event_name = UserPromptSubmit|PreToolUse|...; 工具 Read/Edit/MultiEdit/Write)
  - dsh hooks-claude-code (同 Claude 格式；工具小写 read/edit/write/apply_patch)
  - Gemini CLI hooks   (BeforeTool / BeforeAgent; 工具 read_file/write_file/replace)
  - Cursor hooks       (beforeReadFile / afterFileEdit / beforeSubmitPrompt)
  - Cline hooks        (hookName = PreToolUse/UserPromptSubmit/tool_call/...)
  - Codex CLI notify   (type = agent-turn-complete —— 只有轮次，没有文件位置)

永远 exit 0、默认不写 stdout（只有 --dry-run 才打印归一化结果）。
调试：设 HERMES_PRESENCE_HOOK_DEBUG=1 会往 %TEMP%/hermes-presence-hook-debug.log 和 cwd/.presence-hook-debug.log 写日志。

用法（在 hooks 配置里）：
  python presence_claude_hook.py                        → agent 名 "Claude Code"
  python presence_claude_hook.py --agent dsh            → agent 名 "dsh"
  python presence_claude_hook.py --dry-run --state-file x.json   → 只打印不发送
"""
import argparse
import json
import os
import re
import sys
import tempfile
import time
import urllib.request

TMP = tempfile.gettempdir()
STATE_DIR = os.path.join(TMP, "hermes-presence-claude")
DEBUG_LOG = os.path.join(TMP, "hermes-presence-hook-debug.log")

ARGS = None  # argparse namespace

# 工具名 → 归一化类型（大小写不敏感）
READ_TOOLS = {"read", "read_file", "read_files", "view_file", "view"}
EDIT_TOOLS = {"edit", "multiedit", "multi_edit", "edit_file", "replace", "replace_in_file",
              "str_replace", "str_replace_editor", "apply_diff", "edit_file_v2"}
WRITE_TOOLS = {"write", "write_file", "write_to_file", "create_file"}
PATCH_TOOLS = {"apply_patch"}

PROMPT_KEYS = ("prompt", "user_prompt", "userPrompt", "message", "text")
PATH_KEYS = ("file_path", "filePath", "path", "target_file", "absolute_path", "file")
OLD_KEYS = ("old_string", "oldString", "old_str", "search", "old_text")
CONTENT_KEYS = ("content", "contents", "file_text", "new_string", "newString")

CLAUDE_EVENTS = {"UserPromptSubmit", "SessionStart", "PreToolUse", "PostToolUse", "Stop",
                 "SubagentStart", "SubagentStop"}
GEMINI_EVENTS = {"BeforeTool", "AfterTool", "BeforeAgent", "AfterAgent", "SessionStart",
                 "SessionEnd", "Notification", "PreCompress", "BeforeModel", "AfterModel",
                 "BeforeToolSelection"}
CURSOR_EVENTS = {"beforeReadFile", "afterFileEdit", "beforeSubmitPrompt", "preToolUse",
                 "postToolUse", "beforeShellExecution", "afterShellExecution", "sessionStart",
                 "sessionEnd", "stop", "preCompact", "subagentStart", "subagentStop",
                 "afterMCPExecution", "beforeMCPExecution", "afterAgentResponse",
                 "afterAgentThought", "workspaceOpen", "beforeTabFileRead", "afterTabFileEdit"}

TURN_PREFIX = {"claude": "cc", "gemini": "gm", "cline": "cl", "cursor": "cu", "codex": "cx",
               "unknown": "xx"}


def dbg(msg):
    if not os.environ.get("HERMES_PRESENCE_HOOK_DEBUG"):
        return
    line = "%s %s\n" % (time.strftime("%H:%M:%S"), msg)
    for path in (DEBUG_LOG, os.path.join(os.getcwd(), ".presence-hook-debug.log")):
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(line)
        except Exception:
            pass


def emit(obj):
    """正常模式 POST /pos（obj kind=pos）或忽略；dry-run 模式下原样打印。"""
    if ARGS.dry_run:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        return
    if obj.get("kind") != "pos":
        return
    payload = {k: v for k, v in obj.items() if k != "kind"}
    post(ARGS.port, payload)


def _read_token():
    """本地 HTTP 令牌：环境变量 AGENT_PRESENCE_TOKEN 优先，否则 %TEMP%/hermes-agent-presence.token"""
    for name in ("AGENT_PRESENCE_TOKEN", "HERMES_PRESENCE_TOKEN"):
        t = os.environ.get(name, "").strip()
        if t:
            return t
    cands = [TMP, os.environ.get("TEMP", ""), os.environ.get("TMPDIR", "")]
    if os.name == "nt":
        cands.append(os.path.join(os.path.expanduser("~"), "AppData", "Local", "Temp"))
    for d in cands:
        if not d:
            continue
        try:
            with open(os.path.join(d, "hermes-agent-presence.token"), encoding="utf-8") as f:
                v = f.read().strip()
            if v:
                return v
        except Exception:
            pass
    return ""


def post(port, payload):
    try:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        hdr = {"Content-Type": "application/json"}
        tk = _read_token()
        if tk:
            hdr["X-Presence-Token"] = tk
        req = urllib.request.Request(
            "http://127.0.0.1:%d/pos" % port, data=data,
            headers=hdr, method="POST")
        with urllib.request.urlopen(req, timeout=1.5) as r:
            r.read()
        dbg("post ok %s %s %s" % (payload.get("action"), payload.get("op", ""), payload.get("file", "")[-24:]))
    except Exception as e:
        dbg("post FAIL %r" % (e,))


# ---------- state（每 session 的 n / prompt / turn） ----------

def state_file(cwd, agent, override):
    """dsh 沙箱会丢 TEMP 写入 → dsh 状态落工作区；其它走 TEMP（按 agent 分文件）；--state-file 优先。"""
    if override:
        return override
    if agent == "dsh" and cwd:
        return os.path.join(cwd, ".presence-hook-state.json")
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", str(agent or "default"))[:40] or "default"
    return os.path.join(STATE_DIR, "state-%s.json" % safe)


def load_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
            return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def save_state(path, allst):
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        tmp = path + ".tmp%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(allst, f, ensure_ascii=False)
        os.replace(tmp, path)            # 原子替换，避免并发写坏 JSON
    except Exception as e:
        dbg("save_state FAIL %r" % (e,))


# ---------- 小工具 ----------

def as_int(v, default):
    try:
        return int(v)
    except Exception:
        return default


def first_str(d, keys):
    for k in keys:
        v = d.get(k) if isinstance(d, dict) else None
        if isinstance(v, str) and v.strip():
            return v
    return ""


def tool_kind(name):
    n = str(name or "").strip().lower()
    if n in READ_TOOLS:
        return "read"
    if n in EDIT_TOOLS:
        return "edit"
    if n in WRITE_TOOLS:
        return "write"
    if n in PATCH_TOOLS:
        return "apply_patch"
    return ""


def find_line(file_path, needle):
    """1-based 起始行 / 结束行；找不到 → (None, None)"""
    try:
        if not needle:
            return None, None
        with open(file_path, encoding="utf-8", errors="replace") as f:
            text = f.read()
    except Exception:
        return None, None
    idx = text.find(needle)
    if idx < 0:
        return None, None
    start = text.count("\n", 0, idx) + 1
    return start, start + needle.count("\n")


def parse_apply_patch(patch_text, cwd):
    """dsh apply_patch：*** Add File:/*** Update File:/*** Delete File: → [(abs, op)]"""
    out = []
    for line in str(patch_text or "").splitlines():
        s = line.strip()
        for tag, op in (("*** Add File:", "add"), ("*** Update File:", "edit"), ("*** Delete File:", "del")):
            if s.startswith(tag):
                p = s[len(tag):].strip()
                if p:
                    if not os.path.isabs(p) and cwd:
                        p = os.path.join(cwd, p)
                    out.append((os.path.normpath(p), op))
    return out


def classify(d):
    """→ (fmt, event)"""
    ev = str(d.get("hook_event_name") or d.get("hookEventName") or "")
    hn = str(d.get("hookName") or d.get("hook_name") or "")
    tp = str(d.get("type") or "")
    if tp == "agent-turn-complete":
        return "codex", "turn_complete"
    if ev in CLAUDE_EVENTS:
        return "claude", ev
    if ev in GEMINI_EVENTS:
        return "gemini", ev
    if ev in CURSOR_EVENTS:
        return "cursor", ev
    if hn:  # Cline：文件 hooks（PreToolUse…）或 SDK hooks（tool_call / prompt_submit…）
        return "cline", hn
    if d.get("tool_name") and isinstance(d.get("tool_input"), dict):
        return "claude", "PreToolUse"
    return "unknown", ""


def session_of(d):
    for k in ("session_id", "sessionId", "conversation_id", "conversationId", "taskId",
              "thread-id", "thread_id"):
        v = d.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip()[:24]
    return "default"


# ---------- 归一出 pos payload ----------

def base_payload(fmt, st, agent, note):
    p = {"agent": agent, "note": note}
    if st.get("turn"):
        p["turn"] = st["turn"]
    if st.get("prompt"):
        p["prompt"] = st["prompt"]
    return p


def payload_for(kind, ti, cwd, tool_name, fmt, st, agent):
    """按工具类型生成 /pos payload（apply_patch 走单独分支）。返回 dict 或 None。"""
    if kind == "apply_patch":
        return None
    fp = first_str(ti, PATH_KEYS)
    if not fp:
        return None
    if not os.path.isabs(fp) and cwd:
        fp = os.path.join(cwd, fp)
    fp = os.path.normpath(fp)
    note = "%s %s" % (tool_name or kind, os.path.basename(fp))
    action, op, line, end = "read", None, 1, None
    if kind == "read":
        action = "read"
        line = as_int(ti.get("offset") or ti.get("start_line") or ti.get("startLine"), 1) or 1
        lim = as_int(ti.get("limit") or ti.get("num_lines") or ti.get("lineCount") or ti.get("end_line"), 0)
        if lim > 0 and not ti.get("end_line"):
            end = line + lim - 1
        elif ti.get("end_line"):
            end = as_int(ti.get("end_line"), 0) or None
        elif ti.get("endLine"):
            end = as_int(ti.get("endLine"), 0) or None
    elif kind == "edit":
        action, op = "write", "edit"
        old = first_str(ti, OLD_KEYS)
        l1, l2 = find_line(fp, old)
        if not l1 and (ti.get("diff") or ti.get("patch")):
            l1 = 1  # SEARCH/REPLACE diff / patch 没法可靠反查行 → 1
        line, end = (l1 or 1), (l2 or l1 or 1)
    elif kind == "write":
        action = "write"
        op = "edit" if os.path.exists(fp) else "add"
        content = first_str(ti, CONTENT_KEYS)
        line = 1
        n = content.count("\n") + (0 if (not content or content.endswith("\n")) else 1)
        end = max(1, n)
    else:
        return None
    p = {"kind": "pos", "file": fp, "line": int(line), "action": action}
    if end and int(end) > int(line):
        p["lineEnd"] = int(end)
    if op:
        p["op"] = op
    p.update(base_payload(fmt, st, agent, note))
    return p


# ---------- 主流程 ----------

def main():
    global ARGS
    ap = argparse.ArgumentParser()
    ap.add_argument("--agent", default="Claude Code")
    ap.add_argument("--port", type=int, default=8793)
    ap.add_argument("--dry-run", action="store_true", help="只打印归一化 JSON，不 POST / 不落盘")
    ap.add_argument("--state-file", default=None, help="覆盖状态文件路径（调试用）")
    ARGS, _extra = ap.parse_known_args()   # 忽略多余位置参数（Codex notify 会把 JSON 当最后一个参数传进来）
    dbg("invoked argv=%r" % (sys.argv,))

    try:
        # 按字节读再 utf-8 解码：Windows 上 sys.stdin 默认本地代码页（gbk），
        # 上游直接吐 UTF-8 中文 JSON 时会解码失败。
        stdin = getattr(sys.stdin, "buffer", sys.stdin)
        raw = stdin.read()
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8-sig", errors="replace")
        if not raw.strip():
            # Codex CLI notify 等：payload 作为命令行最后一个参数传入（不是 stdin）
            for a in sys.argv[1:]:
                if a.lstrip().startswith("{"):
                    raw = a
                    break
        d = json.loads(raw or "{}")
    except Exception as e:
        dbg("stdin parse FAIL %r" % (e,))
        return
    if not isinstance(d, dict):
        return

    fmt, ev = classify(d)
    sid = session_of(d)
    cwd = str(d.get("cwd") or "")
    dbg("fmt=%s ev=%s sid=%s" % (fmt, ev, sid))

    sf = state_file(cwd, ARGS.agent, ARGS.state_file)
    allst = load_state(sf)
    st = dict(allst.get(sid) or {"n": 0, "prompt": "", "turn": ""})

    def do_prompt(prompt_text):
        st["n"] = int(st.get("n", 0)) + 1
        st["prompt"] = (prompt_text or "").strip()[:200]
        st["turn"] = "%s-%s-%d" % (TURN_PREFIX.get(fmt, "xx"), sid[:6], st["n"])
        allst[sid] = st
        save_state(sf, allst)
        emit({"kind": "state", "turn": st["turn"], "prompt": st["prompt"]})

    def do_reset():
        allst[sid] = {"n": 0, "prompt": "", "turn": ""}
        save_state(sf, allst)

    def do_tool(tool_name, ti):
        kind = tool_kind(tool_name)
        if not kind:
            dbg("skip tool %r" % (tool_name,))
            return
        if kind == "apply_patch":
            for fp, op in parse_apply_patch(ti.get("input") or ti.get("patch") or ti.get("patch_text"), cwd):
                p = {"kind": "pos", "file": fp, "line": 1, "action": "write", "op": op}
                p.update(base_payload(fmt, st, ARGS.agent, "apply_patch %s" % os.path.basename(fp)))
                emit(p)
            return
        p = payload_for(kind, ti, cwd, tool_name, fmt, st, ARGS.agent)
        if p:
            emit(p)

    try:
        if fmt in ("claude", "gemini"):
            if ev in ("SessionStart",):
                do_reset()
            elif ev in ("UserPromptSubmit", "BeforeAgent"):
                do_prompt(first_str(d, PROMPT_KEYS))
            elif ev in ("PreToolUse", "BeforeTool"):
                do_tool(d.get("tool_name") or d.get("toolName") or "", d.get("tool_input") or {})

        elif fmt == "cursor":
            if ev in ("sessionStart",):
                do_reset()
            elif ev == "beforeSubmitPrompt":
                do_prompt(first_str(d, PROMPT_KEYS))
            elif ev == "beforeReadFile":
                p = payload_for("read", {"file_path": d.get("file_path")}, cwd, "beforeReadFile",
                                fmt, st, ARGS.agent)
                if p:
                    emit(p)
            elif ev == "afterFileEdit":
                edits = d.get("edits") or []
                ti = {"file_path": d.get("file_path") or d.get("filePath")}
                if edits and isinstance(edits[0], dict):
                    ti["old_string"] = edits[0].get("old_string") or ""
                p = payload_for("edit", ti, cwd, "afterFileEdit", fmt, st, ARGS.agent)
                if p:
                    emit(p)
            elif ev in ("preToolUse", "postToolUse"):
                ti = d.get("tool_input") or d.get("input") or {}
                do_tool(d.get("tool_name") or d.get("tool") or d.get("name") or "", ti if isinstance(ti, dict) else {})

        elif fmt == "cline":
            hn = ev
            if hn in ("TaskStart", "agent_start", "session_start"):
                do_reset()
            elif hn in ("UserPromptSubmit", "prompt_submit"):
                blk = d.get("userPromptSubmit") or d.get("prompt_submit") or {}
                do_prompt(first_str(blk if isinstance(blk, dict) else {}, PROMPT_KEYS) or first_str(d, PROMPT_KEYS))
            elif hn == "PreToolUse":
                blk = d.get("preToolUse") or {}
                do_tool(blk.get("toolName") or blk.get("tool_name") or "", blk.get("parameters") or blk.get("input") or {})
            elif hn == "tool_call":
                blk = d.get("tool_call") or {}
                do_tool(blk.get("name") or "", blk.get("input") or {})

        elif fmt == "codex":
            # notify：只有 agent-turn-complete —— 记轮次/提示词，没有文件位置
            msgs = d.get("input-messages") or []
            prompt = msgs[-1] if isinstance(msgs, list) and msgs and isinstance(msgs[-1], str) else ""
            do_prompt(prompt)
            emit({"kind": "turn_only", "note": "codex notify has no file position"})

        else:
            emit({"kind": "unrecognized", "keys": sorted(d.keys())[:12]})
    except Exception as e:
        dbg("EXC %r" % (e,))
        try:
            import traceback
            dbg(traceback.format_exc()[-600:])
        except Exception:
            pass


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
    sys.exit(0)
