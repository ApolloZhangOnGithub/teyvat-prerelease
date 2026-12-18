// 文档: B.docs/Dev.Common/Wiki/Bioclock(Bio Mechanism).WIKI
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sendCustomMessage } from "#kernel_backbone";
import { mkdirSync as _traceMkdir } from "node:fs";
import { join as _traceJoin } from "node:path";
import { appendAsync } from "#kernel_nerves";
import { PAIMON } from "#paths";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (event, ctx) => {
    // 只在 resume/wake 时发日期（不是新 session）
    if (event.reason === "reload" || event.reason === "resume") {
      const now = new Date();
      const date = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,"0")}-${String(now.getDate()).padStart(2,"0")}`;
      sendCustomMessage(pi, "continuous-date", `Current date: ${date}. Timestamps are wall-clock.`);
    }
  });

  function fmt(ts: number): string {
    const d = new Date(ts);
    const p2 = (n: number) => String(n).padStart(2, "0");
    const p3 = (n: number) => String(n).padStart(3, "0");
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p3(d.getMilliseconds())}`;
  }

  // Only stamp user and toolResult messages (input side).
  // Assistant messages are the model's own output — it knows when it spoke.
  // Return { message } to properly replace, not mutate in place.
  pi.on("message_end" as any, async (event: any, _ctx: any) => {
    const msg = event.message;
    if (!msg) return;

    const role = (msg as any).role;
    if (role !== "user") return;

    const ts = (msg as any).timestamp;
    if (!ts || typeof ts !== "number") return;

    const tag = ` [${fmt(ts)}]`;
    const content = (msg as any).content;

    if (typeof content === "string") {
      return { message: { ...msg, content: content.replace(/\s+$/, "") + tag } };
    }

    if (!Array.isArray(content)) return;

    const newContent = content.map((c: any, i: number, arr: any[]) => {
      // Find last text block
      const isLastText =
        c.type === "text" &&
        typeof c.text === "string" &&
        !arr.slice(i + 1).some((x: any) => x.type === "text");
      if (isLastText) {
        return { ...c, text: c.text.replace(/\s+$/, "") + tag };
      }
      return c;
    });

    return { message: { ...msg, content: newContent } };
  });

  // ── Per-tool timing: stamp each tool result with finish time + duration ──
  // write/edit: 从模型开始输出 tool call（tool_call 事件）到结果返回 = 模型写的时间
  // 其他工具: 从 execution_start 到 result = 执行时间
  const toolStart = new Map<string, number>();

  pi.on("tool_call", async (event) => {
    const id = (event as any).toolCallId;
    const name = (event as any).toolName;
    if (id && (name === "write" || name === "edit")) {
      if (toolStart.size > 200) {
        const oldest = toolStart.keys().next().value;
        if (oldest !== undefined) toolStart.delete(oldest);
      }
      toolStart.set(id, Date.now());
    }
  });

  pi.on("tool_execution_start", async (event) => {
    const id = (event as any).toolCallId;
    if (id && !toolStart.has(id)) toolStart.set(id, Date.now());
  });

  pi.on("tool_result", async (event, _ctx) => {
    const toolName = (event as any).toolName;
    // 元工具（intentions/hibernate/wait）不需要时间戳
    if (toolName === "intentions" || toolName === "hibernate" || toolName === "wait") return;
    const id = (event as any).toolCallId;
    const start = id ? toolStart.get(id) : undefined;
    if (id) toolStart.delete(id);

    const now = new Date();
    const p2 = (n: number) => String(n).padStart(2, "0");
    const time = `${p2(now.getHours())}:${p2(now.getMinutes())}:${p2(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3,'0')}`;
    const dur = start ? ` +${((Date.now() - start) / 1000).toFixed(1)}s` : "";
    // 2026-09-24（用户）：去掉 gauge（ctx N%）——与 backbone 的 api 百分比重复；时间戳只留时间+耗时。
    const tag = `\n[${time}${dur}]`;

    const content = (event as any).content;
    if (!Array.isArray(content)) return;

    const textBlocks = content.filter((c: any) => c.type === "text" && typeof c.text === "string");
    if (textBlocks.length === 0) return;

    const newContent = content.map((c: any) => {
      if (c === textBlocks[textBlocks.length - 1]) {
        return { ...c, text: c.text.replace(/\s+$/, "") + tag };
      }
      return c;
    });

    return { content: newContent };
  });

  // ── Trace logger: 全事件时间戳记录到 TraceData/<id>/trace.jsonl ──
  // 用于分析 prefill 时间、turn 延迟、tool 执行时间等（延迟解析 __genshinPersonId，解决加载期早于 core.ts 赋值的问题）
  let _traceFile = "";
  function _ensureTraceFile(): string {
    if (_traceFile) return _traceFile;
    const tid = (globalThis as any).__genshinPersonId || process.env.PAIMON_AGENT_ID || "";
    if (!tid) return "";
    const dir = _traceJoin(PAIMON, "TraceData", tid); // 2026-09-13：走 PAIMON_HOME，不硬编码 ~/.teyvat
    try { _traceMkdir(dir, { recursive: true }); } catch (e) { console.error("[spirit.bio.organs/brain.bioclock/bioclock.ts] " + ((e as any)?.message || e)); }
    _traceFile = _traceJoin(dir, "trace.jsonl");
    return _traceFile;
  }
  function _trace(event: string, data?: any) {
    const tf = _ensureTraceFile();
    if (!tf) return;
    // 2026-09-13（审计）：原每个事件同步 appendFileSync 且无上限（单 agent 7.6MB / 全机 30 万行）→ 改 nerves 异步写 + 4MB 轮转
    try { appendAsync(tf, JSON.stringify({ ts: Date.now(), iso: new Date().toISOString(), event, ...data }) + "\n", 4 * 1024 * 1024); } catch (e) { console.error("[spirit.bio.organs/brain.bioclock/bioclock.ts] " + ((e as any)?.message || e)); }
  }

  _trace("session_start");

  pi.on("agent_start" as any, async () => { _trace("agent_start"); });
  pi.on("agent_end" as any, async () => { _trace("agent_end"); });
  pi.on("message_start" as any, async (event: any) => {
    const role = event?.message?.role;
    _trace("message_start", { role });
  });
  pi.on("message_end" as any, async (event: any) => {
    const msg = event?.message;
    if (!msg) return;
    const role = msg.role;
    const usage = msg.usage;
    _trace("message_end", { role, input: usage?.input, output: usage?.output, cacheRead: usage?.cacheRead, cacheWrite: usage?.cacheWrite });
  });
  pi.on("tool_call" as any, async (event: any) => {
    _trace("tool_call", { toolName: (event as any).toolName, toolCallId: (event as any).toolCallId });
  });
  pi.on("tool_execution_start" as any, async (event: any) => {
    _trace("tool_exec_start", { toolName: (event as any).toolName, toolCallId: (event as any).toolCallId });
  });
  pi.on("tool_result" as any, async (event: any) => {
    _trace("tool_result", { toolName: (event as any).toolName, toolCallId: (event as any).toolCallId });
  });
  pi.on("turn_end" as any, async () => { _trace("turn_end"); });
  pi.on("session_shutdown" as any, async () => { _trace("session_shutdown"); });

  // 2026-09-12：备份调度代码已移至 god.frontend.cli/backup.ts（startAutoBackup）。
  // 原代码由 genshin-v0.3.2-dev-01 (af5c5269) 误放在此文件——备份调度不属于 bioclock 职责
  // （bioclock 只管时间戳标记和日期通知）。已迁移，此处只留注释说明历史。
}
