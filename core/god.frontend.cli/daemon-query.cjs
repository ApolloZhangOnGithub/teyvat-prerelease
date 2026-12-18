#!/usr/bin/env node
"use strict";
// daemon-query.cjs — 查 daemon.sock 里某个 sid 的 session 状态（launcher 用）
// 用法: node daemon-query.cjs <sid>   → stdout 一行: alive | dead | none （always exit 0）
// 2026-12-18（PROPOSAL 043）：genshin <name> 主路径查「这个 agent 有没有 daemon session」→ 有就 attach TUI 客户端
const net = require("node:net");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

const sid = process.argv[2];
const PAIMON_HOME = process.env.PAIMON_HOME || path.join(os.homedir(), ".teyvat");
const sock = path.join(PAIMON_HOME, "RuntimeCache", "daemon.sock");

function done(v) { try { console.log(v); } catch (e) { /* ignore */ } process.exit(0); }

if (!sid || !fs.existsSync(sock)) done("none");

const conn = net.createConnection(sock);
let buf = "";
const timer = setTimeout(() => done("none"), 1500);
conn.setEncoding("utf8");
conn.on("connect", () => { conn.write(JSON.stringify({ id: "q1", type: "list_sessions" }) + "\n"); });
conn.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch (e) { continue; }
    if (o && o.type === "response" && o.id === "q1") {
      clearTimeout(timer);
      const ss = (o.data && o.data.sessions) || [];
      const s = ss.find((x) => x.sid === sid);
      if (!s) return done("none");
      return done(s.alive ? "alive" : "dead");
    }
  }
});
conn.on("error", () => { clearTimeout(timer); done("none"); });
