"use strict";
/* Agent Presence
 * - 侧栏 Webview（活动栏图标）：agent 颜色 / 记录池 / 导出(JSON·MD) / 回滚
 * - 本地 HTTP（127.0.0.1:8793）：POST /pos {file,line[,lineEnd],col,action,op,note,agent,turn,prompt}
 * - 行高亮用该 agent 的颜色 + 行尾 ◂ agent · 动作；状态栏显示最新位置
 * - 记录池：{ts, version, agent, file, lines, action, op, note, turn?, prompt?, before?, after?}
 * - version：git 分支名 → detached @短sha → 文件名 · 日期
 */
const vscode = require("vscode");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const os = require("os");

// UI language follows the VSCode display language (zh* -> Chinese, anything else -> English)
const IS_ZH = String((vscode.env && vscode.env.language) || "en").toLowerCase().startsWith("zh");
function t(en, zh) { return IS_ZH ? zh : en; }

const VERSION = "0.6.1";
const PALETTE = ["#66C4FF", "#F2B441", "#57DF9B", "#FF6B5E", "#B58CFF", "#FF8AC7", "#7CE3E1", "#E8E2D2"];
const MAX_RECORDS = 3000;
const AFTER_DELAY_MS = 1500;
const MAX_BLOB_CHARS = 512 * 1024;
const MAX_BLOBS_TOTAL_CHARS = 3 * 1024 * 1024;

let server = null;
let status = null;
let output = null;
let context = null;
let agentColors = {};
let records = [];
let decoCache = {};        // "hex|label" -> TextEditorDecorationType
let latestByAgent = {};    // agent -> {file, from, to, action, ts}
let latest = null;         // 最近一次位置（状态栏 / 跳转）
let latestTurn = "";       // 当前轮（新轮到达时清掉上一轮的标注，记录仍保留）
let pinnedTs = [];         // 面板里打勾「保留」的留痕（多选；一直显示）
let activeTs = "";          // 面板里最近点的那条（显示 + 跳转；点别的就换）
let viewProvider = null;
let authToken = "";       // 本地 HTTP 令牌（X-Presence-Token），写进 %TEMP%/hermes-agent-presence.token 供 CLI/hook 读取
let versionCache = {};     // folder -> {v, t}
let persistTimer = 0;
let blobs = {};
let pendingMap = {};
let pendingTicker = null;
const previewStore = {};

function cfg() { return vscode.workspace.getConfiguration("agentPresence"); }
function pad2(n) { return (n < 10 ? "0" : "") + n; }
function defaultAgentName() { return String(cfg().get("defaultAgentName", "Your Agent") || "Your Agent").trim() || "Your Agent"; }
function displayName(agent) {
  const aliases = cfg().get("agentAliases", {}) || {};
  return (aliases && aliases[agent]) ? String(aliases[agent]) : agent;
}
function anonLabel(agent, anonymous) { return displayName(agent) + (anonymous ? " (unknown)" : ""); }
const OP_LABEL = IS_ZH ? { add: "增", edit: "改", del: "删" } : { add: "add", edit: "edit", del: "del" };
function normalizeOp(op) {
  const v = String(op || "").trim().toLowerCase();
  if (v === "add" || v === "create" || v === "new" || v === "增" || v === "+") return "add";
  if (v === "del" || v === "delete" || v === "rm" || v === "删" || v === "-") return "del";
  if (v === "edit" || v === "update" || v === "mod" || v === "改" || v === "~") return "edit";
  return "";
}
function displayAction(action, op) {
  if (action !== "write") return t("read", "读");
  const l = OP_LABEL[op];
  return l ? t("write·" + l, "写·" + l) : t("write", "写");
}

/* ============ 持久化 ============ */
function loadState() {
  if (!context) return;
  agentColors = context.globalState.get("agentPresence.agentColors", {}) || {};
  records = context.globalState.get("agentPresence.records", []) || [];
  blobs = context.globalState.get("agentPresence.blobs", {}) || {};
}
function persistNow() {
  if (!context) return;
  context.globalState.update("agentPresence.agentColors", agentColors);
  context.globalState.update("agentPresence.records", records);
  context.globalState.update("agentPresence.blobs", blobs);
}
function persistSoon() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(function () { persistTimer = 0; persistNow(); }, 800);
}

/* ============ 快照 blob（回滚地基） ============ */
function sha256(s) { return crypto.createHash("sha256").update(String(s), "utf8").digest("hex"); }
function blobChars() { let t = 0; Object.keys(blobs).forEach(function (k) { t += (blobs[k].s || "").length; }); return t; }
function evictBlobs() {
  let total = blobChars();
  if (total <= MAX_BLOBS_TOTAL_CHARS) return;
  const keys = Object.keys(blobs).sort(function (a, b) { return (blobs[a].t || 0) - (blobs[b].t || 0); });
  for (let i = 0; i < keys.length && total > MAX_BLOBS_TOTAL_CHARS; i++) {
    total -= (blobs[keys[i]].s || "").length;
    delete blobs[keys[i]];
  }
}
function putBlob(s) {
  if (s === null || s === undefined) return null;
  if (String(s).length > MAX_BLOB_CHARS) return null;
  const h = sha256(s);
  if (!blobs[h]) { blobs[h] = { t: Date.now(), s: s }; evictBlobs(); persistSoon(); }
  return h;
}
function getBlob(h) { return (h && blobs[h]) ? blobs[h].s : null; }
function readTextOrNull(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    if (st.size > MAX_BLOB_CHARS * 4) return "oversize";   // 先看大小再读：避免大文件整读 OOM（UTF-8 字符 ≤ 4 字节）
    const t = fs.readFileSync(file).toString("utf8");
    if (t.length > MAX_BLOB_CHARS) return "oversize";
    if (t.indexOf("\u0000") !== -1) return "oversize";    // 二进制（含 NUL）：不存快照
    return t;
  } catch (e) { return null; }
}
function finalizePendingFor(file) {
  const k = String(file).toLowerCase();
  const pend = pendingMap[k];
  if (!pend) return;
  delete pendingMap[k];
  const rec = findRecord(pend.ts);
  if (rec && rec.after === undefined) captureAfter(rec);
}
function findRecord(ts) {
  for (let i = records.length - 1; i >= 0; i--) { if (records[i].ts === ts) return records[i]; }
  return null;
}
function captureAfter(rec) {
  const cur = readTextOrNull(rec.file);
  if (cur === null || cur === "oversize") rec.after = cur;
  else rec.after = putBlob(cur);
  persistSoon();
  postState();
}
function tickPending() {
  const now = Date.now();
  Object.keys(pendingMap).forEach(function (k) {
    const pend = pendingMap[k];
    if (now < pend.due) return;
    delete pendingMap[k];
    const rec = findRecord(pend.ts);
    if (rec && rec.after === undefined) captureAfter(rec);
  });
}

/* ============ 颜色 / 装饰 ============ */
function ensureColor(agent) {
  if (!agentColors[agent]) {
    if (agent === defaultAgentName()) { agentColors[agent] = "#8A8F98"; persistSoon(); return agentColors[agent]; }
    const used = {};
    Object.keys(agentColors).forEach(function (k) { used[String(agentColors[k]).toLowerCase()] = 1; });
    let pick = null;
    for (let i = 0; i < PALETTE.length; i++) { if (!used[PALETTE[i].toLowerCase()]) { pick = PALETTE[i]; break; } }
    if (!pick) pick = PALETTE[Object.keys(agentColors).length % PALETTE.length];
    agentColors[agent] = pick;
    persistSoon();
  }
  return agentColors[agent];
}
function hexA(hex, a) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || ""));
  if (!m) return "rgba(102,196,255," + a + ")";
  const n = parseInt(m[1], 16);
  return "rgba(" + ((n >> 16) & 255) + "," + ((n >> 8) & 255) + "," + (n & 255) + "," + a + ")";
}
function getDeco(hex, label) {
  const key = hex + "|" + label;
  if (!decoCache[key]) {
    decoCache[key] = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: hexA(hex, 0.13),
      borderColor: hexA(hex, 0.8),
      borderWidth: "1px",
      borderStyle: "solid",
      borderRadius: "2px",
      overviewRulerColor: hexA(hex, 0.9),
      overviewRulerLane: vscode.OverviewRulerLane.Left,
      after: { contentText: "  ◂ " + label, color: hexA(hex, 0.85), fontStyle: "italic", margin: "0 0 0 1.5em" }
    });
  }
  return decoCache[key];
}
function resetDecos() {
  Object.keys(decoCache).forEach(function (k) { try { decoCache[k].dispose(); } catch (e) {} });
  decoCache = {};
}

function samePath(a, b) {
  if (!a || !b) return false;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function parseRange(lines) {
  const t = String(lines || "").trim();
  const m = /^(\d+)\s*[–—-]\s*(\d+)$/.exec(t);
  if (m) return { from: Math.max(0, parseInt(m[1], 10) - 1), to: Math.max(0, parseInt(m[2], 10) - 1) };
  const n = parseInt(t, 10);
  if (n > 0) return { from: n - 1, to: n - 1 };
  return null;
}
function markLabel(r) {
  return anonLabel(r.agent, r.anonymous) + " · " + displayAction(r.action, r.op) + (r.turn ? " · " + r.turn : "");
}
function shownTs() {           // 当前要显示标注的记录：打勾的 + 最近点的那条
  const out = pinnedTs.slice();
  if (activeTs && out.indexOf(activeTs) < 0) out.push(activeTs);
  return out;
}
function redrawDecorations() {
  const editors = vscode.window.visibleTextEditors || [];
  const inSel = pinnedTs.length > 0 || !!activeTs;
  editors.forEach(function (ed) {
    Object.keys(decoCache).forEach(function (k) { ed.setDecorations(decoCache[k], []); });
    const fp = ed.document.uri.fsPath;
    const doc = ed.document;
    const maxL = Math.max(0, doc.lineCount - 1);
    if (inSel) {
      shownTs().forEach(function (ts) {
        const r = findRecord(ts);
        if (!r || !samePath(r.file, fp)) return;
        const rg = parseRange(r.lines);
        if (!rg) return;
        const a = Math.min(Math.max(0, rg.from), maxL);
        const b = Math.min(Math.max(a, rg.to), maxL);
        const range = new vscode.Range(a, 0, b, doc.lineAt(b).range.end.character);
        ed.setDecorations(getDeco(agentColors[r.agent] || PALETTE[0], markLabel(r)), [{ range: range }]);
      });
      return;
    }
    Object.keys(latestByAgent).forEach(function (agent) {
      const m = latestByAgent[agent];
      if (!m || !samePath(m.file, fp)) return;
      const a = Math.min(Math.max(0, m.from), maxL);
      const b = Math.min(Math.max(a, m.to), maxL);
      const range = new vscode.Range(a, 0, b, doc.lineAt(b).range.end.character);
      const deco = getDeco(agentColors[agent] || PALETTE[0], anonLabel(agent, m.anonymous) + " · " + displayAction(m.action, m.op));
      ed.setDecorations(deco, [{ range: range }]);
    });
  });
}

/* ============ 版本标签：git 分支 → @短sha → 文件名 · 日期（直接读 .git，不 spawn git） ============ */
function folderFor(file) {
  const folders = vscode.workspace.workspaceFolders || [];
  for (let i = 0; i < folders.length; i++) {
    const fp = folders[i].uri.fsPath;
    if (file === fp || file.indexOf(fp + path.sep) === 0) return fp;
  }
  return path.dirname(file);
}
function findGitDir(startDir) {
  let d = startDir;
  for (let i = 0; i < 12; i++) {
    const g = path.join(d, ".git");
    if (fs.existsSync(g)) {
      try {
        const st = fs.statSync(g);
        if (st.isDirectory()) return g;
        const txt = fs.readFileSync(g, "utf8");            // worktree / submodule: "gitdir: <path>"
        const m = /^gitdir:\s*(.+)$/m.exec(txt);
        if (m) return path.resolve(d, m[1].trim());
      } catch (e) {}
      return null;
    }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return null;
}
function branchOf(dir) {
  const gd = findGitDir(dir);
  if (!gd) return "";
  try {
    const head = fs.readFileSync(path.join(gd, "HEAD"), "utf8").trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (m) return m[1].trim();
    if (/^ref:\s*\S+/.test(head)) return head.replace(/^ref:\s*/, "").split("/").pop();
    if (/^[0-9a-f]{7,40}$/i.test(head)) return "@" + head.slice(0, 7);
  } catch (e) {}
  return "";
}
function dateStr() {
  const d = new Date();
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
}
function versionLabelFor(file) {
  const dir = folderFor(file);
  const now = Date.now();
  const c = versionCache[dir];
  if (c && now - c.t < 15000) return c.v;
  let v = branchOf(dir);
  if (!v) v = path.basename(file) + " · " + dateStr();
  versionCache[dir] = { v: v, t: now };
  return v;
}
function currentVersion() {
  if (records.length) return records[records.length - 1].version;
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.length) {
    const fp = folders[0].uri.fsPath;
    const b = branchOf(fp);
    if (b) return b;
    return path.basename(fp) + " · " + dateStr();
  }
  return "—";
}

/* ============ 位置上报 ============ */
async function resolveFile(file) {
  if (!file) return null;
  let f = String(file);
  if (!path.isAbsolute(f)) {
    const folders = vscode.workspace.workspaceFolders || [];
    for (let i = 0; i < folders.length; i++) {
      const cand = path.join(folders[i].uri.fsPath, f);
      if (fs.existsSync(cand)) { f = cand; break; }
    }
  }
  f = path.normalize(f);
  try {
    if (!fs.existsSync(f)) return null;
    if (!fs.statSync(f).isFile()) return null;   // 目录/设备等不算文件
  } catch (e) { return null; }
  return f;
}

function setStatusIdle() {
  if (!status) return;
  status.text = "$(circle-outline) " + t("Agent idle", "Agent 待命") + " · " + records.length + t(" traces", " 条留痕");
  status.tooltip = IS_ZH
    ? "Agent Presence：等待 agent 上报位置（POST http://127.0.0.1:" + cfg().get("port", 8793) + "/pos）"
    : "Agent Presence: waiting for an agent to report a position (POST http://127.0.0.1:" + cfg().get("port", 8793) + "/pos)";
  status.color = undefined;
}
function setStatusPos(p) {
  if (!status) return;
  const icon = p.action === "write" ? (p.op === "add" ? "$(add)" : (p.op === "del" ? "$(trash)" : "$(edit)")) : "$(location)";
  const nm = anonLabel(p.agent || defaultAgentName(), p.anonymous);
  status.text = icon + " " + nm + " → " + path.basename(p.file || "") + ":" + (p.line + 1);
  status.tooltip = nm + " · " + p.file + ":" + (p.line + 1) + (p.note ? "\n" + p.note : "") + "\n" + t("Click to jump to this position", "点击跳到该位置");
  status.color = p.action === "write" ? new vscode.ThemeColor("editorWarning.foreground") : new vscode.ThemeColor("editorInfo.foreground");
}

function safeKey(k) {
  return (k === "__proto__" || k === "constructor" || k === "prototype") ? ("x_" + k) : k;
}
async function applyPosition(payload) {
  if (!payload || typeof payload.file !== "string" || !payload.file) {
    return { ok: false, error: "missing file" };
  }
  const rawAgent = String(payload.agent || "").trim();
  const anonymous = !rawAgent;
  const agent = safeKey((rawAgent || defaultAgentName()).slice(0, 40) || "Your Agent");
  const file = await resolveFile(payload.file);
  const clampLine = function (v, dflt) {
    const n = Math.floor(Number(v));
    return isFinite(n) ? Math.max(1, Math.min(99999999, n)) : dflt;
  };
  const lineNo = clampLine(payload.line, 1);
  const rawEnd = payload.lineEnd !== undefined ? payload.lineEnd : payload.to;
  const endNo = Math.max(lineNo, clampLine(rawEnd, lineNo));
  const colNo = clampLine(payload.col, 1);
  const action = payload.action === "write" ? "write" : "read";
  const op = action === "write" ? normalizeOp(payload.op) : "";
  const note = String(payload.note || "").slice(0, 500);
  const turn = safeKey(String(payload.turn || "").trim().slice(0, 40));
  const prompt = String(payload.prompt || "").trim().slice(0, 200);

  let beforeVal;
  if (action === "write") {
    if (file) finalizePendingFor(file);
    const cur0 = readTextOrNull(file);
    beforeVal = (cur0 === "oversize") ? "oversize" : (cur0 === null ? null : (putBlob(cur0) || "oversize"));
  }

  ensureColor(agent);
  if (turn && turn !== latestTurn) { latestTurn = turn; latestByAgent = {}; }   // 新轮：只显示当前轮标注
  const rec = {
    ts: new Date().toISOString(),
    version: versionLabelFor(file || payload.file),
    agent: agent,
    file: file || payload.file,
    lines: lineNo === endNo ? String(lineNo) : (lineNo + "–" + endNo),
    action: action,
    note: note
  };
  if (anonymous) rec.anonymous = true;
  if (op) rec.op = op;
  if (turn) rec.turn = turn;
  if (prompt) rec.prompt = prompt;
  if (action === "write") rec.before = beforeVal;
  records.push(rec);
  if (action === "write") pendingMap[String(rec.file).toLowerCase()] = { ts: rec.ts, due: Date.now() + AFTER_DELAY_MS };
  if (records.length > MAX_RECORDS) records = records.slice(records.length - MAX_RECORDS);
  persistSoon();
  postState();

  latest = { file: file || payload.file, line: lineNo - 1, col: colNo - 1, note: note, action: action, agent: agent, anonymous: anonymous, op: op, turn: turn, prompt: prompt, ts: Date.now(), missing: !file };
  if (!file) {
    if (status) {
      status.text = "$(warning) " + anonLabel(agent, anonymous) + " → " + path.basename(payload.file) + t(" (file not found)", "（文件不存在）");
      status.tooltip = payload.file;
    }
    output.appendLine("[presence] file not found: " + payload.file);
    return { ok: false, error: "file not found: " + payload.file };
  }

  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const c = cfg();
    if (c.get("autoOpen", true)) {
      const editor = await vscode.window.showTextDocument(doc, {
        preview: true,
        preserveFocus: !!c.get("preserveFocus", false),
        viewColumn: vscode.ViewColumn.Active
      });
      const maxL = Math.max(0, doc.lineCount - 1);
      const a = Math.min(lineNo - 1, maxL);
      const b = Math.min(Math.max(a, endNo - 1), maxL);
      const range = new vscode.Range(a, 0, b, doc.lineAt(b).range.end.character);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
    latestByAgent[agent] = { file: file, from: lineNo - 1, to: endNo - 1, action: action, op: op, anonymous: anonymous, ts: Date.now() };
    redrawDecorations();
  } catch (e) {
    output.appendLine("[presence] open failed: " + e.message);
    return { ok: false, error: String(e.message || e) };
  }
  setStatusPos(latest);
  output.appendLine("[presence] " + (action === "write" ? (op === "add" ? "＋" : (op === "del" ? "－" : "✎")) : "◎") + " [" + agent + "] " + file + ":" + rec.lines + (note ? "  — " + note : ""));
  return { ok: true };
}

function clearAll() {
  latestByAgent = {};
  pinnedTs = [];
  activeTs = "";
  Object.keys(decoCache).forEach(function (k) {
    (vscode.window.visibleTextEditors || []).forEach(function (ed) { ed.setDecorations(decoCache[k], []); });
  });
  latest = null;
  setStatusIdle();
}

async function gotoLatest() {
  if (!latest) { vscode.window.showInformationMessage(t("Agent Presence: no position yet (waiting for an agent to POST /pos)", "Agent Presence：还没有位置（等 agent 上报 /pos）")); return; }
  if (latest.missing) { vscode.window.showWarningMessage(t("The file from the last report does not exist: ", "上次上报的文件不存在：") + latest.file); return; }
  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(latest.file));
    const editor = await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.Active });
    const ln = doc.lineAt(Math.min(latest.line, doc.lineCount - 1));
    const range = new vscode.Range(ln.range.start, ln.range.end);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    latestByAgent[latest.agent || defaultAgentName()] = { file: latest.file, from: latest.line, to: latest.line, action: latest.action || "read", op: latest.op, anonymous: latest.anonymous, ts: Date.now() };
    redrawDecorations();
    setStatusPos(latest);
  } catch (e) { vscode.window.showErrorMessage("Agent Presence: " + e.message); }
}

/* ============ 回滚（倒序留痕 → 选一条 → 恢复它的 before 快照） ============ */
function fmtClock(ts) {
  const d = new Date(ts);
  return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
}
function langOf(file) {
  const e = path.extname(String(file || "")).toLowerCase();
  const M = { ".py": "python", ".js": "javascript", ".ts": "typescript", ".html": "html", ".css": "css", ".json": "json", ".md": "markdown", ".yml": "yaml", ".yaml": "yaml", ".c": "c", ".cpp": "cpp", ".h": "c", ".sh": "shellscript" };
  return M[e] || "plaintext";
}
function canRollback(rec) {
  if (!rec || rec.action !== "write" || rec.before === undefined || rec.before === "oversize") return false;
  if (rec.before === null) return true;            // 当时文件不存在 → 回滚 = 删掉它
  return !!blobs[rec.before];
}
async function applyRollback(rec) {
  if (!canRollback(rec)) return { ok: false, error: "not rollbackable (no snapshot)" };
  const file = rec.file;
  const cur = readTextOrNull(file);
  const curSha = (cur === null) ? null : (cur === "oversize" ? "oversize" : putBlob(cur));   // null=文件不存在；oversize=不存快照（不可再回滚）
  const targetText = (rec.before === null) ? null : getBlob(rec.before);
  try {
    if (targetText === null) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, targetText, "utf8");
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  const rb = {
    ts: new Date().toISOString(),
    version: versionLabelFor(file),
    agent: "rollback",
    file: file,
    lines: rec.lines || "",
    action: "write",
    op: "edit",
    note: t("↩ Rolled back to before " + rec.ts + " (undo [" + rec.agent + "] " + displayAction(rec.action, rec.op) + ")", "↩ 回滚到 " + rec.ts + " 之前（撤销 [" + rec.agent + "] " + displayAction(rec.action, rec.op) + "）"),
    before: curSha,
    after: (targetText === null) ? null : rec.before,
    rollbackOf: rec.ts
  };
  records.push(rb);
  if (records.length > MAX_RECORDS) records = records.slice(records.length - MAX_RECORDS);
  persistNow();
  postState();
  output.appendLine("[presence] rollback " + file + " → before " + rec.ts + " (" + rec.agent + " " + displayAction(rec.action, rec.op) + ")");
  return { ok: true, file: file, deleted: targetText === null, record: rb.ts };
}
async function uiRollback(rec) {
  if (!canRollback(rec)) { vscode.window.showWarningMessage(t("This trace has no usable snapshot and cannot be rolled back", "这条留痕没有可用快照，不能回滚")); return; }
  const file = rec.file;
  const cur = readTextOrNull(file);
  const curText = (cur === "oversize" || cur === null) ? "" : cur;
  const target = (rec.before === null) ? "" : (getBlob(rec.before) || "");
  try {
    const stamp = Date.now();
    const bn = path.basename(file);
    const lang = langOf(file);
    const lU = vscode.Uri.parse("agent-presence:current/" + encodeURIComponent(bn) + "?t=" + stamp + "&lang=" + lang);
    const rU = vscode.Uri.parse("agent-presence:rollback/" + encodeURIComponent(bn) + "?t=" + stamp + "&lang=" + lang);
    previewStore[lU.toString()] = curText;
    previewStore[rU.toString()] = target;
    await vscode.commands.executeCommand("vscode.diff", lU, rU, t("Rollback preview  " + bn + "  current ↔ after", "回滚预览  " + bn + "  当前 ↔ 回滚后"), { preview: true });
  } catch (e) { /* 预览失败不拦 */ }
  const what = (rec.before === null) ? t(" (the file did not exist at that record → rollback will delete it)", "（该文件在该记录时不存在 → 回滚将删除它）") : "";
  const okBtn = "↩ " + t("Roll back", "回滚");
  const pick = await vscode.window.showWarningMessage(
    t("Roll back " + path.basename(file) + " to before [" + rec.agent + "] " + displayAction(rec.action, rec.op) + " @ " + fmtClock(rec.ts) + "?" + what,
      "回滚 " + path.basename(file) + " 到 [" + rec.agent + "] " + displayAction(rec.action, rec.op) + " @ " + fmtClock(rec.ts) + " 之前？" + what),
    { modal: true }, okBtn, t("Cancel", "取消"));
  if (pick !== okBtn) return;
  const r = await applyRollback(rec);
  if (r.ok) vscode.window.showInformationMessage("Agent Presence: " + t("rolled back ", "已回滚 ") + path.basename(file) + (r.deleted ? t(" (file deleted)", "（文件已删除）") : ""));
  else vscode.window.showErrorMessage(t("Rollback failed: ", "回滚失败: ") + r.error);
}
async function cmdRollback() {
  const cands = records.filter(canRollback).reverse();
  if (!cands.length) { vscode.window.showInformationMessage(t("No rollbackable write traces (need write records with snapshots)", "没有可回滚的写留痕（需要带快照的 write 记录）")); return; }
  const items = cands.slice(0, 200).map(function (r) {
    return {
      label: fmtClock(r.ts) + "  " + displayName(r.agent) + "  " + displayAction(r.action, r.op) + "  " + path.basename(r.file) + (r.lines ? ":" + r.lines : ""),
      description: r.note || "",
      detail: r.file,
      rec: r
    };
  });
  const pick = await vscode.window.showQuickPick(items, { placeHolder: t("Pick a write trace → roll back to before it (newest on top)", "选一条写留痕 → 回滚到它之前（越靠上越新）") });
  if (pick) await uiRollback(pick.rec);
}

function turnTargets(turn) {
  const byFile = {};
  records.forEach(function (r) {
    if (!turn || r.turn !== turn) return;
    if (r.action !== "write" || !("before" in r)) return;
    const k = String(r.file).toLowerCase();
    if (!byFile[k] || r.ts < byFile[k].ts) byFile[k] = r;
  });
  return Object.keys(byFile).map(function (k) { return byFile[k]; }).filter(canRollback);
}
async function applyTurnRollback(turn) {
  const targets = turnTargets(turn);
  if (!targets.length) return { ok: false, error: "no rollbackable writes in this turn" };
  const results = [];
  for (let i = 0; i < targets.length; i++) {
    const r = await applyRollback(targets[i]);
    results.push({ file: targets[i].file, ok: !!r.ok, error: r.error || "" });
  }
  return { ok: results.some(function (x) { return x.ok; }), count: targets.length, results: results };
}
async function uiTurnRollback(turn) {
  const targets = turnTargets(turn);
  if (!targets.length) { vscode.window.showWarningMessage(t("This turn has no rollbackable write records (no snapshot)", "这一轮没有可回滚的写记录（无快照）")); return; }
  const names = targets.map(function (x) { return path.basename(x.file); }).join(t(", ", "、"));
  const okBtn = "↩ " + t("Roll back turn", "回滚本轮");
  const pick = await vscode.window.showWarningMessage(
    t("Roll back turn [" + turn + "] → restore " + targets.length + " file(s) to before the turn? (" + names + ")",
      "回滚整轮 [" + turn + "] → 把 " + targets.length + " 个文件还原到该轮开始前？(" + names + ")"),
    { modal: true }, okBtn, t("Cancel", "取消"));
  if (pick !== okBtn) return;
  const r = await applyTurnRollback(turn);
  const ok = (r.results || []).filter(function (x) { return x.ok; }).length;
  vscode.window.showInformationMessage("Agent Presence: " + t("turn rolled back: " + ok + "/" + r.count + " files", "本轮回滚完成 " + ok + "/" + r.count + " 个文件"));
}

/* ============ 导出 ============ */
async function exportRecords(fmt) {
  const d = new Date();
  const stamp = d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + "-" + pad2(d.getHours()) + pad2(d.getMinutes());
  const ver = String(currentVersion() || "records").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40);
  let content, ext, filter;
  if (fmt === "md") {
    ext = "md";
    filter = { "Markdown": ["md"] };
    const lines = ["# Agent Presence · " + t("Trace Ledger", "留痕记录"), "",
      t("- Exported: ", "- 导出时间: ") + new Date().toISOString(),
      t("- Version: ", "- 版本: ") + currentVersion(),
      t("- Records: ", "- 记录数: ") + records.length, "",
      t("| Time | Version | Agent | File | Line | Action | Note |", "| 时间 | 版本 | Agent | 文件 | 行 | 动作 | 备注 |"),
      "|---|---|---|---|---|---|---|"];
    records.forEach(function (r) {
      lines.push("| " + [r.ts, r.version, r.agent, r.file, r.lines, displayAction(r.action, r.op), String(r.note || "").replace(/\|/g, "\\|")].join(" | ") + " |");
    });
    content = lines.join("\n") + "\n";
  } else {
    ext = "json";
    filter = { "JSON": ["json"] };
    const usedBlobs = {};
    records.forEach(function (r) {
      [r.before, r.after].forEach(function (h) {
        if (typeof h === "string" && h !== "oversize" && blobs[h]) usedBlobs[h] = blobs[h].s;
      });
    });
    content = JSON.stringify({ schema: "agent-presence-export.v2", tool: "hermes-agent-presence", version: VERSION, exportedAt: new Date().toISOString(), versionLabel: currentVersion(), agentColors: agentColors, count: records.length, blobs: usedBlobs, records: records }, null, 2);
  }
  const folders = vscode.workspace.workspaceFolders || [];
  const dir = folders.length ? folders[0].uri.fsPath : os.homedir();
  const uri = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(dir, "agent-presence-" + ver + "-" + stamp + "." + ext)),
    filters: filter
  });
  if (!uri) return;
  try {
    fs.writeFileSync(uri.fsPath, content, "utf8");
    vscode.window.showInformationMessage("Agent Presence: " + t("exported ", "已导出 ") + records.length + t(" records → ", " 条 → ") + uri.fsPath);
    output.appendLine("[presence] exported " + fmt + " (" + records.length + ") → " + uri.fsPath);
  } catch (e) {
    vscode.window.showErrorMessage("Agent Presence " + t("export failed: ", "导出失败: ") + e.message);
  }
}

/* ============ Webview 侧栏 ============ */
function buildWebviewRecords() {
  const shown = records.slice(Math.max(0, records.length - 250)).reverse();   // 新 → 旧
  const turnPrompt = {};
  const turnCanRb = {};
  shown.forEach(function (r) {
    if (!r.turn) return;
    if (r.prompt && !turnPrompt[r.turn]) turnPrompt[r.turn] = r.prompt;
    if (canRollback(r)) turnCanRb[r.turn] = true;
  });
  const seenTurn = {};
  return shown.map(function (r) {
    const o = Object.assign({}, r, { display: anonLabel(r.agent, r.anonymous), act: displayAction(r.action, r.op), rb: canRollback(r), on: (pinnedTs.indexOf(r.ts) >= 0 || r.ts === activeTs), pinned: pinnedTs.indexOf(r.ts) >= 0 });
    if (r.turn && !seenTurn[r.turn]) {
      seenTurn[r.turn] = 1;
      o.turnHead = true;
      o.turnPrompt = turnPrompt[r.turn] || "";
      o.turnRb = !!turnCanRb[r.turn];
    }
    return o;
  });
}
function webviewState() {
  return {
    type: "state",
    version: VERSION,
    versionLabel: currentVersion(),
    agents: Object.keys(agentColors).map(function (n) { return { name: n, display: displayName(n), color: agentColors[n] }; }),
    palette: PALETTE,
    total: records.length,
    currentTurn: latestTurn,
    sel: pinnedTs.slice(),
    active: activeTs,
    records: buildWebviewRecords()
  };
}
function postState() {
  if (!viewProvider) return;
  viewProvider.post(webviewState());
}

function resetAll() {
  agentColors = {};
  records = [];
  blobs = {};
  pinnedTs = [];
  activeTs = "";
  latestTurn = "";
  latest = null;
  latestByAgent = {};
  persistNow();
  resetDecos();
  redrawDecorations();
  postState();
  setStatusIdle();
}

function clearRecords() {
  records = [];
  blobs = {};
  pinnedTs = [];
  activeTs = "";
  persistNow();
  postState();
  setStatusIdle();
}

async function onWebviewMessage(m) {
  if (!m || !m.type) return;
  if (m.type === "ready") { postState(); return; }
  if (m.type === "color") {
    const hex = String(m.color || "");
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
    const agent = safeKey(String(m.agent || "").slice(0, 40));
    if (!agent) return;
    agentColors[agent] = hex.toUpperCase();
    persistNow();
    resetDecos();
    redrawDecorations();
    postState();
    return;
  }
  if (m.type === "rollback") { const rec = findRecord(String(m.ts || "")); if (rec) await uiRollback(rec); return; }
  if (m.type === "rollbackTurn") { await uiTurnRollback(String(m.turn || "")); return; }
  if (m.type === "selectClear") { pinnedTs = []; activeTs = ""; redrawDecorations(); postState(); return; }
  if (m.type === "pin") {
    const ts = String(m.ts || "");
    if (!findRecord(ts)) return;
    const pi = pinnedTs.indexOf(ts);
    if (pi >= 0) pinnedTs.splice(pi, 1); else pinnedTs.push(ts);
    redrawDecorations();
    postState();
    return;
  }
  if (m.type === "select") {
    // 点记录 = 看这一条（标注）+ 跳转过去；上一条没打勾的就被替换掉；打勾的保留
    const ts = String(m.ts || "");
    const rec = findRecord(ts);
    if (!rec) return;
    activeTs = ts;
    try {
      if (rec.file && fs.existsSync(rec.file)) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(rec.file));
        const ed = await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false, viewColumn: vscode.ViewColumn.Active });
        const rg = parseRange(rec.lines);
        if (rg) {
          const a = Math.min(rg.from, doc.lineCount - 1), b = Math.min(Math.max(a, rg.to), doc.lineCount - 1);
          ed.revealRange(new vscode.Range(a, 0, b, doc.lineAt(b).range.end.character), vscode.TextEditorRevealType.InCenter);
        }
      }
    } catch (e) { output.appendLine("[presence] select open failed: " + e.message); }
    redrawDecorations();
    postState();
    return;
  }
  if (m.type === "export") { await exportRecords(m.fmt === "md" ? "md" : "json"); return; }
  if (m.type === "clear") {
    clearRecords();
    vscode.window.showInformationMessage(t("Agent Presence: trace ledger cleared", "Agent Presence: 记录池已清空"));
    return;
  }
  if (m.type === "jump") {
    const file = String(m.file || "");
    const line = Math.max(0, (Number(m.line) || 1) - 1);
    if (!file || !fs.existsSync(file)) return;
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const editor = await vscode.window.showTextDocument(doc, { preview: false, viewColumn: vscode.ViewColumn.Active });
      const ln = doc.lineAt(Math.min(line, doc.lineCount - 1));
      editor.revealRange(new vscode.Range(ln.range.start, ln.range.end), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      editor.selection = new vscode.Selection(ln.range.start, ln.range.start);
    } catch (e) { vscode.window.showErrorMessage("Agent Presence: " + e.message); }
    return;
  }
}

const WVT = IS_ZH ? {
  curVer: "当前版本", colors: "留痕颜色 · AGENT", records: "记录池 · RECORDS",
  exportJson: "导出 JSON", exportMd: "导出 Markdown", clear: "清空",
  cnt: " 条", selPre: "标注：选中 ", selMid: " 条（打勾=保留 · 点记录=看+跳转）", selClear: "清除",
  selDefault: "标注：最新轮（点记录=看+跳转；前面打勾=保留）",
  colorHint: "颜色：点色块可预览色板；改色用右侧取色器（每个 agent 各自记色）",
  empty: "还没有记录。agent 调用 /pos 后会自动出现在这里。",
  turn: "轮 ", rbTurn: "↩ 本轮", rbTurnTip: "回滚整轮到开始前",
  pinOn: "已保留（点取消）", pinOff: "打勾保留这条标注（不跳转）",
  actRead: "读", actWrite: "写",
  rbDel: "回滚：删除此条新建的文件", rbTip: "回滚到此条之前（先看 diff 预览）"
} : {
  curVer: "Current version", colors: "AGENT COLORS", records: "TRACE LEDGER · RECORDS",
  exportJson: "Export JSON", exportMd: "Export Markdown", clear: "Clear",
  cnt: " records", selPre: "Marks: ", selMid: " selected (ticked = kept · click a record = show + jump)", selClear: "Clear",
  selDefault: "Marks: latest turn (click a record = show + jump; tick the box = keep)",
  colorHint: "Colours: click a chip to preview; pick a custom colour on the right (each agent keeps its own colour)",
  empty: "No records yet. They show up here as soon as an agent calls /pos.",
  turn: "Turn ", rbTurn: "↩ This turn", rbTurnTip: "Roll back the whole turn to its start",
  pinOn: "Kept (click to unkeep)", pinOff: "Tick to keep this mark (no jump)",
  actRead: "read", actWrite: "write",
  rbDel: "Roll back: delete the file this record created", rbTip: "Roll back to before this record (diff preview first)"
};

const WEBVIEW_HTML = [
  "<!doctype html><html lang=\"" + (IS_ZH ? "zh-CN" : "en") + "\"><head><meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'\">",
  "<style>",
  "body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);font-size:12px;padding:2px 10px 18px;line-height:1.45}",
  "h2{font-size:10px;letter-spacing:.12em;color:var(--vscode-descriptionForeground);margin:14px 0 6px;font-weight:600}",
  ".ver{display:inline-block;font-family:var(--vscode-editor-font-family,monospace);font-size:11px;padding:1px 6px;border:1px solid var(--vscode-panel-border,#555);border-radius:3px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}",
  ".row{display:flex;align-items:center;gap:6px;margin:4px 0}",
  ".dot{width:11px;height:11px;border-radius:50%;flex:none}",
  ".name{flex:1;font-family:var(--vscode-editor-font-family,monospace);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  "input[type=color]{width:22px;height:19px;padding:0;border:0;background:none;cursor:pointer}",
  ".chips{display:flex;gap:4px;flex-wrap:wrap;margin:2px 0 4px}",
  ".chip{width:13px;height:13px;border-radius:3px;cursor:pointer;border:1px solid rgba(128,128,128,.4)}",
  ".bar{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 2px}",
  "button{background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ddd);border:1px solid transparent;padding:3px 9px;font-size:11px;cursor:pointer;border-radius:2px}",
  "button.pri{background:var(--vscode-button-background,#0e639c);color:var(--vscode-button-foreground,#fff)}",
  "button:hover{filter:brightness(1.18)}",
  ".muted{color:var(--vscode-descriptionForeground)}",
  ".rec{border-left:2px solid #666;padding:2px 22px 2px 7px;margin:6px 0;cursor:pointer;position:relative}",
  ".rb{position:absolute;right:2px;top:4px;background:none;border:1px solid var(--vscode-panel-border,#555);color:var(--vscode-descriptionForeground);font-size:11px;line-height:1.25;padding:0 4px;cursor:pointer;border-radius:2px}",
  ".rb:hover{color:var(--vscode-foreground);border-color:var(--vscode-focusBorder,#66C4FF)}",
  ".turnhead{display:flex;align-items:center;gap:6px;margin:10px 0 2px;padding-top:6px;border-top:1px dashed rgba(128,128,128,.35);font-size:11px}",
  ".turnhead .tname{font-family:var(--vscode-editor-font-family,monospace);font-weight:700;color:var(--vscode-foreground);flex:none}",
  ".turnhead .tprompt{flex:1;min-width:0;color:var(--vscode-descriptionForeground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".turnhead .tb{background:none;border:1px solid var(--vscode-panel-border,#555);color:var(--vscode-descriptionForeground);font-size:10.5px;padding:0 5px;cursor:pointer;border-radius:2px;flex:none}",
  ".turnhead .tb:hover{color:var(--vscode-foreground);border-color:var(--vscode-focusBorder,#66C4FF)}",
  ".rec:hover{background:var(--vscode-list-hoverBackground,rgba(128,128,128,.12))}",
  ".rec.on{background:rgba(102,196,255,.12);outline:1px solid rgba(102,196,255,.45)}",
  ".pin{display:inline-block;width:14px;padding:0 2px;margin-right:2px;cursor:pointer;user-select:none;color:var(--vscode-descriptionForeground);font-size:12px;line-height:1}",
  ".pin:hover{color:var(--vscode-foreground)}",
  ".pin.on{color:var(--vscode-focusBorder,#66C4FF)}",
  ".selinfo{display:flex;align-items:center;gap:6px;margin:4px 0 2px;font-size:10.5px;color:var(--vscode-descriptionForeground)}",
  ".selinfo button{background:none;border:1px solid var(--vscode-panel-border,#555);color:var(--vscode-descriptionForeground);font-size:10.5px;padding:0 6px;cursor:pointer;border-radius:2px}",
  ".rec .top{font-family:var(--vscode-editor-font-family,monospace);font-size:10.5px;color:var(--vscode-descriptionForeground)}",
  ".rec .who{font-weight:700}",
  ".rec .lk{font-family:var(--vscode-editor-font-family,monospace)}",
  ".rec .note{margin-top:1px;word-break:break-all;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}",
  "#empty{padding:8px 0;color:var(--vscode-descriptionForeground)}",
  "</style></head><body>",
  "<div class=\"row\"><span class=\"muted\">" + WVT.curVer + "</span><span class=\"ver\" id=\"ver\">—</span></div>",
  "<h2>" + WVT.colors + "</h2>",
  "<div id=\"agents\"></div>",
  "<h2>" + WVT.records + " <span id=\"cnt\" class=\"muted\"></span></h2>",
  "<div id=\"selinfo\" class=\"selinfo\"></div>",
  "<div class=\"bar\"><button class=\"pri\" id=\"bj\">" + WVT.exportJson + "</button><button id=\"bm\">" + WVT.exportMd + "</button><button id=\"bc\">" + WVT.clear + "</button></div>",
  "<div id=\"recs\"></div>",
  "<script>",
  "(function(){",
  "  var vscode = acquireVsCodeApi();",
  "  var S = null;",
  "  var T = " + JSON.stringify(WVT).replace(/</g, "\\u003c") + ";",
  "  function el(tag, cls, txt){ var e = document.createElement(tag); if (cls) e.className = cls; if (txt !== undefined) e.textContent = txt; return e; }",
  "  function hhmmss(iso){ var d = new Date(iso); function p(n){ return (n<10?'0':'')+n; } return p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds()); }",
  "  function colorOf(name){ if (!S) return '#66C4FF'; for (var i=0;i<S.agents.length;i++){ if (S.agents[i].name===name) return S.agents[i].color; } return '#66C4FF'; }",
  "  function render(){",
  "    if (!S) return;",
  "    document.getElementById('ver').textContent = S.versionLabel || '—';",
  "    document.getElementById('cnt').textContent = '· ' + S.total + T.cnt;",
  "    var si = document.getElementById('selinfo'); si.innerHTML = '';",
  "    var sn = (S.sel ? S.sel.length : 0); if (S.active && (!S.sel || S.sel.indexOf(S.active) < 0)) sn++;",
  "    if (sn) { si.appendChild(el('span','', T.selPre + sn + T.selMid)); var scb = el('button','', T.selClear); scb.addEventListener('click', function(){ vscode.postMessage({type:'selectClear'}); }); si.appendChild(scb); }",
  "    else { si.appendChild(el('span','', T.selDefault)); }",
  "    var ag = document.getElementById('agents'); ag.innerHTML = '';",
  "    S.agents.forEach(function(a){",
  "      var row = el('div','row'); var dot = el('span','dot'); dot.style.background = a.color;",
  "      var nm = el('span','name', (a.display && a.display !== a.name ? (a.display + ' (' + a.name + ')') : a.name) + '  ' + a.color);",
  "      var ci = document.createElement('input'); ci.type='color'; ci.value=a.color;",
  "      ci.addEventListener('change', function(){ vscode.postMessage({type:'color', agent:a.name, color:ci.value}); });",
  "      row.appendChild(dot); row.appendChild(nm); row.appendChild(ci); ag.appendChild(row);",
  "    });",
  "    var chips = el('div','chips');",
  "    (S.palette||[]).forEach(function(c){ var ch = el('span','chip'); ch.style.background = c; ch.title = c; chips.appendChild(ch); });",
  "    ag.appendChild(el('div','muted',T.colorHint));",
  "    ag.appendChild(chips);",
  "    var rc = document.getElementById('recs'); rc.innerHTML = '';",
  "    if (!S.records.length){ rc.appendChild(el('div','', T.empty)); rc.firstChild.id='empty'; return; }",
  "    S.records.forEach(function(r){",
  "      if (r.turnHead) {",
  "        var hd = el('div','turnhead'); hd.appendChild(el('span','tname', T.turn + r.turn));",
  "        if (r.turnPrompt) hd.appendChild(el('span','tprompt', r.turnPrompt));",
  "        if (r.turnRb) { var tb = el('button','tb',T.rbTurn); tb.title = T.rbTurnTip; tb.addEventListener('click', function(ev){ ev.stopPropagation(); vscode.postMessage({type:'rollbackTurn', turn: r.turn}); }); hd.appendChild(tb); }",
  "        rc.appendChild(hd);",
  "      }",
  "      var box = el('div','rec' + (r.on ? ' on' : '')); box.style.borderLeftColor = colorOf(r.agent);",
  "      var top = el('div','top');",
  "      var cb = el('span', 'pin' + (r.pinned ? ' on' : ''), r.pinned ? '\u2611' : '\u2610'); cb.title = r.pinned ? T.pinOn : T.pinOff; cb.addEventListener('click', function(ev){ ev.stopPropagation(); vscode.postMessage({type:'pin', ts: r.ts}); }); top.appendChild(cb);",
  "      var who = el('span','who', r.display || r.agent); who.style.color = colorOf(r.agent);",
  "      top.appendChild(el('span','', hhmmss(r.ts) + ' ')); top.appendChild(who);",
  "      top.appendChild(el('span','', ' · ' + (r.act || (r.action === 'write' ? T.actWrite : T.actRead)) + ' · '));",
  "      top.appendChild(el('span','lk', (r.file||'').split(/[\\\\/]/).pop() + ':' + r.lines));",
  "      box.appendChild(top);",
  "      if (r.note) { var nt = el('div','note', r.note); nt.title = r.note; box.appendChild(nt); }",
  "      if (r.rb) { var rbb = el('button','rb','↩'); rbb.title = (r.before === null ? T.rbDel : T.rbTip); rbb.addEventListener('click', function(ev){ ev.stopPropagation(); vscode.postMessage({type:'rollback', ts: r.ts}); }); box.appendChild(rbb); }",
  "      box.title = r.file + '  (' + r.version + ')';",
  "      box.addEventListener('click', function(){ vscode.postMessage({type:'select', ts:r.ts}); });",
  "      rc.appendChild(box);",
  "    });",
  "  }",
  "  window.addEventListener('message', function(ev){ if (ev.data && ev.data.type === 'state'){ S = ev.data; render(); } });",
  "  document.getElementById('bj').addEventListener('click', function(){ vscode.postMessage({type:'export', fmt:'json'}); });",
  "  document.getElementById('bm').addEventListener('click', function(){ vscode.postMessage({type:'export', fmt:'md'}); });",
  "  document.getElementById('bc').addEventListener('click', function(){ vscode.postMessage({type:'clear'}); });",
  "  vscode.postMessage({type:'ready'});",
  "})();",
  "</script></body></html>"
].join("\n");

class PresenceViewProvider {
  constructor() { this.view = null; }
  resolveWebviewView(view) {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = WEBVIEW_HTML;
    view.webview.onDidReceiveMessage(function (m) { onWebviewMessage(m); });
    view.onDidDispose(function () { if (this.view === view) this.view = null; }, this);
  }
  post(msg) { if (this.view) this.view.webview.postMessage(msg); }
}

/* ============ HTTP 服务 ============ */
function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0, over = false;
    const chunks = [];
    req.on("data", function (c) {
      if (over) return;
      size += c.length;
      if (size > 65536) {
        over = true;
        var e = new Error("body too large"); e.statusCode = 413; reject(e); return;
      }
      chunks.push(c);
    });
    req.on("end", function () { if (!over) resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}
function json(res, code, obj) {
  var s = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(s) });
  res.end(s);
}
function tokenFilePath() { return path.join(os.tmpdir(), "hermes-agent-presence.token"); }
function ensureAuthToken() {
  let t = String(context.globalState.get("agentPresence.token", "") || "");
  if (!t) {
    t = crypto.randomBytes(16).toString("hex");
    context.globalState.update("agentPresence.token", t);
  }
  try { fs.writeFileSync(tokenFilePath(), t, "utf8"); } catch (e) { output.appendLine("[presence] token file write failed: " + e.message); }
  return t;
}
function startServer(port) {
  try {
    server = http.createServer(async function (req, res) {
      try {
        var url = (req.url || "/").split("?")[0];
        if (req.headers.origin) { json(res, 403, { ok: false, error: "cross-origin requests are not allowed" }); return; }
        if (url !== "/ping" && authToken && String(req.headers["x-presence-token"] || "") !== authToken) {
          json(res, 401, { ok: false, error: "unauthorized (X-Presence-Token)" });
          return;
        }
        if (req.method === "GET" && url === "/ping") { res.writeHead(200, { "Content-Type": "text/plain" }); res.end("pong"); return; }
        if (req.method === "GET" && url === "/state") {
          json(res, 200, { ok: true, listening: true, port: port, version: VERSION, latest: latest, total: records.length, currentTurn: latestTurn, currentVersion: currentVersion(), agentColors: agentColors });
          return;
        }
        if (req.method === "POST" && url === "/pos") {
          var raw = await readBody(req);
          var payload = {};
          try { payload = JSON.parse(raw || "{}"); } catch (e) { json(res, 400, { ok: false, error: "bad json" }); return; }
          var r = await applyPosition(payload);
          json(res, r.ok ? 200 : 422, r);
          return;
        }
        if (req.method === "POST" && url === "/clear") { clearAll(); json(res, 200, { ok: true }); return; }
        if (req.method === "POST" && url === "/records/clear") { clearRecords(); json(res, 200, { ok: true }); return; }
        if (req.method === "POST" && url === "/state/reset") { resetAll(); json(res, 200, { ok: true }); return; }
        if (req.method === "GET" && url === "/records") {
          var qm = /[?&]limit=(\d+)/.exec(req.url || "");
          var lim = qm ? Math.max(1, Math.min(1000, parseInt(qm[1], 10))) : 100;
          json(res, 200, {
            ok: true, total: records.length, pending: Object.keys(pendingMap).length,
            records: records.slice(-lim).map(function (r) {
              return { ts: r.ts, version: r.version, agent: r.agent, anonymous: !!r.anonymous, file: r.file, lines: r.lines, action: r.action, op: r.op || "", note: r.note, turn: r.turn || "", prompt: r.prompt || "", before: r.before, after: r.after, hasBefore: r.before !== undefined, hasAfter: r.after !== undefined, canRollback: canRollback(r) };
            })
          });
          return;
        }
        if (req.method === "POST" && url === "/rollback") {
          var rawRb = await readBody(req);
          var plRb = {};
          try { plRb = JSON.parse(rawRb || "{}"); } catch (eRb) { json(res, 400, { ok: false, error: "bad json" }); return; }
          var recRb = findRecord(String(plRb.ts || ""));
          if (!recRb) { json(res, 404, { ok: false, error: "record not found" }); return; }
          var rr = await applyRollback(recRb);
          json(res, rr.ok ? 200 : 422, rr);
          return;
        }
        if (req.method === "POST" && url === "/done") {
          var rawDn = await readBody(req);
          var plDn = {};
          try { plDn = JSON.parse(rawDn || "{}"); } catch (eDn) { json(res, 400, { ok: false, error: "bad json" }); return; }
          if (plDn.file) finalizePendingFor(String(plDn.file));
          else Object.keys(pendingMap).forEach(function (k) { finalizePendingFor(k); });
          json(res, 200, { ok: true });
          return;
        }
        if (req.method === "POST" && url === "/rollback-turn") {
          var rawRt = await readBody(req);
          var plRt = {};
          try { plRt = JSON.parse(rawRt || "{}"); } catch (eRt) { json(res, 400, { ok: false, error: "bad json" }); return; }
          var rtRes = await applyTurnRollback(String(plRt.turn || ""));
          json(res, rtRes.ok ? 200 : 422, rtRes);
          return;
        }
        json(res, 404, { ok: false, error: "not found" });
      } catch (e) {
        json(res, (e && e.statusCode) || 500, { ok: false, error: String((e && e.message) || e) });
      }
    });
    server.on("error", function (e) {
      output.appendLine("[presence] server error: " + e.code + " " + e.message);
      if (e.code === "EADDRINUSE") {
        status.text = "$(circle-slash) " + t("port " + port + " is already used by another VSCode window", "端口 " + port + " 已被另一个 VSCode 窗口占用");
        status.tooltip = t("Agent Presence binds one port: another window is serving it; set agentPresence.port to use another port in this window", "Agent Presence 只占一个端口：另一个窗口在服务；改 agentPresence.port 可让本窗口用别的端口");
      } else {
        status.text = "$(error) Agent Presence " + t("port " + port + " unavailable", "端口 " + port + " 不可用");
        status.tooltip = t("Change agentPresence.port and reload the window (or close the process holding the port)", "改配置 agentPresence.port 后重载窗口（或关掉占用端口的程序）");
      }
    });
    server.listen(port, "127.0.0.1");
    output.appendLine("[presence] listening http://127.0.0.1:" + port + " (v" + VERSION + ")");
  } catch (e) {
    output.appendLine("[presence] startServer failed: " + e.message);
  }
}

/* ============ 生命周期 ============ */
function activate(ctx) {
  context = ctx;
  loadState();
  output = vscode.window.createOutputChannel("Agent Presence");
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  status.command = "agentPresence.show";
  setStatusIdle();
  status.show();

  viewProvider = new PresenceViewProvider();

  ctx.subscriptions.push(output, status,
    vscode.window.registerWebviewViewProvider("agentPresence.view", viewProvider),
    vscode.workspace.registerTextDocumentContentProvider("agent-presence", { provideTextDocumentContent: function (uri) { return previewStore[uri.toString()] || ""; } }),
    vscode.commands.registerCommand("agentPresence.clear", clearAll),
    vscode.commands.registerCommand("agentPresence.show", gotoLatest),
    vscode.commands.registerCommand("agentPresence.export", function () { exportRecords("json"); }),
    vscode.commands.registerCommand("agentPresence.rollback", cmdRollback),
    { dispose: function () { try { if (persistTimer) { clearTimeout(persistTimer); } persistNow(); } catch (e) {} try { if (server) server.close(); } catch (e) {} try { if (pendingTicker) clearInterval(pendingTicker); } catch (e) {} resetDecos(); } }
  );

  pendingTicker = setInterval(tickPending, 400);
  authToken = ensureAuthToken();
  var port = Math.floor(Number(cfg().get("port", 8793)) || 8793);
  startServer(port);
}
function deactivate() {
  try { persistNow(); } catch (e) {}
  try { if (server) server.close(); } catch (e) {}
}

module.exports = { activate: activate, deactivate: deactivate };
