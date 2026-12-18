#!/usr/bin/env python3
"""agent_pos.py — 向 VSCode 的 "Agent Presence" 扩展上报 agent 当前位置。

用法:
  python agent_pos.py <file> <line> [--to N] [--col N] [--action read|write] [--agent 名字] [--note "在做什么"] [--port 8793]
  不带 --agent → 服务端记为 "Your Agent (unknown)"（可在设置 agentPresence.defaultAgentName / agentAliases 改名）
  python agent_pos.py --clear        清除高亮 / 状态栏回到待命
  python agent_pos.py --state        读扩展状态（latest）
  （--port 也可用环境变量 AGENT_PRESENCE_PORT 指定，默认 8793）

line 是 1-based 行号。file 存在则转成绝对路径；不存在则原样传（扩展会按工作区相对路径再找）。
"""
import argparse
import json
import os
import sys
import tempfile
import urllib.error
import urllib.request


def token():
    """本地 HTTP 令牌：环境变量 AGENT_PRESENCE_TOKEN 优先，否则读扩展写的 %TEMP%/hermes-agent-presence.token"""
    t = os.environ.get("AGENT_PRESENCE_TOKEN", "").strip()
    if t:
        return t
    for d in (tempfile.gettempdir(), os.environ.get("TEMP", ""), os.environ.get("TMPDIR", "")):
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


def call(port, path, payload=None):
    url = "http://127.0.0.1:%d%s" % (port, path)
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    hdr = {"Content-Type": "application/json"}
    tk = token()
    if tk:
        hdr["X-Presence-Token"] = tk
    req = urllib.request.Request(
        url, data=data,
        method="POST" if payload is not None else "GET",
        headers=hdr,
    )
    try:
        with urllib.request.urlopen(req, timeout=3) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except Exception as e:  # connection refused 等
        return None, str(e)


def main():
    ap = argparse.ArgumentParser(description="Report agent position to VSCode Agent Presence")
    ap.add_argument("file", nargs="?")
    ap.add_argument("line", nargs="?", type=int)
    ap.add_argument("--to", type=int, default=None, help="结束行（行范围高亮/记录，1-based，含）")
    ap.add_argument("--agent", default=None, help="agent 名字（颜色/记录按它区分；不带 = 记为 Your Agent (unknown)）")
    ap.add_argument("--col", type=int, default=1)
    ap.add_argument("--action", choices=["read", "write"], default="read")
    ap.add_argument("--op", default=None, help="写操作子类型 add|edit|del（仅 --action write 有效）")
    ap.add_argument("--turn", default=None, help="本轮对话 id（如 #12 / t-1430）；新轮会清掉上一轮标注")
    ap.add_argument("--note", default="")
    ap.add_argument("--prompt", default=None, help="本轮用户提示词摘要（≤200 字，可选）")
    ap.add_argument("--port", type=int, default=int(os.environ.get("AGENT_PRESENCE_PORT", "8793")))
    ap.add_argument("--clear", action="store_true")
    ap.add_argument("--state", action="store_true")
    a = ap.parse_args()

    if a.clear:
        s, b = call(a.port, "/clear", {})
        print(s, b)
        sys.exit(0 if s == 200 else 1)
    if a.state:
        s, b = call(a.port, "/state")
        print(s, b)
        sys.exit(0 if s == 200 else 1)
    if not a.file or a.line is None:
        ap.print_help()
        sys.exit(2)

    f = os.path.abspath(a.file) if os.path.exists(a.file) else a.file
    payload = {"file": f, "line": a.line, "col": a.col, "action": a.action, "note": a.note}
    if a.agent:
        payload["agent"] = a.agent
    if a.to is not None:
        payload["lineEnd"] = a.to
    if a.op:
        payload["op"] = a.op
    if a.turn:
        payload["turn"] = a.turn
    if a.prompt:
        payload["prompt"] = a.prompt
    s, b = call(a.port, "/pos", payload)
    print(s, b)
    if s == 401:
        print("提示: 401 未授权 → 令牌不对：扩展重载后会写新的 %TEMP%/hermes-agent-presence.token；或设环境变量 AGENT_PRESENCE_TOKEN", file=sys.stderr)
    if s is None:
        print("提示: 连接被拒 → VSCode 里 Ctrl+Shift+P → '开发人员: 重新加载窗口'，确认扩展已加载（输出面板 Agent Presence）", file=sys.stderr)
    sys.exit(0 if s == 200 else 1)


if __name__ == "__main__":
    main()
