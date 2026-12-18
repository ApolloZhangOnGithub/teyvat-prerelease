#!/usr/bin/env node
"use strict";
// daemon.cjs — teyvat 中心 daemon 控制面 / 路由层（PROPOSAL 043 阶段 1）
//
// 形态（PROPOSAL 043「阶段 1 设计」）：
//   - 监听 ~/.teyvat/RuntimeCache/daemon.sock（0600，JSONL）
//   - 每个 session = 一个 pi rpc-mode 子进程（阶段 0 socket：PAIMON_RPC_LISTEN=unix://<RuntimeCache>/<sid>/agent.sock）
//   - daemon.sock 协议：
//       握手：{"type":"attach","sid":"..."} / {"type":"subscribe","sid":"..."} → {"type":"attached","sid":"...","name":"...","status":"..."}
//       控制面：list_sessions / session_create{sid?,name?,cwd?} / session_stop{sid}
//       attach 后：客户端命令转发到该 sid 子进程 socket；子进程事件/响应广播给该 sid 的所有订阅连接
//   - 生命周期：genshin daemon start|stop|status（launcher.sh 的 daemon 分支）
//
// 设计取舍：不做「单进程多 session」——teyvat 的 heart 状态 / __genshinPersonId / globalThis.__genshin*
// 都是进程级单例，且一 agent 一进程 = 崩溃隔离。daemon 只做控制面 + 路由。
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");

const PAIMON_HOME = process.env.PAIMON_HOME || path.join(os.homedir(), ".teyvat");
const PAIMON_RUNTIME = process.env.PAIMON_RUNTIME || path.join(os.homedir(), ".local/lib/teyvat/runtime");
const EXT_DIR = process.env.PAIMON_EXT || path.join(os.homedir(), ".local/lib/teyvat/extensions/teyvat");
const RUNTIME_CLI = path.join(PAIMON_RUNTIME, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const RTC = path.join(PAIMON_HOME, "RuntimeCache");
const DAEMON_SOCK = path.join(RTC, "daemon.sock");
const DAEMON_PID = path.join(RTC, "daemon.pid");
const LOG_DIR = path.join(PAIMON_HOME, "LogData", "_daemon");
const LOG_FILE = path.join(LOG_DIR, "daemon.log");

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(RTC, { recursive: true });
const KNOWN_FILE = path.join(RTC, "daemon-sessions.json");

function log(msg) {
  try { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`); } catch (e) { console.error("daemon log write failed: " + ((e && e.message) || e)); }
}

// 2026-12-18：session 列表持久化（daemon 重启后仍知道曾建过哪些 session；进程不自动拉起，按需 attach create）
/** sid -> {sid,name,cwd,createdAt,lastSeenAt} */
const known = new Map();
function loadKnown() {
  try {
    const j = JSON.parse(fs.readFileSync(KNOWN_FILE, "utf8"));
    for (const k of (j.sessions || [])) if (k && k.sid) known.set(k.sid, k);
  } catch (e) { log("known load skipped: " + ((e && e.message) || e)); }
}
function saveKnown() {
  try { fs.writeFileSync(KNOWN_FILE, JSON.stringify({ sessions: [...known.values()] }, null, 0)); } catch (e) { log("known save failed: " + ((e && e.message) || e)); }
}
function rememberKnown(sid, name, cwd) {
  const prev = known.get(sid) || {};
  known.set(sid, { sid, name: name || prev.name || sid, cwd: cwd || prev.cwd || os.homedir(), createdAt: prev.createdAt || Date.now(), lastSeenAt: Date.now() });
  saveKnown();
}
loadKnown();

/** sid -> { sid, name, cwd, sock, child, childConn, conns:Set<net.Socket>, createdAt, status } */
const sessions = new Map();
let forwardSeq = 0;
/** forwardId -> { conn, origId }（多客户端 id 撞车保护：客户端 id 加内部前缀再转发） */
const pendingForward = new Map();

function sockFor(sid) { return path.join(RTC, String(sid), "agent.sock"); }

function sendJson(conn, obj) {
  try { conn.write(JSON.stringify(obj) + "\n"); } catch (e) { log("write to conn failed: " + ((e && e.message) || e)); }
}

function makeLineReader(onLine) {
  let buf = "";
  return (chunk) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try { onLine(line); } catch (e) { log("line handler error: " + ((e && e.stack) || e)); }
    }
  };
}

function resolveName(sid) {
  try {
    const p = path.join(PAIMON_HOME, "IdentityData", sid, "identity.json");
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    if (j && typeof j.name === "string" && j.name) return j.name;
  } catch (e) { log("identity read skipped for " + sid + ": " + ((e && e.message) || e)); }
  return sid;
}

function broadcast(s, line) {
  for (const c of s.conns) {
    try { c.write(line + "\n"); } catch (e) { s.conns.delete(c); log("broadcast write failed: " + ((e && e.message) || e)); }
  }
}

function stopSession(s) {
  sessions.delete(s.sid);
  try { if (s.childConn) s.childConn.end(); } catch (e) { log("childConn end failed: " + ((e && e.message) || e)); }
  try { s.child.kill("SIGTERM"); } catch (e) { log("child SIGTERM failed: " + ((e && e.message) || e)); }
  setTimeout(() => {
    try { if (s.child.exitCode === null) s.child.kill("SIGKILL"); } catch (e) { log("child SIGKILL failed: " + ((e && e.message) || e)); }
  }, 1200);
  for (const c of s.conns) sendJson(c, { type: "session_stopped", sid: s.sid });
  s.conns.clear();
  try { if (fs.existsSync(s.sock)) fs.unlinkSync(s.sock); } catch (e) { log("unlink sock failed: " + ((e && e.message) || e)); }
}

function fromChild(s, line) {
  let obj = null;
  try { obj = JSON.parse(line); } catch (e) { /* 非 JSON 行原样广播 */ }
  if (obj && obj.type === "response" && obj.id !== undefined && pendingForward.has(obj.id)) {
    const p = pendingForward.get(obj.id);
    pendingForward.delete(obj.id);
    obj.id = p.origId;
    sendJson(p.conn, obj);
    return;
  }
  broadcast(s, line);
}

function connectChild(s) {
  const cc = net.createConnection(s.sock);
  cc.setEncoding("utf8");
  s.childConn = cc;
  s.status = "running";
  cc.on("data", makeLineReader((line) => fromChild(s, line)));
  cc.on("error", (e) => { log(`childConn error (${s.sid}): ` + ((e && e.message) || e)); });
  cc.on("close", () => { log(`childConn closed (${s.sid})`); if (sessions.get(s.sid) === s) { s.status = "exited"; for (const c of s.conns) sendJson(c, { type: "session_exited", sid: s.sid }); } });
}

/** 起一个 session 子进程（阶段 0 rpc-mode socket）。返回 Promise<{ok, sid?, error?}> */
function createSession(opts) {
  const o = opts || {};
  const sid = o.sid ? String(o.sid) : (Date.now().toString(16) + Math.floor(Math.random() * 0xffff).toString(16));
  if (sessions.has(sid)) return Promise.resolve({ ok: false, error: "session already exists: " + sid, sid });
  const name = o.name ? String(o.name) : resolveName(sid);
  const cwd = o.cwd ? String(o.cwd) : os.homedir();
  const sock = sockFor(sid);
  try { fs.mkdirSync(path.dirname(sock), { recursive: true }); } catch (e) { log("mkdir sock dir failed: " + ((e && e.message) || e)); }
  try { if (fs.existsSync(sock)) fs.unlinkSync(sock); } catch (e) { log("unlink stale sock failed: " + ((e && e.message) || e)); }

  let fd = null;
  try { fd = fs.openSync(path.join(LOG_DIR, `session-${sid}.log`), "a"); } catch (e) { log("open child log failed: " + ((e && e.message) || e)); }
  const childEnv = Object.assign({}, process.env, {
    PAIMON_HOME,
    PAIMON_RUNTIME,
    PAIMON_EXT: EXT_DIR,
    PAIMON_AGENT_ID: sid,
    PAIMON_AGENT_NAME: name,
    // 2026-12-18（debug-01 review 发现）：daemon 子进程无 TTY（stdio: ignore/fd/fd）→ heart.ts 60s 孤儿检测
    // （ps tty="??" → ctx.shutdown）会把它杀掉。设 PAIMON_HEADLESS_DAEMON=1 跳过孤儿检测（headless 守护同款）。
    PAIMON_HEADLESS_DAEMON: "1",
    PAIMON_RPC_LISTEN: "unix://" + sock,
    PI_CODING_AGENT_SESSION_DIR: path.join(PAIMON_HOME, "sessions"),
  });
  const args = [RUNTIME_CLI, "-ne", "-e", path.join(EXT_DIR, "index.ts"), "--mode", "rpc", "--session-dir", path.join(PAIMON_HOME, "SessionData", sid)];
  let child;
  try {
    child = spawn(process.execPath, args, { env: childEnv, cwd, stdio: ["ignore", fd || "ignore", fd || "ignore"] });
  } catch (e) {
    if (fd) { try { fs.closeSync(fd); } catch (e2) { log("close fd failed: " + ((e2 && e2.message) || e2)); } }
    return Promise.resolve({ ok: false, error: "spawn failed: " + ((e && e.message) || e) });
  }
  if (fd) { try { fs.closeSync(fd); } catch (e) { log("close fd failed: " + ((e && e.message) || e)); } }

  const s = { sid, name, cwd, sock, child, childConn: null, conns: new Set(), createdAt: Date.now(), status: "starting", lastNonce: (() => { try { return fs.readFileSync(path.join(PAIMON_HOME, "RuntimeCache", sid, "wake-restart"), "utf8").trim(); } catch (e) { return ""; } })() };
  sessions.set(sid, s);
  rememberKnown(sid, name, cwd);
  log(`session_create ${sid} (${name}) pid=${child.pid}`);

  child.on("exit", (code, sig) => {
    log(`session ${sid} child exit code=${code} signal=${sig}`);
    if (sessions.get(sid) === s) {
      // 2026-12-18：daemon session 下 full-reboot（executes.ts 写 wake-restart nonce + exit）——
      // launcher 不在场，nonce 无人消费 → 这里检测 nonce 变了就 respawn 子进程（保留已 attach 的 conns）
      let curNonce = "";
      try { curNonce = fs.readFileSync(path.join(PAIMON_HOME, "RuntimeCache", sid, "wake-restart"), "utf8").trim(); } catch (e) { /* 无 */ }
      if (curNonce && curNonce !== s.lastNonce) {
        log(`session ${sid} wake-restart nonce → respawn (${curNonce})`);
        const oldConns = s.conns;
        sessions.delete(sid);
        createSession({ sid, name: s.name, cwd: s.cwd }).then((r) => {
          if (!r.ok) { log(`session ${sid} respawn failed: ${r.error}`); return; }
          const ns = sessions.get(sid);
          if (ns) { for (const c of oldConns) ns.conns.add(c); }
          log(`session ${sid} respawned pid=${ns && ns.child && ns.child.pid}`);
        });
        return;
      }
      s.status = "exited";
      for (const c of s.conns) sendJson(c, { type: "session_exited", sid, code, signal: sig });
    }
  });
  child.on("error", (e) => log(`session ${sid} child error: ` + ((e && e.message) || e)));

  // 等子进程 socket 出来（最多 20s）→ 连上
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (child.exitCode !== null) {
        clearInterval(timer);
        sessions.delete(sid);
        resolve({ ok: false, error: "child exited early (code " + child.exitCode + ")" });
        return;
      }
      if (fs.existsSync(sock)) {
        clearInterval(timer);
        connectChild(s);
        resolve({ ok: true, sid });
        return;
      }
      if (Date.now() - t0 > 20000) {
        clearInterval(timer);
        sessions.delete(sid);
        try { child.kill("SIGKILL"); } catch (e) { log("kill timeout child failed: " + ((e && e.message) || e)); }
        resolve({ ok: false, error: "timeout waiting for child socket " + sock });
      }
    }, 100);
  });
}

async function handleClientMessage(conn, line, st) {
  let msg;
  try { msg = JSON.parse(line); } catch (e) { sendJson(conn, { type: "error", error: "invalid JSON" }); return; }
  if (!msg || typeof msg !== "object") { sendJson(conn, { type: "error", error: "invalid message" }); return; }
  const type = msg.type;

  if (type === "attach" || type === "subscribe") {
    const sid = String(msg.sid || "");
    let s = sessions.get(sid);
    // 2026-12-18：旧 session（exited）还在 map 里 → attach create:true 时先删掉重建
    // （否则 attach 到死 session：命令全报 session not running，又因为 sessions.has(sid) 挡住了 createSession）
    if (s && s.status !== "running" && msg.create) {
      log(`attach: session ${sid} status=${s.status} → recreate (create:true)`);
      sessions.delete(sid);
      s = undefined;
    }
    // 2026-12-18：attach 可直接带 create:true —— session 不在时先 session_create 再 attach（客户端一条命令搞定）
    if (!s && msg.create) {
      const k = known.get(sid);
      const r = await createSession({ sid, name: msg.name || (k && k.name) || undefined, cwd: msg.cwd || (k && k.cwd) || undefined });
      if (!r.ok) { sendJson(conn, { type: "attach_failed", sid, error: r.error }); return; }
      s = sessions.get(sid);
    }
    if (!s) { sendJson(conn, { type: "attach_failed", sid, error: "no such session" }); return; }
    st.sid = sid;
    s.conns.add(conn);
    sendJson(conn, { type: "attached", sid, name: s.name, status: s.status });
    return;
  }
  if (type === "list_sessions") {
    const data = {
      sessions: [...sessions.values()].map((s) => ({ sid: s.sid, name: s.name, alive: s.status === "running", createdAt: s.createdAt, cwd: s.cwd })),
      // 2026-12-18：持久化记录里「当前没在跑」的 session（daemon 重启后仍可见；attach 带 create:true 可再拉起）
      known: [...known.values()].filter((k) => !sessions.has(k.sid)).map((k) => ({ sid: k.sid, name: k.name, cwd: k.cwd, createdAt: k.createdAt, lastSeenAt: k.lastSeenAt })),
    };
    sendJson(conn, { id: msg.id, type: "response", command: "list_sessions", success: true, data });
    return;
  }
  if (type === "session_create") {
    const r = await createSession({ sid: msg.sid, name: msg.name, cwd: msg.cwd });
    if (r.ok) sendJson(conn, { id: msg.id, type: "response", command: "session_create", success: true, data: { sid: r.sid } });
    else sendJson(conn, { id: msg.id, type: "response", command: "session_create", success: false, error: r.error });
    return;
  }
  if (type === "session_stop") {
    const sid = String(msg.sid || "");
    const s = sessions.get(sid);
    if (!s) { sendJson(conn, { id: msg.id, type: "response", command: "session_stop", success: false, error: "no such session" }); return; }
    stopSession(s);
    sendJson(conn, { id: msg.id, type: "response", command: "session_stop", success: true, data: {} });
    return;
  }
  if (type === "ping") { sendJson(conn, { type: "pong" }); return; }

  // 其余命令：转发给 attach 的 session 子进程
  if (!st.sid) { sendJson(conn, { type: "error", error: "not attached (send {type:'attach',sid} first)" }); return; }
  const s = sessions.get(st.sid);
  if (!s || !s.childConn) { sendJson(conn, { type: "error", error: "session not running" }); return; }
  let out = line;
  try {
    const obj = JSON.parse(line);
    if (obj && obj.id !== undefined) {
      const fid = "fwd-" + (++forwardSeq);
      pendingForward.set(fid, { conn, origId: obj.id });
      obj.id = fid;
      out = JSON.stringify(obj);
    }
  } catch (e) { log("forward parse fail: " + ((e && e.message) || e)); }
  try { s.childConn.write(out + "\n"); } catch (e) { log("forward write failed: " + ((e && e.message) || e)); }
}

const server = net.createServer((conn) => {
  conn.setEncoding("utf8");
  const st = { sid: null };
  conn.on("data", makeLineReader((line) => { void handleClientMessage(conn, line, st); }));
  conn.on("close", () => { if (st.sid) { const s = sessions.get(st.sid); if (s) s.conns.delete(conn); } });
  conn.on("error", (e) => log("conn error: " + ((e && e.message) || e)));
});

function cleanup() {
  for (const s of sessions.values()) { try { s.child.kill("SIGTERM"); } catch (e) { log("cleanup kill failed: " + ((e && e.message) || e)); } }
  try { server.close(); } catch (e) { log("server close failed: " + ((e && e.message) || e)); }
  try { if (fs.existsSync(DAEMON_SOCK)) fs.unlinkSync(DAEMON_SOCK); } catch (e) { log("cleanup unlink sock failed: " + ((e && e.message) || e)); }
  try { if (fs.existsSync(DAEMON_PID)) fs.unlinkSync(DAEMON_PID); } catch (e) { log("cleanup unlink pid failed: " + ((e && e.message) || e)); }
}

process.on("SIGTERM", () => { log("daemon SIGTERM → cleanup"); cleanup(); process.exit(0); });
process.on("SIGINT", () => { log("daemon SIGINT → cleanup"); cleanup(); process.exit(0); });

try { if (fs.existsSync(DAEMON_SOCK)) fs.unlinkSync(DAEMON_SOCK); } catch (e) { log("unlink old sock failed: " + ((e && e.message) || e)); }

server.listen(DAEMON_SOCK, () => {
  try { fs.chmodSync(DAEMON_SOCK, 0o600); } catch (e) { log("chmod sock failed: " + ((e && e.message) || e)); }
  try { fs.writeFileSync(DAEMON_PID, String(process.pid)); } catch (e) { log("write pid failed: " + ((e && e.message) || e)); }
  log("daemon listening on " + DAEMON_SOCK + " pid=" + process.pid);
});
server.on("error", (e) => { log("daemon server error: " + ((e && e.message) || e)); process.exit(1); });
