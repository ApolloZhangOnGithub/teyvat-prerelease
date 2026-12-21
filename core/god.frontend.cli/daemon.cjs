#!/usr/bin/env node
"use strict";
// daemon.cjs — teyvat 中心 daemon 控制面 / 路由层（PROPOSAL 043 + PROPOSAL 044 Stage A）
//
// 形态：
//   - 监听 ~/.teyvat/RuntimeCache/daemon.sock（0600，JSONL）
//   - 每个 session = 一个 pi rpc-mode 子进程（PAIMON_RPC_LISTEN=unix://<RuntimeCache>/<sid>/agent.sock）
//   - daemon.sock 协议：
//       握手：{"type":"attach","sid":"...","create"?:true} / {"type":"subscribe","sid":"..."} / {"type":"detach"}
//       控制面：list_sessions / session_create{sid?,name?,cwd?} / session_stop{sid} / session_restart{sid} / ping
//       attach 后：客户端命令转发到该 sid 子进程 socket；子进程事件/响应广播给该 sid 的所有订阅连接
//   - 生命周期：genshin daemon start|stop|status（launcher.sh 的 daemon 分支）
//
// 2026-12-18 PROPOSAL 044 Stage A 加固：
//   - 共享 runtime-env.cjs 注入 env-keys.sh / DEEPSEEK_API_KEY / PAIMON_CURRENT_VERSION
//   - 与 launcher.sh 协同 RuntimeCache/<sid>/main.lock + main.pid 防双开
//   - 子进程 stdout 置 ignore，仅 stderr 落盘并 16MB 轮转（防 ISSUE 239 二次增长）
//   - 断连/退出清理 pendingForward & sessions，重 attach 自动解除旧 sid 订阅
//   - 支持 wake-restart nonce（.15）与约定退出码 42（full-reboot）无感重启并广播 session_restarting/session_ready
//   - connectChild 瞬态重试 + 启动前活 daemon 检测 + umask(0o077) 消除 0755→0600 窗口 + 16MB 行缓冲上限
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { buildRuntimeEnv } = require("./runtime-env.cjs");

const PAIMON_HOME = process.env.PAIMON_HOME || path.join(os.homedir(), ".teyvat");
const PAIMON_RUNTIME = process.env.PAIMON_RUNTIME || path.join(os.homedir(), ".local/lib/teyvat/runtime");
const EXT_DIR = process.env.PAIMON_EXT || path.join(os.homedir(), ".local/lib/teyvat/extensions/teyvat");
const RUNTIME_CLI = path.join(PAIMON_RUNTIME, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const RTC = path.join(PAIMON_HOME, "RuntimeCache");
const DAEMON_SOCK = path.join(RTC, "daemon.sock");
const DAEMON_PID = path.join(RTC, "daemon.pid");
const LOG_DIR = path.join(PAIMON_HOME, "LogData", "_daemon");
const LOG_FILE = path.join(LOG_DIR, "daemon.log");
const KNOWN_FILE = path.join(RTC, "daemon-sessions.json");

const MAX_LOG_BYTES = 16 * 1024 * 1024;
// 2026-12-21（debug-01，ISSUE 294）：16MB 太小——get_messages 返回全量 session（带 67 张图 → 20MB+）被丢 →
// attach TUI 等 get_messages 15s 超时/空白（daemon.log 里 child line overflow）。抬到 128MB。
const MAX_LINE_BYTES = 128 * 1024 * 1024;
const EXIT_FULL_REBOOT = 42;
const SID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(RTC, { recursive: true });

function rotateLogIfBig(filePath, maxBytes = MAX_LOG_BYTES) {
  try {
    const st = fs.statSync(filePath);
    if (st.size > maxBytes) {
      fs.renameSync(filePath, filePath + ".1");
    }
  } catch (e) {
    /* 日志不存在或轮转失败忽略 */
  }
}

rotateLogIfBig(LOG_FILE);

function log(msg) {
  try {
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (e) {
    console.error("daemon log write failed: " + ((e && e.message) || e));
  }
}

function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function isValidSid(sid) {
  return typeof sid === "string" && SID_RE.test(sid) && !sid.includes("..");
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

// ── session 列表持久化 ──────────────────────────────────────────────────────
/** sid -> {sid,name,cwd,createdAt,lastSeenAt} */
const known = new Map();
function loadKnown() {
  try {
    const j = JSON.parse(fs.readFileSync(KNOWN_FILE, "utf8"));
    for (const k of (j.sessions || [])) if (k && k.sid) known.set(k.sid, k);
  } catch (e) {
    if (!e || e.code !== "ENOENT") log("known load skipped: " + ((e && e.message) || e));
  }
}
function saveKnown() {
  try {
    writeFileAtomic(KNOWN_FILE, JSON.stringify({ sessions: [...known.values()] }, null, 0));
  } catch (e) {
    log("known save failed: " + ((e && e.message) || e));
  }
}
function rememberKnown(sid, name, cwd) {
  const prev = known.get(sid) || {};
  known.set(sid, {
    sid,
    name: name || prev.name || sid,
    cwd: cwd || prev.cwd || os.homedir(),
    createdAt: prev.createdAt || Date.now(),
    lastSeenAt: Date.now(),
  });
  saveKnown();
}
loadKnown();

/** sid -> { sid, name, cwd, sock, child, childConn, conns:Set<net.Socket>, createdAt, status, lastNonce, restarting } */
const sessions = new Map();
let forwardSeq = 0;
/** forwardId -> { conn, origId, sid } */
const pendingForward = new Map();

function sockFor(sid) { return path.join(RTC, String(sid), "agent.sock"); }
function lockDirFor(sid) { return path.join(RTC, String(sid), "main.lock"); }
function pidFileFor(sid) { return path.join(RTC, String(sid), "main.pid"); }

function readStandaloneLockPid(sid) {
  try {
    const p = parseInt(fs.readFileSync(pidFileFor(sid), "utf8").trim(), 10);
    return Number.isInteger(p) && p > 1 ? p : null;
  } catch (e) {
    return null;
  }
}

function claimRuntimeLock(sid, childPid) {
  try {
    fs.mkdirSync(path.join(RTC, String(sid)), { recursive: true });
    try { fs.mkdirSync(lockDirFor(sid)); } catch (e) { /* 目录锁已存在 */ }
    writeFileAtomic(pidFileFor(sid), String(childPid) + "\n");
  } catch (e) {
    log(`claimRuntimeLock(${sid}) failed: ` + ((e && e.message) || e));
  }
}

function releaseRuntimeLockIfOwned(sid, childPid) {
  try {
    const cur = readStandaloneLockPid(sid);
    if (cur !== null && cur !== childPid) return;
    try { fs.unlinkSync(pidFileFor(sid)); } catch (e) { /* 已删除 */ }
    try { fs.rmSync(lockDirFor(sid), { recursive: true, force: true }); } catch (e) { /* 已删除 */ }
  } catch (e) {
    log(`releaseRuntimeLock(${sid}) failed: ` + ((e && e.message) || e));
  }
}

function sendJson(conn, obj) {
  try {
    if (conn && !conn.destroyed) conn.write(JSON.stringify(obj) + "\n");
  } catch (e) {
    log("write to conn failed: " + ((e && e.message) || e));
  }
}

function makeLineReader(onLine, onOverflow) {
  let buf = "";
  let skipUntilNl = false; // 2026-12-21（ISSUE 294）：超长行进入「丢到下一换行」态——原来 buf="" 会把同一行的剩余片段当成新行
  return (chunk) => {
    buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const rawLine = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (skipUntilNl) { skipUntilNl = false; continue; } // 这条是超长行的尾巴 → 丢
      if (rawLine.length > MAX_LINE_BYTES) { if (onOverflow) onOverflow(); continue; }
      const line = rawLine.trim();
      if (!line) continue;
      try {
        onLine(line);
      } catch (e) {
        log("line handler error: " + ((e && e.stack) || e));
      }
    }
    if (buf.length > MAX_LINE_BYTES) {
      buf = "";
      skipUntilNl = true;
      if (onOverflow) onOverflow();
    }
  };
}

function resolveName(sid) {
  try {
    const p = path.join(PAIMON_HOME, "IdentityData", sid, "identity.json");
    const j = JSON.parse(fs.readFileSync(p, "utf8"));
    if (j && typeof j.name === "string" && j.name) return j.name;
  } catch (e) {
    if (!e || e.code !== "ENOENT") log("identity read skipped for " + sid + ": " + ((e && e.message) || e));
  }
  return sid;
}

function broadcast(s, line) {
  for (const c of s.conns) {
    try {
      if (!c.destroyed) c.write(line + "\n");
      else s.conns.delete(c);
    } catch (e) {
      s.conns.delete(c);
      log("broadcast write failed: " + ((e && e.message) || e));
    }
  }
}

function purgePendingForConn(conn) {
  for (const [fid, entry] of pendingForward) {
    if (entry.conn === conn) pendingForward.delete(fid);
  }
}

function purgePendingForSid(sid, reason) {
  for (const [fid, entry] of pendingForward) {
    if (entry.sid === sid) {
      pendingForward.delete(fid);
      sendJson(entry.conn, { id: entry.origId, type: "response", command: "forwarded", success: false, error: reason || "session closed" });
    }
  }
}

function detachConnFromCurrent(conn, st) {
  if (!st.sid) return null;
  const prevSid = st.sid;
  const prev = sessions.get(prevSid);
  if (prev) prev.conns.delete(conn);
  st.sid = null;
  return prevSid;
}

function stopSession(s, opts) {
  const silent = !!(opts && opts.silent);
  sessions.delete(s.sid);
  purgePendingForSid(s.sid, "session stopped");
  try { if (s.childConn) s.childConn.end(); } catch (e) { log("childConn end failed: " + ((e && e.message) || e)); }
  const childPid = s.child && s.child.pid;
  try { s.child.kill("SIGTERM"); } catch (e) { log("child SIGTERM failed: " + ((e && e.message) || e)); }
  const killTimer = setTimeout(() => {
    try { if (s.child.exitCode === null) s.child.kill("SIGKILL"); } catch (e) { log("child SIGKILL failed: " + ((e && e.message) || e)); }
  }, 1500);
  if (killTimer.unref) killTimer.unref();
  if (!silent) {
    for (const c of s.conns) sendJson(c, { type: "session_stopped", sid: s.sid });
    s.conns.clear();
  }
  if (childPid) releaseRuntimeLockIfOwned(s.sid, childPid);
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

/** 连接子进程 Unix socket，支持瞬态 ENOENT/ECONNREFUSED 重试，connect 成功后才置 running */
function connectChild(s, attempt = 0) {
  return new Promise((resolve) => {
    const cc = net.createConnection(s.sock);
    cc.setEncoding("utf8");
    let settled = false;
    cc.once("connect", () => {
      if (settled) return;
      settled = true;
      s.childConn = cc;
      s.status = "running";
      cc.on("data", makeLineReader((line) => fromChild(s, line), () => log(`child line overflow (${s.sid})`)));
      cc.on("error", (e) => { log(`childConn error (${s.sid}): ` + ((e && e.message) || e)); });
      cc.on("close", () => {
        log(`childConn closed (${s.sid})`);
        if (sessions.get(s.sid) === s && !s.restarting) {
          s.status = "exited";
          // 2026-12-21（ISSUE 295）：adopted（daemon 重启后接管的老 worker，child=null）退出没有 child.on("exit") 事件 →
          // 用 wake-restart nonce 判是不是 full-reboot；是就 respawn
          if (s.adopted) {
            let curNonce = "";
            try { curNonce = fs.readFileSync(path.join(RTC, s.sid, "wake-restart"), "utf8").trim(); } catch (e) { /* no nonce */ }
            if (curNonce && curNonce !== s.lastNonce) {
              log(`adopted session ${s.sid} full-reboot (nonce=${curNonce}) → respawn`);
              respawnSession(s, "wake-restart:" + curNonce);
            } else {
              sessions.delete(s.sid);
              try { if (fs.existsSync(s.sock)) fs.unlinkSync(s.sock); } catch (e) { /* sock 已删 */ }
            }
          }
        }
      });
      resolve(true);
    });
    cc.once("error", (e) => {
      if (settled) return;
      settled = true;
      try { cc.destroy(); } catch (e2) { /* ignore */ }
      if (attempt < 15 && s.child && s.child.exitCode === null) {
        setTimeout(() => { connectChild(s, attempt + 1).then(resolve); }, 60);
      } else {
        log(`connectChild(${s.sid}) failed after ${attempt + 1} attempts: ` + ((e && e.message) || e));
        resolve(false);
      }
    });
  });
}

function respawnSession(s, reason) {
  const sid = s.sid;
  s.restarting = true;
  const oldConns = new Set(s.conns);
  for (const c of oldConns) sendJson(c, { type: "session_restarting", sid, reason: reason || "reboot" });
  purgePendingForSid(sid, "session restarting");
  sessions.delete(sid);
  if (s.child && s.child.pid) releaseRuntimeLockIfOwned(sid, s.child.pid);
  try { if (fs.existsSync(s.sock)) fs.unlinkSync(s.sock); } catch (e) { /* stale sock */ }
  createSession({ sid, name: s.name, cwd: s.cwd, skipLockCheck: true }).then((r) => {
    if (!r.ok) {
      log(`session ${sid} respawn failed: ${r.error}`);
      for (const c of oldConns) sendJson(c, { type: "session_exited", sid, error: r.error });
      return;
    }
    const ns = sessions.get(sid);
    if (ns) {
      for (const c of oldConns) {
        if (!c.destroyed) {
          ns.conns.add(c);
          sendJson(c, { type: "session_ready", sid, name: ns.name, pid: ns.child && ns.child.pid, status: ns.status });
        }
      }
    }
    log(`session ${sid} respawned pid=${ns && ns.child && ns.child.pid}`);
  });
}

/** 起一个 session 子进程（rpc-mode socket）。返回 Promise<{ok, sid?, pid?, error?}> */
function createSession(opts) {
  const o = opts || {};
  const sid = o.sid ? String(o.sid) : (Date.now().toString(16) + Math.floor(Math.random() * 0xffff).toString(16));
  if (!isValidSid(sid)) {
    return Promise.resolve({ ok: false, error: "invalid sid: " + sid });
  }
  const existing = sessions.get(sid);
  if (existing && existing.status === "running" && existing.child && existing.child.exitCode === null) {
    return Promise.resolve({ ok: false, error: "session already exists: " + sid, sid });
  }
  if (existing) {
    sessions.delete(sid);
  }

  // 防与旧 launcher 双开：若 RuntimeCache/<sid>/main.pid 被非本 daemon 的活进程持有，拒绝双开
  if (!o.skipLockCheck) {
    const lockPid = readStandaloneLockPid(sid);
    if (lockPid && pidAlive(lockPid)) {
      return Promise.resolve({ ok: false, error: `agent ${sid} is already running outside daemon (PID ${lockPid})`, sid });
    }
  }

  const name = o.name ? String(o.name) : resolveName(sid);
  const cwd = o.cwd ? String(o.cwd) : os.homedir();
  const sock = sockFor(sid);
  try { fs.mkdirSync(path.dirname(sock), { recursive: true }); } catch (e) { log("mkdir sock dir failed: " + ((e && e.message) || e)); }
  try { if (fs.existsSync(sock)) fs.unlinkSync(sock); } catch (e) { log("unlink stale sock failed: " + ((e && e.message) || e)); }

  const childLogPath = path.join(LOG_DIR, `session-${sid}.log`);
  rotateLogIfBig(childLogPath);
  let stderrFd = null;
  try { stderrFd = fs.openSync(childLogPath, "a"); } catch (e) { log("open child log failed: " + ((e && e.message) || e)); }

  // 统一环境变量：env-keys.sh + models.json DEEPSEEK_API_KEY + version.json PAIMON_CURRENT_VERSION
  const childEnv = Object.assign(buildRuntimeEnv(process.env, PAIMON_HOME), {
    PAIMON_RUNTIME,
    PAIMON_EXT: EXT_DIR,
    PAIMON_AGENT_ID: sid,
    PAIMON_AGENT_NAME: name,
    // daemon 子进程无 TTY → heart.ts 60s 孤儿检测需跳过
    PAIMON_HEADLESS_DAEMON: "1",
    PAIMON_RPC_LISTEN: "unix://" + sock,
    PI_CODING_AGENT_SESSION_DIR: path.join(PAIMON_HOME, "sessions"),
  });
  const args = [RUNTIME_CLI, "-ne", "-e", path.join(EXT_DIR, "index.ts"), "--mode", "rpc", "--session-dir", path.join(PAIMON_HOME, "SessionData", sid)];
  let child;
  try {
    // 2026-12-18 PROPOSAL 044 Stage A：stdout 置 ignore（事件走 agent.sock，不写日志防 ISSUE 239），仅 stderr 落盘
    child = spawn(process.execPath, args, { env: childEnv, cwd, stdio: ["ignore", "ignore", stderrFd || "ignore"] });
  } catch (e) {
    if (stderrFd) { try { fs.closeSync(stderrFd); } catch (e2) { log("close fd failed: " + ((e2 && e2.message) || e2)); } }
    return Promise.resolve({ ok: false, error: "spawn failed: " + ((e && e.message) || e) });
  }
  if (stderrFd) { try { fs.closeSync(stderrFd); } catch (e) { log("close fd failed: " + ((e && e.message) || e)); } }

  claimRuntimeLock(sid, child.pid);

  const s = {
    sid,
    name,
    cwd,
    sock,
    child,
    childConn: null,
    conns: new Set(),
    createdAt: Date.now(),
    status: "starting",
    restarting: false,
    lastNonce: (() => {
      try { return fs.readFileSync(path.join(RTC, sid, "wake-restart"), "utf8").trim(); } catch (e) { return ""; }
    })(),
  };
  sessions.set(sid, s);
  rememberKnown(sid, name, cwd);
  log(`session_create ${sid} (${name}) pid=${child.pid}`);

  child.on("exit", (code, sig) => {
    log(`session ${sid} child exit code=${code} signal=${sig}`);
    if (sessions.get(sid) === s) {
      // full-reboot 两条通道：① wake-restart nonce 变更（.15）；② 约定退出码 42（PROPOSAL 044）
      let curNonce = "";
      try { curNonce = fs.readFileSync(path.join(RTC, sid, "wake-restart"), "utf8").trim(); } catch (e) { /* 无 nonce */ }
      if ((curNonce && curNonce !== s.lastNonce) || code === EXIT_FULL_REBOOT) {
        log(`session ${sid} full-reboot trigger (nonce=${curNonce || "-"}, code=${code}) → respawn`);
        respawnSession(s, curNonce ? `wake-restart:${curNonce}` : "exit-42");
        return;
      }
      // 正常退出：彻底清理 sessions Map、pendingForward、锁和 sock（不留僵尸条目）
      s.status = "exited";
      sessions.delete(sid);
      purgePendingForSid(sid, `session exited (code=${code}, signal=${sig})`);
      releaseRuntimeLockIfOwned(sid, child.pid);
      try { if (fs.existsSync(s.sock)) fs.unlinkSync(s.sock); } catch (e) { /* sock 已删 */ }
      for (const c of s.conns) sendJson(c, { type: "session_exited", sid, code, signal: sig });
      s.conns.clear();
    } else {
      releaseRuntimeLockIfOwned(sid, child.pid);
    }
  });
  child.on("error", (e) => log(`session ${sid} child error: ` + ((e && e.message) || e)));

  // 等子进程 socket 出来（最多 20s）→ connectChild 验证连通后 resolve
  return new Promise((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (child.exitCode !== null) {
        clearInterval(timer);
        if (sessions.get(sid) === s) sessions.delete(sid);
        releaseRuntimeLockIfOwned(sid, child.pid);
        resolve({ ok: false, error: "child exited early (code " + child.exitCode + ")" });
        return;
      }
      if (fs.existsSync(sock)) {
        clearInterval(timer);
        connectChild(s).then((connected) => {
          if (connected) {
            resolve({ ok: true, sid, pid: child.pid });
          } else {
            if (sessions.get(sid) === s) stopSession(s, { silent: true });
            resolve({ ok: false, error: "failed to connect to child socket " + sock });
          }
        });
        return;
      }
      if (Date.now() - t0 > 20000) {
        clearInterval(timer);
        if (sessions.get(sid) === s) sessions.delete(sid);
        releaseRuntimeLockIfOwned(sid, child.pid);
        try { child.kill("SIGKILL"); } catch (e) { log("kill timeout child failed: " + ((e && e.message) || e)); }
        resolve({ ok: false, error: "timeout waiting for child socket " + sock });
      }
    }, 80);
  });
}

async function handleClientMessage(conn, line, st) {
  let msg;
  try { msg = JSON.parse(line); } catch (e) { sendJson(conn, { type: "error", error: "invalid JSON" }); return; }
  if (!msg || typeof msg !== "object") { sendJson(conn, { type: "error", error: "invalid message" }); return; }
  const type = msg.type;

  if (type === "attach" || type === "subscribe") {
    const sid = String(msg.sid || "");
    if (!isValidSid(sid)) {
      sendJson(conn, { type: "attach_failed", sid, error: "invalid sid" });
      return;
    }
    let s = sessions.get(sid);
    if (s && s.status !== "running" && msg.create) {
      log(`attach: session ${sid} status=${s.status} → recreate (create:true)`);
      sessions.delete(sid);
      s = undefined;
    }
    if (!s && msg.create) {
      const k = known.get(sid);
      const r = await createSession({ sid, name: msg.name || (k && k.name) || undefined, cwd: msg.cwd || (k && k.cwd) || undefined });
      if (!r.ok) { sendJson(conn, { type: "attach_failed", sid, error: r.error }); return; }
      s = sessions.get(sid);
    }
    if (!s) { sendJson(conn, { type: "attach_failed", sid, error: "no such session" }); return; }
    // 切换 sid 时先从旧 session 退订，避免跨会话事件泄漏
    if (st.sid && st.sid !== sid) detachConnFromCurrent(conn, st);
    st.sid = sid;
    s.conns.add(conn);
    sendJson(conn, { type: "attached", sid, name: s.name, status: s.status, pid: s.child && s.child.pid });
    return;
  }
  if (type === "detach") {
    const prevSid = detachConnFromCurrent(conn, st);
    sendJson(conn, { id: msg.id, type: "detached", sid: prevSid });
    return;
  }
  if (type === "list_sessions") {
    const data = {
      sessions: [...sessions.values()].map((s) => ({
        sid: s.sid,
        name: s.name,
        pid: s.child && s.child.pid,
        alive: s.status === "running",
        status: s.status,
        clients: s.conns.size,
        createdAt: s.createdAt,
        cwd: s.cwd,
      })),
      known: [...known.values()]
        .filter((k) => !sessions.has(k.sid))
        .map((k) => ({ sid: k.sid, name: k.name, cwd: k.cwd, createdAt: k.createdAt, lastSeenAt: k.lastSeenAt })),
    };
    sendJson(conn, { id: msg.id, type: "response", command: "list_sessions", success: true, data });
    return;
  }
  if (type === "session_create") {
    const r = await createSession({ sid: msg.sid, name: msg.name, cwd: msg.cwd });
    if (r.ok) sendJson(conn, { id: msg.id, type: "response", command: "session_create", success: true, data: { sid: r.sid, pid: r.pid } });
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
  if (type === "session_restart") {
    const sid = String(msg.sid || st.sid || "");
    const s = sessions.get(sid);
    if (!s) { sendJson(conn, { id: msg.id, type: "response", command: "session_restart", success: false, error: "no such session" }); return; }
    const oldConns = new Set(s.conns);
    s.restarting = true;
    stopSession(s, { silent: true });
    for (const c of oldConns) sendJson(c, { type: "session_restarting", sid, reason: msg.reason || "manual" });
    const r = await createSession({ sid, name: s.name, cwd: s.cwd, skipLockCheck: true });
    if (r.ok) {
      const ns = sessions.get(sid);
      if (ns) {
        for (const c of oldConns) {
          if (!c.destroyed) {
            ns.conns.add(c);
            sendJson(c, { type: "session_ready", sid, name: ns.name, pid: ns.child && ns.child.pid, status: ns.status });
          }
        }
      }
      sendJson(conn, { id: msg.id, type: "response", command: "session_restart", success: true, data: { sid, pid: r.pid } });
    } else {
      sendJson(conn, { id: msg.id, type: "response", command: "session_restart", success: false, error: r.error });
    }
    return;
  }
  if (type === "ping") {
    const pong = { type: "pong", pid: process.pid };
    if (msg.id !== undefined) pong.id = msg.id;
    sendJson(conn, pong);
    return;
  }
  if (type === "daemon_restart") {
    // 2026-12-21（ISSUE 295）：平滑重启 —— 保留 worker（不 stopSession），spawn 一个 detached successor 接管
    sendJson(conn, { id: msg.id, type: "response", command: "daemon_restart", success: true, data: { pid: process.pid } });
    setTimeout(() => doDaemonRestart("client request"), 80);
    return;
  }

  // 其余命令：转发给 attach 的 session 子进程
  if (!st.sid) { sendJson(conn, { type: "error", error: "not attached (send {type:'attach',sid} first)" }); return; }
  const s = sessions.get(st.sid);
  if (!s || !s.childConn) { sendJson(conn, { type: "error", error: "session not running" }); return; }
  let out = line;
  try {
    const obj = JSON.parse(line);
    if (obj && obj.id !== undefined && obj.type !== "extension_ui_response") {
      const fid = "fwd-" + (++forwardSeq);
      pendingForward.set(fid, { conn, origId: obj.id, sid: st.sid });
      obj.id = fid;
      out = JSON.stringify(obj);
    }
  } catch (e) {
    log("forward parse fail: " + ((e && e.message) || e));
  }
  try {
    s.childConn.write(out + "\n");
  } catch (e) {
    log("forward write failed: " + ((e && e.message) || e));
  }
}

const server = net.createServer((conn) => {
  conn.setEncoding("utf8");
  const st = { sid: null };
  conn.on("data", makeLineReader(
    (line) => { void handleClientMessage(conn, line, st); },
    () => { sendJson(conn, { type: "error", error: "line too large" }); conn.destroy(); }
  ));
  conn.on("close", () => {
    detachConnFromCurrent(conn, st);
    purgePendingForConn(conn);
  });
  conn.on("error", (e) => log("conn error: " + ((e && e.message) || e)));
});

function cleanup(opts) {
  const keepWorkers = !!(opts && opts.keepWorkers);
  if (!keepWorkers) {
    for (const s of [...sessions.values()]) {
      try { stopSession(s); } catch (e) { log("cleanup stop failed: " + ((e && e.message) || e)); }
    }
  } else {
    log("cleanup: keep workers alive (restart) — " + sessions.size + " session(s)");
  }
  try { server.close(); } catch (e) { log("server close failed: " + ((e && e.message) || e)); }
  try { if (fs.existsSync(DAEMON_SOCK)) fs.unlinkSync(DAEMON_SOCK); } catch (e) { log("cleanup unlink sock failed: " + ((e && e.message) || e)); }
  try {
    const curPid = parseInt(fs.readFileSync(DAEMON_PID, "utf8").trim(), 10);
    if (curPid === process.pid) fs.unlinkSync(DAEMON_PID);
  } catch (e) { /* pid 已删或不属于自己 */ }
}

/** 2026-12-21（ISSUE 295）：平滑重启 —— spawn 一个 detached successor（等本进程死后接管），worker 不动（worker 本身独立进程） */
function doDaemonRestart(reason) {
  log(`daemon restart (${reason || "manual"}) → spawn successor + keep workers`);
  try {
    const succ = spawn(process.execPath, [__filename, "--successor", String(process.pid)], { detached: true, stdio: "ignore", env: process.env });
    succ.unref();
  } catch (e) { log("spawn successor failed: " + ((e && e.message) || e)); }
  cleanup({ keepWorkers: true });
  process.exit(0);
}

/** 2026-12-21（ISSUE 295）：启动时接管仍在跑的 worker（daemon 重启后 worker 不死，靠 agent.sock 重新接上） */
function adoptRunningWorkers() {
  let adopted = 0;
  for (const k of known.values()) {
    const sid = k.sid;
    if (sessions.has(sid)) continue;
    const sock = sockFor(sid);
    if (!fs.existsSync(sock)) continue;
    let pid = 0;
    try { pid = parseInt(fs.readFileSync(pidFileFor(sid), "utf8").trim(), 10) || 0; } catch (e) { /* no main.pid */ }
    if (!pid || !pidAlive(pid)) continue;
    let lastNonce = "";
    try { lastNonce = fs.readFileSync(path.join(RTC, sid, "wake-restart"), "utf8").trim(); } catch (e) { /* none */ }
    const s = {
      sid,
      name: k.name || resolveName(sid),
      cwd: k.cwd || os.homedir(),
      sock,
      // 假 child：老代码里多处用 s.child.pid / s.child.kill —— 用 pid + kill 封装顶替
      child: { pid, exitCode: null, kill: (sig) => { try { process.kill(pid, sig); } catch (e) { log("adopted kill failed: " + ((e && e.message) || e)); } } },
      childConn: null,
      conns: new Set(),
      createdAt: k.createdAt || Date.now(),
      status: "starting",
      restarting: false,
      adopted: true,
      lastNonce,
    };
    sessions.set(sid, s);
    adopted++;
    connectChild(s).then((ok) => {
      if (ok) log(`adopted session ${sid} (${s.name}) pid=${pid}`);
      else { sessions.delete(sid); log(`adopt failed ${sid}`); }
    });
  }
  if (adopted) log(`adoptRunningWorkers: ${adopted} candidate(s)`);
}

process.on("SIGTERM", () => { log("daemon SIGTERM → cleanup"); cleanup(); process.exit(0); });
process.on("SIGINT", () => { log("daemon SIGINT → cleanup"); cleanup(); process.exit(0); });

// 2026-12-21（ISSUE 295）：successor 模式 —— 等旧 daemon 完全退出（pid 死）再接管（否则下面的“已活 daemon”守卫会 abort）
if (process.argv.includes("--successor")) {
  const _si = process.argv.indexOf("--successor");
  const oldPid = Number(process.argv[_si + 1] || 0);
  const _t0 = Date.now();
  const _sab = new Int32Array(new SharedArrayBuffer(4));
  while (pidAlive(oldPid) && Date.now() - _t0 < 15000) { try { Atomics.wait(_sab, 0, 0, 50); } catch (e) { break; } }
  log(`successor: old daemon ${oldPid} gone (waited ${Date.now() - _t0}ms)`);
}

// 启动前防误杀活 daemon：若 DAEMON_PID 仍活且 daemon.sock 存在，拒绝覆盖
try {
  if (fs.existsSync(DAEMON_PID) && fs.existsSync(DAEMON_SOCK)) {
    const existingPid = parseInt(fs.readFileSync(DAEMON_PID, "utf8").trim(), 10);
    if (existingPid !== process.pid && pidAlive(existingPid)) {
      log(`another daemon is already alive (pid=${existingPid}) — aborting start`);
      process.exit(1);
    }
  }
} catch (e) { /* 忽略校验失败，继续清理 stale sock */ }

try { if (fs.existsSync(DAEMON_SOCK)) fs.unlinkSync(DAEMON_SOCK); } catch (e) { log("unlink old sock failed: " + ((e && e.message) || e)); }

// 用 umask(0o077) 消除 listen() → chmodSync(0o600) 的 TOCTOU 窗口
const prevUmask = process.umask(0o077);
server.listen(DAEMON_SOCK, () => {
  process.umask(prevUmask);
  try { fs.chmodSync(DAEMON_SOCK, 0o600); } catch (e) { log("chmod sock failed: " + ((e && e.message) || e)); }
  try { writeFileAtomic(DAEMON_PID, String(process.pid) + "\n"); } catch (e) { log("write pid failed: " + ((e && e.message) || e)); }
  log("daemon listening on " + DAEMON_SOCK + " pid=" + process.pid);
  // 2026-12-21（ISSUE 295）：接管平滑重启后仍在跑的老 worker
  adoptRunningWorkers();
});
server.on("error", (e) => {
  process.umask(prevUmask);
  log("daemon server error: " + ((e && e.message) || e));
  process.exit(1);
});
