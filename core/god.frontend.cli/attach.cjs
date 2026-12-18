#!/usr/bin/env node
"use strict";
// attach.cjs — genshin attach <name|sid>：daemon 轻量终端客户端（PROPOSAL 043 阶段 2 第一步）
//
// 用法：
//   genshin attach <name|sid>            attach 该 agent 的 session（需已在 daemon 里 session_create）
//   genshin attach <name|sid> --create   不在 daemon 里则先 session_create 再 attach
//   genshin attach                       list_sessions 列出 daemon 里的 session
//
// 连接 ~/.teyvat/RuntimeCache/daemon.sock → attach sid → get_state/get_messages 打印历史 →
// 订阅 live 事件（message_update 文本流 / tool_execution / message_end）。
// stdin 输入行 = prompt 命令。Ctrl+C 退出客户端（session 留在 daemon 里继续跑）。
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const readline = require("node:readline");

const PAIMON_HOME = process.env.PAIMON_HOME || path.join(os.homedir(), ".teyvat");
const SOCK = path.join(PAIMON_HOME, "RuntimeCache", "daemon.sock");

const argv = process.argv.slice(2);
const createFlag = argv.includes("--create");
const target = argv.find((a) => !a.startsWith("--"));

function resolveAgent(arg) {
  if (!arg) return null;
  try {
    const pl = JSON.parse(fs.readFileSync(path.join(PAIMON_HOME, "MemoryData", "plist.json"), "utf8"));
    const list = Array.isArray(pl) ? pl : (pl.agents || []);
    const hit = list.find((x) => x && (x.id === arg || x.name === arg));
    if (hit) return { sid: hit.id, name: hit.name };
  } catch (e) { console.error("[attach] plist read failed: " + ((e && e.message) || e)); }
  return { sid: arg, name: arg };
}

if (!fs.existsSync(SOCK)) {
  console.error("teyvat daemon 未运行（无 " + SOCK + "）。先跑: genshin daemon start");
  process.exit(1);
}

const conn = net.createConnection(SOCK);
let buf = "";
let seq = 0;
let sid = null;
let name = null;
let attached = false;
let rl = null;
let streamedText = false;

function send(obj) { try { conn.write(JSON.stringify(obj) + "\n"); } catch (e) { console.error("[attach] write failed: " + ((e && e.message) || e)); } }
function req(type, extra) { const id = "a" + (++seq); send(Object.assign({ id, type }, extra || {})); return id; }

function summarizeMessage(m) {
  const role = m.role || "?";
  let s = "";
  const c = m.content;
  if (typeof c === "string") s = c;
  else if (Array.isArray(c)) {
    const parts = [];
    for (const b of c) {
      if (!b) continue;
      if (b.type === "text") parts.push(b.text || "");
      else if (b.type === "toolCall") parts.push("[toolCall " + (b.name || "?") + "]");
      else if (b.type === "toolResult") parts.push("[toolResult " + (b.toolName || "?") + "]");
      else if (b.type === "image") parts.push("[image]");
    }
    s = parts.join(" ");
  }
  s = String(s).replace(/\n/g, " \u21b5 ");
  if (s.length > 400) s = s.slice(0, 400) + " …";
  return role + ": " + s;
}

function printEvents(obj) {
  const et = obj.type;
  if (et === "message_update") {
    const ame = obj.assistantMessageEvent || {};
    if (ame.type === "text_delta" && typeof ame.delta === "string") {
      streamedText = true;
      process.stdout.write(ame.delta);
    } else if (ame.type === "thinking_delta" && typeof ame.delta === "string") {
      streamedText = true;
      process.stdout.write(ame.delta);
    }
    return;
  }
  if (et === "message_start") {
    const r = obj.message && obj.message.role;
    if (r === "assistant") streamedText = false;
    return;
  }
  if (et === "message_end") {
    const m = obj.message || {};
    if (m.role === "assistant") {
      if (streamedText) process.stdout.write("\n");
      const calls = Array.isArray(m.content) ? m.content.filter((b) => b && b.type === "toolCall") : [];
      for (const c of calls) console.log("[toolCall] " + (c.name || "?"));
      streamedText = false;
    } else if (m.role === "toolResult") {
      console.log("[toolResult " + (m.toolName || "?") + "] " + String(JSON.stringify(m.content || "")).slice(0, 200));
    } else if (m.role === "user") {
      console.log("user: " + summarizeMessage(m).slice(7));
    }
    return;
  }
  if (et === "tool_execution_start") { console.log("[tool] " + (obj.toolName || "?") + " start"); return; }
  if (et === "tool_execution_end") { console.log("[tool] " + (obj.toolName || "?") + " end" + (obj.isError ? " (error)" : "")); return; }
}

function onLine(line) {
  let obj;
  try { obj = JSON.parse(line); } catch (e) { console.log("[raw] " + line.slice(0, 200)); return; }
  if (!obj || typeof obj !== "object") return;

  if (obj.type === "attached") {
    attached = true;
    console.log("attached: " + obj.sid + (obj.name ? " (" + obj.name + ")" : "") + " status=" + (obj.status || "?"));
    req("get_state");
    req("get_messages");
    startInput();
    return;
  }
  if (obj.type === "attach_failed") {
    if (createFlag) {
      console.log("session 不在 daemon 里，session_create 中…");
      req("session_create", { sid: sid, name: name });
    } else {
      console.error("attach 失败: " + (obj.error || "no such session") + "（可用 --create 先建 session）");
      process.exit(1);
    }
    return;
  }
  if (obj.type === "session_stopped" || obj.type === "session_exited") { console.log("[session] " + obj.type); return; }
  if (obj.type === "error") { console.error("[error] " + (obj.error || "")); return; }
  if (obj.type === "response") {
    if (obj.command === "list_sessions" && obj.success) { printSessions(obj.data); process.exit(0); }
    if (obj.command === "session_create") {
      if (obj.success) { console.log("session_create ok: " + (obj.data && obj.data.sid)); send({ type: "attach", sid: sid }); }
      else { console.error("session_create 失败: " + (obj.error || "")); process.exit(1); }
      return;
    }
    if (obj.command === "get_state" && obj.success) {
      const d = obj.data || {};
      console.log("state: model=" + (d.model && d.model.id) + " streaming=" + d.isStreaming + " messages=" + d.messageCount + " session=" + (d.sessionId || "?"));
      return;
    }
    if (obj.command === "get_messages" && obj.success) {
      const msgs = (obj.data && obj.data.messages) || [];
      console.log("--- history (" + msgs.length + " messages, last 12) ---");
      for (const m of msgs.slice(-12)) console.log("  " + summarizeMessage(m));
      console.log("--- end history ---");
      return;
    }
    if (obj.command === "prompt") {
      if (!obj.success) console.error("[prompt] failed: " + (obj.error || ""));
      return;
    }
    return;
  }
  if (obj.type === "extension_ui_request") { console.log("[ext-ui] " + obj.method); return; }
  // agent 事件
  if (typeof obj.type === "string") printEvents(obj);
}

function printSessions(data) {
  const ss = (data && data.sessions) || [];
  if (ss.length === 0) { console.log("(daemon 里没有 session)"); return; }
  console.log("sessions (" + ss.length + "):");
  for (const s of ss) console.log("  " + s.sid + "  " + (s.name || "") + "  " + (s.alive ? "alive" : "dead"));
}

conn.setEncoding("utf8");
conn.on("connect", () => {
  if (!target) { req("list_sessions"); return; }
  const a = resolveAgent(target);
  sid = a.sid; name = a.name;
  // 2026-12-18：--create 时直接让 daemon 在 attach 里自动 create（daemon.cjs attach create:true）；不再走 attach_failed 重试
  send(createFlag ? { type: "attach", sid: sid, create: true, name: name } : { type: "attach", sid: sid });
});
conn.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) onLine(line);
  }
});
conn.on("error", (e) => { console.error("[attach] socket error: " + ((e && e.message) || e)); process.exit(1); });
conn.on("close", () => { console.log("[attach] daemon connection closed"); process.exit(0); });

function startInput() {
  if (rl) return;
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "attach> " });
  rl.prompt();
  rl.on("line", (line) => {
    const t = line.trim();
    if (t === "/quit" || t === "/exit") { rl.close(); conn.end(); process.exit(0); }
    if (t) req("prompt", { message: t });
    rl.prompt();
  });
  rl.on("close", () => { console.log("[attach] stdin closed, exiting (session stays in daemon)"); try { conn.end(); } catch (e) { console.error("[attach] " + ((e && e.message) || e)); } process.exit(0); });
}

process.on("SIGINT", () => { console.log("\n[attach] exit (session stays in daemon)"); try { conn.end(); } catch (e) { console.error("[attach] " + ((e && e.message) || e)); } process.exit(0); });
