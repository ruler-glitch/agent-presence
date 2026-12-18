#!/usr/bin/env python3
"""presence_rollback.py — 用导出的 agent-presence JSON 回滚文件（离线，不需要 VSCode 在跑）。

导出 JSON 需为 schema agent-presence-export.v2（含 blobs: {sha256: 内容}，records[].before 引用）。

用法:
  python presence_rollback.py export.json --list                 # 列出可回滚的写留痕（倒序）
  python presence_rollback.py export.json --record <ts>           # 回滚这一条（预览，不写盘）
  python presence_rollback.py export.json --record <ts> --apply   # 真写盘
  python presence_rollback.py export.json --at <ts> --apply       # 把工作区回到 ts 时刻之前（所有被写过的文件）
  （--at 语义：对每个文件找 ts 之后最早的一条写记录，恢复它的 before；若 before=null → 删除该文件）

安全：默认 dry-run；--apply 前会把当前内容备份为 <file>.presence-bak.<时间戳> 到同目录（可用 --no-bak 关闭）。
"""
import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone


def load(path):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    if d.get("schema") != "agent-presence-export.v2":
        print("注意：不是 v2 导出（缺少 blobs/快照），只能看不能回滚。", file=sys.stderr)
    return d


def write_records(d):
    return [r for r in d.get("records", []) if r.get("action") == "write" and "before" in r]


def safe_ts(ts):
    """ts 只留安全字符（用于备份文件名）"""
    return re.sub(r"[^0-9A-Za-z._-]", "", str(ts or "")) or "0"


def ts_key(ts):
    """把 ISO ts 解析成 epoch 秒；解析不了返回 None"""
    t = str(ts or "").strip()
    if not t:
        return None
    try:
        if t.endswith("Z") or t.endswith("z"):
            t = t[:-1] + "+00:00"
        dt = datetime.fromisoformat(t)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return None


def blob_of(d, h):
    if h is None:
        return None
    if h == "oversize" or h is None:
        return None
    b = (d.get("blobs") or {}).get(h)
    return b


def restore(d, rec, apply_, no_bak):
    file = rec["file"]
    before = rec.get("before")
    target = blob_of(d, before)
    cur = None
    if os.path.exists(file):
        with open(file, "rb") as f:
            cur = f.read()
    if target is None and before is not None:
        print("  ! 快照缺失/oversize，跳过: %s (%s)" % (file, rec.get("ts")))
        return False
    act = "删除" if before is None else ("写入 %d 字符" % len(target))
    print("  %s  ← [%s] %s @ %s  (%s)" % (file, rec.get("agent"), rec.get("op") or "write", rec.get("ts"), act))
    if not apply_:
        return True
    if cur is not None and not no_bak:
        bak = file + ".presence-bak." + safe_ts(rec.get("ts"))
        with open(bak, "wb") as f:
            f.write(cur)
        print("    备份当前内容 → " + bak)
    if before is None:
        if os.path.exists(file):
            os.remove(file)
    else:
        os.makedirs(os.path.dirname(file) or ".", exist_ok=True)
        with open(file, "w", encoding="utf-8", newline="") as f:
            f.write(target)
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("export")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--record", help="回滚到这条写留痕之前（ts）")
    ap.add_argument("--at", help="时间点：回到这个 ts 之前的状态（所有文件）")
    ap.add_argument("--apply", action="store_true", help="真的写盘（默认只预览）")
    ap.add_argument("--no-bak", action="store_true", help="不写 .presence-bak 备份")
    a = ap.parse_args()

    d = load(a.export)
    ws = write_records(d)
    if a.list or (not a.record and not a.at):
        print("可回滚写留痕 %d 条（倒序）:" % len(ws))
        for r in reversed(ws[-200:]):
            print("  %s  %-10s %-6s %s:%s  %s" % (r.get("ts"), r.get("agent"), r.get("op") or "write",
                                                 os.path.basename(r.get("file", "")), r.get("lines", ""), r.get("note", "")))
        return

    if a.record:
        hit = [r for r in ws if r.get("ts") == a.record]
        if not hit:
            print("找不到该 ts 的写留痕", file=sys.stderr)
            sys.exit(2)
        print(("【回滚】" if a.apply else "【预览】") + " record " + a.record)
        restore(d, hit[0], a.apply, a.no_bak)
        return

    if a.at:
        print(("【回滚】" if a.apply else "【预览】") + " at " + a.at + "（每个文件取 ts 之后最早的写记录，恢复其 before）")
        atk = ts_key(a.at)
        if atk is None:
            print("  ! --at 时间格式不认识（要 ISO 8601，如 2026-12-18T06:57:39.123Z）", file=sys.stderr)
            sys.exit(2)
        by_file = {}
        for r in ws:
            k = ts_key(r.get("ts"))
            if k is not None and k >= atk:
                f = r.get("file")
                if f not in by_file or k < ts_key(by_file[f]["ts"]):
                    by_file[f] = r
        if not by_file:
            print("  没有 ts 之后的写记录 → 不用回滚")
            return
        for f, r in by_file.items():
            restore(d, r, a.apply, a.no_bak)
        return


if __name__ == "__main__":
    main()
