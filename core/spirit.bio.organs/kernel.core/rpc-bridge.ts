// rpc-bridge.ts — PROPOSAL 044 Stage B：Worker 侧 TEYVAT 领域协议桥接
// 零 TUI 依赖：把 heart 五态、上下文用量、bg 任务数、路由 provider、自定义消息与斜杠命令
// 以标准 JSONL 协议暴露给 rpc-mode.js → daemon.sock → 任意前端客户端（TUI / Web / Mobile / CLI）。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { heartRaw, onHeartStateChange, personId } from "../kernel.heart/heart-state.ts";

export interface TeyvatRpcEvent {
  type: "teyvat:heart_state" | "teyvat:status_patch" | "teyvat:custom_message";
  sid: string;
  ts: number;
  [k: string]: unknown;
}

type EmitFn = (ev: TeyvatRpcEvent) => void;

let _emit: EmitFn | null = null;
let _lastStatusJson = "";

function currentSid(): string {
  return String((globalThis as any).__genshinPersonId || personId() || process.env.PAIMON_AGENT_ID || "");
}

function currentName(): string {
  return String((globalThis as any).__genshinPersonName || process.env.PAIMON_AGENT_NAME || currentSid());
}

function serializeModel(m: any) {
  if (!m || typeof m !== "object") return null;
  return {
    provider: m.provider,
    id: m.id,
    name: m.name || m.id,
    api: m.api,
    contextWindow: m.contextWindow || 0,
    maxTokens: m.maxTokens || 0,
    reasoning: !!m.reasoning,
  };
}

function readHeartSnapshot() {
  const raw: any = heartRaw();
  const g: any = globalThis;
  return {
    kind: raw?.kind || "working",
    reason: raw?.reason || raw?.interruptReason || "",
    untilTs: g.__genshinHibernateUntilTs || null,
    untilLabel: g.__genshinHibernateUntil || "",
    waitLabel: g.__genshinWaitLabel || null,
    waitForUser: g.__genshinWaitForUser === true,
    waitMonitorTitle: g.__genshinWaitMonitorTitle || "",
    waitSecs: raw?.waitSecs ?? null,
    sinceTs: raw?.ts || Date.now(),
  };
}

function readContextUsage(session: any) {
  const g: any = globalThis;
  const model = session?.model || g.__genshinGetModel?.() || null;
  const contextWindow = Number(model?.contextWindow || 0);
  let promptTokens = Number(g.__genshinPondSess?.prevPrompt || 0);
  if (promptTokens <= 0 && Array.isArray(session?.messages)) {
    const msgs = session.messages;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.role === "assistant" && m?.usage) {
        const u = m.usage;
        const t = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        if (t > 0) { promptTokens = t; break; }
      }
    }
  }
  const pct = contextWindow > 0 ? Math.min(100, Number(((promptTokens / contextWindow) * 100).toFixed(1))) : 0;
  return {
    promptTokens,
    contextWindow,
    pct,
    updatedAt: Date.now(),
  };
}

function readStatusPatch(session?: any) {
  const g: any = globalThis;
  const model = session?.model || g.__genshinGetModel?.() || null;
  const contextUsage = readContextUsage(session);
  const bgCount = Number(g.__genshinBgCount || (process as any).__genshinBgCount || 0);
  const routedProvider = g.__genshinRoutedProvider
    ? { provider: String(g.__genshinRoutedProvider), model: String(g.__genshinRoutedProviderModel || "") }
    : null;
  const activeTools = typeof session?.getActiveToolNames === "function"
    ? session.getActiveToolNames()
    : (typeof g.__genshinActiveTools === "function" ? g.__genshinActiveTools() : undefined);
  return {
    model: serializeModel(model),
    thinkingLevel: session?.thinkingLevel || "off",
    contextUsage,
    bgCount,
    routedProvider,
    ...(activeTools ? { activeTools } : {}),
  };
}

function emitHeartState() {
  if (!_emit) return;
  try {
    _emit({
      type: "teyvat:heart_state",
      sid: currentSid(),
      ts: Date.now(),
      ...readHeartSnapshot(),
    });
  } catch (e) {
    console.error("[rpc-bridge] emitHeartState: " + ((e as any)?.message || e));
  }
}

function emitStatusPatch(session?: any, force = false) {
  if (!_emit) return;
  try {
    const patch = readStatusPatch(session);
    const sigObj = { ...patch, contextUsage: { ...patch.contextUsage, updatedAt: 0 } };
    const sig = JSON.stringify(sigObj);
    if (!force && sig === _lastStatusJson) return;
    _lastStatusJson = sig;
    _emit({
      type: "teyvat:status_patch",
      sid: currentSid(),
      ts: Date.now(),
      ...patch,
    });
  } catch (e) {
    console.error("[rpc-bridge] emitStatusPatch: " + ((e as any)?.message || e));
  }
}

function buildSnapshot(session: any) {
  const g: any = globalThis;
  const allMsgs = Array.isArray(session?.messages) ? session.messages : [];
  const RECENT_LIMIT = 200;
  const recentMessages = allMsgs.length > RECENT_LIMIT ? allMsgs.slice(-RECENT_LIMIT) : allMsgs;
  let slashCommands: Array<{ name: string; description: string }> = [];
  try {
    const reg = session?.extensionRunner?.getRegisteredCommands?.() || [];
    slashCommands = reg.map((c: any) => ({ name: c.invocationName || c.name, description: c.description || "" }));
  } catch (e) {
    /* 无 extensionRunner 命令表 */
  }
  const status = readStatusPatch(session);
  return {
    sid: currentSid(),
    name: currentName(),
    version: process.env.PAIMON_CURRENT_VERSION || "",
    cwd: session?.sessionManager?.getCwd?.() || process.cwd(),
    sessionFile: session?.sessionManager?.getSessionFile?.() || null,
    sessionName: session?.sessionManager?.getSessionName?.() || undefined,
    isStreaming: !!session?.isStreaming,
    model: status.model,
    thinkingLevel: status.thinkingLevel,
    contextUsage: status.contextUsage,
    heartState: readHeartSnapshot(),
    bgCount: status.bgCount,
    routedProvider: status.routedProvider,
    activeTools: status.activeTools || [],
    slashCommands,
    messageCount: allMsgs.length,
    recentMessages,
  };
}

async function handleSlashCommand(raw: string, session: any) {
  const trimmed = String(raw || "").trim();
  if (!trimmed.startsWith("/")) {
    return { handled: false, error: "slash command must start with '/'" };
  }
  const sp = trimmed.indexOf(" ");
  const cmdName = (sp >= 0 ? trimmed.slice(1, sp) : trimmed.slice(1)).trim().toLowerCase();
  const args = sp >= 0 ? trimmed.slice(sp + 1).trim() : "";
  const notifications: Array<{ text: string; level: string }> = [];
  const rpcCtx = {
    ui: {
      notify(text: string, level = "info") {
        notifications.push({ text: String(text || ""), level: String(level || "info") });
      },
      setStatus() {},
      setWidget() {},
    },
    model: session?.model,
    sessionManager: session?.sessionManager,
    shutdown() {},
  };

  // ① /p | /pause — 走后端心脏暂停/恢复处理器
  if (cmdName === "p" || cmdName === "pause") {
    const h = (globalThis as any).__genshinPauseHandler;
    if (typeof h !== "function") {
      return { handled: false, command: cmdName, error: "heartbeat pause handler not ready" };
    }
    await h(args, rpcCtx);
    emitHeartState();
    return { handled: true, command: cmdName, messages: notifications, heartState: readHeartSnapshot() };
  }

  // ② /m <provider/id | id> — 直接在后端切换模型
  if (cmdName === "m" || cmdName === "model") {
    if (!args) {
      return { handled: true, command: cmdName, model: serializeModel(session?.model), messages: [{ text: `current model: ${session?.model?.provider || "?"}/${session?.model?.id || "?"}`, level: "info" }] };
    }
    const models = session?.modelRegistry?.getAll?.() || [];
    const target = models.find((m: any) =>
      `${m.provider}/${m.id}`.toLowerCase() === args.toLowerCase() ||
      String(m.id).toLowerCase() === args.toLowerCase()
    );
    if (!target) {
      return { handled: false, command: cmdName, error: `model not found: ${args}` };
    }
    await session.setModel(target);
    emitStatusPatch(session, true);
    return { handled: true, command: cmdName, model: serializeModel(session?.model), messages: [{ text: `switched model to ${target.provider}/${target.id}`, level: "info" }] };
  }

  // ③ 通用扩展命令分派（/a, /tools, 等非交互式子命令）
  try {
    const reg = session?.extensionRunner?.getRegisteredCommands?.() || [];
    const hit = reg.find((c: any) => (c.invocationName || c.name || "").toLowerCase() === cmdName);
    if (hit && typeof hit.handler === "function") {
      await hit.handler(args, rpcCtx);
      emitStatusPatch(session, true);
      return { handled: true, command: cmdName, messages: notifications };
    }
  } catch (e: any) {
    return { handled: false, command: cmdName, error: e?.message || String(e), messages: notifications };
  }

  return { handled: false, command: cmdName, error: `unknown or interactive-only slash command: /${cmdName}` };
}

export function installRpcBridge(pi: ExtensionAPI): void {
  const g: any = globalThis;
  // 防 /reload 重复订阅 heart-state
  if (typeof g.__teyvatRpcBridgeHeartUnsub === "function") {
    try { g.__teyvatRpcBridgeHeartUnsub(); } catch (e) { /* 清理旧订阅 */ }
  }
  g.__teyvatRpcBridgeHeartUnsub = onHeartStateChange(() => {
    emitHeartState();
    // heart-hibernate 在 transition() 之后才写 __genshinHibernateUntilTs/untilLabel，下一拍补发确保一致
    setTimeout(() => { emitHeartState(); }, 20);
  });

  // 挂在 pi 事件上推送增量状态补丁（节流去重）
  pi.on("session_start", async () => { emitHeartState(); emitStatusPatch(undefined, true); });
  pi.on("message_end", async () => { emitStatusPatch(); });
  pi.on("tool_execution_end", async () => { emitStatusPatch(); });
  pi.on("turn_end", async () => { emitStatusPatch(); });
  pi.on("model_select", async () => { emitStatusPatch(undefined, true); });

  g.__teyvatRpcBridge = {
    setEmit(fn: EmitFn | null) {
      _emit = fn;
      _lastStatusJson = "";
    },
    emitHeartState,
    emitStatusPatch,
    emitCustomMessage(payload: { customType: string; content: string; details?: unknown; display?: boolean }) {
      if (!_emit) return;
      try {
        _emit({
          type: "teyvat:custom_message",
          sid: currentSid(),
          ts: Date.now(),
          customType: payload.customType,
          content: payload.content,
          details: payload.details,
          display: payload.display !== false,
        });
      } catch (e) {
        console.error("[rpc-bridge] emitCustomMessage: " + ((e as any)?.message || e));
      }
    },
    getSnapshot: buildSnapshot,
    handleSlashCommand,
  };
}
