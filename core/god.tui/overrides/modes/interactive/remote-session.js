// remote-session.js — PROPOSAL 043 阶段 2：RemoteSession adapter
// 连 daemon.sock → attach(sid) → 暴露兼容 AgentSession 的接口给 InteractiveMode。
// 不依赖本地 AgentSession/agent-core，所有会话操作通过 daemon.sock RPC 转发。
//
// 用法（在 main.js override 中）：
//   if (process.env.PAIMON_ATTACH_SID) {
//     const rs = new RemoteSession(process.env.PAIMON_ATTACH_SID);
//     await rs.connect();
//     // 创建 RemoteSessionRuntime，传给 InteractiveMode
//   }

import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getFrontendToolRenderer, getFrontendMessageRenderer } from "./components/tool-renderers.js";

const PAIMON_HOME = process.env.PAIMON_HOME || path.join(os.homedir(), ".teyvat");
const DAEMON_SOCK = path.join(PAIMON_HOME, "RuntimeCache", "daemon.sock");

let seqId = 0;
function nextId() { return "rs" + (++seqId); }

// =========================================================================
// RemoteSession — 通过 daemon.sock 驱动远端 session 的接口实现
// =========================================================================
class RemoteSession {
  constructor(sid, sockPath) {
    this._sid = sid;
    this._sockPath = sockPath || DAEMON_SOCK;
    this._conn = null;
    this._buf = "";
    this._pending = new Map();   // id -> { resolve, reject, timer }
    this._listeners = [];        // subscribe listeners
    this._attached = false;
    this._state = null;          // get_state 的缓存
    this._messages = [];         // get_messages 的缓存
    this._sessionManager = null; // 由 RemoteSessionRuntime 设置
    this._settingsManager = null;
    this._modelRegistry = null;
    this._extensionRunner = null;
    this._resourceLoader = null;

    // AgentSession 兼容属性
    this.agent = {
      signal: new AbortController().signal,
      streamFn: null,  // 远程模式不用本地 stream
      subscribe: () => () => {},  // 不用本地 agent event
      state: { messages: [] },
    };
    this.model = null;           // 从 get_state 填充
    this._scopedModels = [];
    this._toolDefinitions = new Map();
    this._pendingTurnMessages = [];
    this._compactionAbortController = null;
    this._autoCompactionAbortController = null;
    this._branchSummaryAbortController = null;
    this._retryAbortController = null;
    this._bashAbortController = null;
    this._steeringMessages = [];
    this._followUpMessages = [];
    this._pendingNextTurnMessages = [];
    this._pendingBatchMessages = [];
    this._isPreparingBatch = false;
    this._isDisposed = false;
    this._idleWaitPromise = null;
    this._resolveIdleWait = null;
    this._isAgentRunActive = false;
    this._turnIndex = 0;
    this._overflowRecoveryAttempted = false;
    this._retryAttempt = 0;
  }

  // ---- 连接 / attach ----
  async connect() {
    if (!fs.existsSync(this._sockPath)) {
      throw new Error("daemon 未运行（无 " + this._sockPath + "）。先跑: genshin daemon start");
    }
    return new Promise((resolve, reject) => {
      const conn = net.createConnection(this._sockPath);
      conn.setEncoding("utf8");
      conn.on("connect", () => {
        this._conn = conn;
        // 2026-12-18：带 create:true —— session 不在 daemon 里时 daemon 自动 session_create 再 attach（genshin attach 一条命令就能拉起）
        this._send({ type: "attach", sid: this._sid, create: true, name: process.env.PAIMON_AGENT_NAME });
      });
      conn.on("data", (chunk) => {
        this._buf += chunk;
        let i;
        while ((i = this._buf.indexOf("\n")) >= 0) {
          const line = this._buf.slice(0, i).trim();
          this._buf = this._buf.slice(i + 1);
          if (!line) continue;
          try { this._onLine(JSON.parse(line)); } catch (e) { /* ignore parse errors */ }
        }
      });
      conn.on("error", (e) => { reject(new Error("daemon socket error: " + (e && e.message))); });
      conn.on("close", () => { this._onClose(); });
      // 等待 attached 或 attach_failed
      this._onceAttached = async (success, data) => {
        if (success) {
          this._attached = true;
          // 2026-12-18：attach 后先拉初始状态（get_state/get_messages/get_commands）再 resolve
          // （之前 _onAttached 从未被调用 → model=null、history entries 空）
          try { await this._onAttached(data); } catch (e) { /* 降级：连接仍可用 */ }
          resolve();
        } else {
          reject(new Error("attach 失败: " + (data && data.error)));
        }
      };
    });
  }

  // ---- 内部 JSON 收发 ----
  _send(obj) {
    try { this._conn.write(JSON.stringify(obj) + "\n"); } catch (e) { /* ignore */ }
  }

  _request(type, extra) {
    const id = nextId();
    this._send(Object.assign({ id, type }, extra || {}));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this._pending.delete(id); reject(new Error(type + " 超时")); }, 15000);
      this._pending.set(id, { resolve, reject, timer });
    });
  }

  // ---- 消息分发 ----
  _onLine(obj) {
    if (!obj || typeof obj !== "object") return;

    // 握手响应
    if (obj.type === "attached") {
      if (this._onceAttached) { this._onceAttached(true, obj); this._onceAttached = null; }
      return;
    }
    if (obj.type === "attach_failed") {
      if (this._onceAttached) { this._onceAttached(false, obj); this._onceAttached = null; }
      return;
    }

    // pending 请求响应
    if (obj.type === "response" && obj.id) {
      const p = this._pending.get(obj.id);
      if (p) {
        clearTimeout(p.timer);
        this._pending.delete(obj.id);
        if (obj.success) p.resolve(obj.data);
        else p.reject(new Error(obj.error || "command failed"));
      }
      return;
    }

    // ping → pong
    if (obj.type === "pong") {
      const p = this._pending.get("ping");
      if (p) { clearTimeout(p.timer); this._pending.delete("ping"); p.resolve(); }
      return;
    }

    // session 生命周期通知（含 full-reboot 无感重启）
    if (obj.type === "session_restarting") {
      this._isAgentRunActive = false;
      this._notifyListeners(obj);
      return;
    }
    if (obj.type === "session_ready") {
      void this._onAttached(obj).then(() => {
        this._notifyListeners(obj);
      });
      return;
    }
    if (obj.type === "session_stopped" || obj.type === "session_exited") {
      this._isAgentRunActive = false;
      this._notifyListeners({ type: "session_stopped", ...obj });
      return;
    }

    // daemon 错误
    if (obj.type === "error") {
      this._notifyListeners({ type: "daemon_error", error: obj.error });
      return;
    }

    // agent 事件（attach 后的 RPC 事件流）—— 2026-12-18：全量转发 + 同步维护 _messages 与 _isAgentRunActive
    if (typeof obj.type === "string") {
      if (obj.type === "agent_start") this._isAgentRunActive = true;
      if (obj.type === "agent_end" || obj.type === "agent_settled") this._isAgentRunActive = false;
      if (obj.type === "message_end" && obj.message) {
        this._messages.push(obj.message);
        this.agent.state.messages = this._messages;
      }
      this._notifyListeners(obj);
      return;
    }
  }

  _onClose() {
    this._attached = false;
    this._notifyListeners({ type: "daemon_error", error: "daemon connection closed" });
    for (const [id, p] of this._pending) {
      clearTimeout(p.timer);
      p.reject(new Error("daemon disconnected"));
    }
    this._pending.clear();
  }

  _notifyListeners(event) {
    for (const fn of this._listeners) {
      try { fn(event); } catch (e) { /* isolate listener error */ }
    }
  }

  // ---- attach 后的初始化 ----
  async _onAttached(data) {
    // 获取初始状态
    try {
      const state = await this._request("get_state");
      this._state = state;
      this.model = state.model || null;
      this.agent.state.messages = [];
    } catch (e) { /* 降级 */ }

    // 获取消息历史
    try {
      const msgData = await this._request("get_messages");
      this._messages = (msgData && msgData.messages) || [];
      // 2026-12-18：InteractiveMode.getChangelogForDisplay 读 this.session.state.messages（之前未同步）
      this.agent.state.messages = this._messages;
    } catch (e) { /* 降级 */ }

    // 获取工具定义
    try {
      const cmdData = await this._request("get_commands");
      if (cmdData && Array.isArray(cmdData.commands)) {
        for (const cmd of cmdData.commands) {
          if (cmd.name) this._toolDefinitions.set(cmd.name, cmd);
        }
      }
    } catch (e) { /* 降级 */ }
  }

  // ---- AgentSession 兼容接口 ----

  /** 订阅 agent 事件（与 AgentSession.subscribe 同构） */
  subscribe(listener) {
    this._listeners.push(listener);
    return () => {
      const idx = this._listeners.indexOf(listener);
      if (idx >= 0) this._listeners.splice(idx, 1);
    };
  }

  /** 发送用户消息（返回的 id 可追踪） */
  async prompt(text, options) {
    const id = nextId();
    this._send({ id, type: "prompt", message: text });
    return id;
  }

  /** 中止当前生成 */
  async abort() {
    this._send({ type: "abort" });
  }

  /** 获取上下文用量（从最新 assistant usage 计算真实 promptTokens，而非用 messageCount 充数） */
  getContextUsage() {
    const contextWindow = (this.model && this.model.contextWindow) || 0;
    const msgs = this._messages || [];
    let tokens = 0;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && m.role === "assistant" && m.usage) {
        const u = m.usage;
        const t = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        if (t > 0) { tokens = t; break; }
      }
    }
    const percent = contextWindow > 0 ? Math.min(100, (tokens / contextWindow) * 100) : 0;
    return { tokens, totalTokens: tokens, contextWindow, percent };
  }

  /** 获取工具定义（优先返回纯前端渲染器，确保 attach TUI 完整渲染 Execute/Social/Amem/Wait/Hibernate 等自定义卡片） */
  getToolDefinition(name) {
    return getFrontendToolRenderer(name) || this._toolDefinitions.get(name);
  }

  /** 压缩（远程模式不支持本地 compact，返回空） */
  async compact(options) {
    if (options && options.onComplete) options.onComplete({});
  }

  // ---- 属性 ----
  get modelRegistry() { return this._modelRegistry; }
  set modelRegistry(v) { this._modelRegistry = v; }
  get sessionManager() { return this._sessionManager; }
  set sessionManager(v) { this._sessionManager = v; }
  get settingsManager() { return this._settingsManager; }
  set settingsManager(v) { this._settingsManager = v; }
  get extensionRunner() { return this._extensionRunner; }
  set extensionRunner(v) { this._extensionRunner = v; }
  get resourceLoader() { return this._resourceLoader; }
  set resourceLoader(v) { this._resourceLoader = v; }

  get isIdle() { return !this._isAgentRunActive; }
  get pendingMessageCount() {
    return this._steeringMessages.length +
           this._followUpMessages.length +
           this._pendingNextTurnMessages.length;
  }
  get systemPrompt() { return this._state ? this._state.systemPrompt || "" : ""; }
  // 2026-12-18：InteractiveMode 读 this.session.state.messages（changelog 判定）
  get state() { return this.agent.state; }
  get autoCompactionEnabled() { return false; }
  get scopedModels() { return this._scopedModels; }
  set scopedModels(v) { this._scopedModels = v; }
  get sessionFile() { return null; }
  get isStreaming() { return this._isAgentRunActive; }
  get sessionId() { return this._sid; }

  get extensionMode() { return "tui"; }
  setThinkingLevel(level) { try { this._send({ id: nextId(), type: "set_thinking_level", level }); } catch (e) { console.error("[remote-session] set_thinking_level: " + ((e && e.message) || e)); } }
  cycleThinkingLevel() { return null; }
  dispose() { this._isDisposed = true; if (this._conn) { try { this._conn.end(); } catch(e) { console.error("[remote-session] dispose: " + ((e && e.message) || e)); } } }
  setExtensionMode() {}
  // 2026-12-18：InteractiveMode 还会调的 AgentSession 接口（batch 补齐，否则 init 链上一个一个爆）
  get promptTemplates() { return this._promptTemplates || []; }
  get thinkingLevel() { return (this._state && this._state.thinkingLevel) || "off"; }
  get isCompacting() { return false; }
  get isBashRunning() { return false; }
  async setModel(modelOrProvider, modelId) {
    let provider, id;
    if (modelOrProvider && typeof modelOrProvider === "object") { provider = modelOrProvider.provider; id = modelOrProvider.id; }
    else { provider = modelOrProvider; id = modelId; }
    try { const m = await this._request("set_model", { provider, modelId: id }); if (m) this.model = m; } catch (e) { /* model 切换失败：保留旧值 */ }
  }
  async steer(text) { this._send({ id: nextId(), type: "steer", message: text }); }
  async followUp(text) { this._send({ id: nextId(), type: "follow_up", message: text }); }
  setScopedModels(list) { this._scopedModels = list || []; }
  async navigateTree() { return { cancelled: true }; }
  async exportToHtml() { return null; }
  clearQueue() {
    const r = { steering: [...(this._steeringMessages || [])], followUp: [...(this._followUpMessages || [])] };
    this._steeringMessages = [];
    this._followUpMessages = [];
    return r;
  }
  // 2026-12-18：InteractiveMode 还有一批 session 接口（grep 出全名单补齐）
  get messages() { return this._messages || []; }
  getSteeringMessages() { return this._steeringMessages || []; }
  getFollowUpMessages() { return this._followUpMessages || []; }
  get steeringMode() { return "all"; }
  get followUpMode() { return "all"; }
  get retryAttempt() { return 0; }
  getAvailableThinkingLevels() { return ["off", "low", "medium", "high"]; }
  getSessionStats() { return this._state ? { messageCount: this._state.messageCount || 0 } : {}; }
  getUserMessagesForForking() { return []; }
  async cycleModel() { return null; }
  async executeBash() { return null; }
  recordBashResult() {}
  async exportToJsonl() { return null; }
  async setSessionName(name) { try { await this._request("set_session_name", { name }); } catch (e) { console.error("[remote-session] set_session_name: " + ((e && e.message) || e)); } }
  waitForIdle() {
    if (this.isIdle) return Promise.resolve();
    return new Promise((resolve) => {
      const un = this.subscribe((ev) => {
        if (ev && (ev.type === "agent_end" || ev.type === "agent_settled")) { un(); resolve(); }
      });
      // 兜底超时：防 agent_end 丢了永远挂起
      setTimeout(() => { try { un(); } catch (e) { console.error("[remote-session] waitForIdle cleanup: " + ((e && e.message) || e)); } resolve(); }, 300000);
    });
  }
  setAutoCompactionEnabled() {}
  setAutoRetryEnabled() {}
  abortRetry() {}
  abortBash() {}
  abortBranchSummary() {}
  abortCompaction() {}
  bindExtensions() {}
  setSteeringMode() {}
  setFollowUpMode() {}
  async reload() {}
}

// =========================================================================
// RemoteSessionManager — sessionManager 的远程 facade
// =========================================================================
class RemoteSessionManager {
  constructor(sid, remoteSession) {
    this._sid = sid;
    this._rs = remoteSession;
    this._cwd = process.cwd();
    this._entries = [];
  }
  getCwd() { return this._cwd; }
  getSessionId() { return this._sid; }
  // 2026-12-18 PROPOSAL 044：补齐 footer.js:269 等调用的 sessionManager 方法（缺失 getSessionName 曾导致每帧 TypeError 吞掉整个 Footer）
  getSessionName() { return (this._rs && this._rs._state && this._rs._state.sessionName) || undefined; }
  getLeafId() {
    const msgs = (this._rs && this._rs._messages) || [];
    return msgs.length > 0 ? "rm-" + (msgs.length - 1) : null;
  }
  usesDefaultSessionDir() { return false; }
  appendLabelChange() {}
  // 2026-12-18：get_state 返回了 sessionFile —— 必须给回去，否则 _replayPreviousSession 的 curSessionFile 排除失效
  // （返回 null 时：排除不了当前 session 文件 → 把当前 session 自己也当「旧 session」重放 → 重复渲染「一坦」）
  getSessionFile() { return (this._rs && this._rs._state && this._rs._state.sessionFile) || null; }
  getSessionDir() { const f = this.getSessionFile(); return f ? f.replace(/\/[^/]+$/, "") : ""; }
  // 2026-12-18：getEntries 改为从 RemoteSession._messages 动态转成 session entry 形状
  // （InteractiveMode.renderInitialMessages 用 sessionEntryToContextMessages 渲历史，需要 {type:"message",message}）
  getEntries() {
    const msgs = this._rs._messages || [];
    return msgs.map((m, i) => ({
      type: "message",
      id: "rm-" + i,
      parentId: i > 0 ? "rm-" + (i - 1) : null,
      timestamp: (m && m.timestamp) || Date.now(),
      message: m,
    }));
  }
  getTree() { return { id: "remote", children: [] }; }
  getEntry(id) { return null; }
  isPersisted() { return false; }
  buildSessionContext() { return { messages: this._rs._messages || [], model: this._rs.model, thinkingLevel: undefined }; }
  buildContextEntries() { return this.getEntries(); }
  appendSessionInfo() {}
  newSession() {}
  createBranchedSession() {}
  setCwd(cwd) { this._cwd = cwd; }
}

// =========================================================================
// RemoteSessionRuntime — 兼容 AgentSessionRuntime 的远程实现
// =========================================================================
class RemoteSessionRuntime {
  constructor(remoteSession, services) {
    this._session = remoteSession;
    this._services = services;
    this.rebindSession = null;
    this.beforeSessionInvalidate = null;
    // 设置 session 对 runtime 组件的引用
    remoteSession.sessionManager = new RemoteSessionManager(remoteSession._sid, remoteSession);
    remoteSession.settingsManager = services.settingsManager;
    remoteSession.modelRegistry = services.modelRegistry;
    const rawRunner = services.extensionRunner || null;
    // 2026-12-18 PROPOSAL 044：包装 getMessageRenderer，命中纯前端渲染表兜底（覆盖 social-message/cmd-done/continuous-resume 等全部 17 种）
    if (rawRunner && typeof rawRunner.getMessageRenderer === "function") {
      const origGetRenderer = rawRunner.getMessageRenderer.bind(rawRunner);
      rawRunner.getMessageRenderer = (type) => origGetRenderer(type) || getFrontendMessageRenderer(type);
    }
    remoteSession.extensionRunner = rawRunner;
    remoteSession.resourceLoader = services.resourceLoader || null;
  }
  get session() { return this._session; }
  get services() { return this._services; }
  get modelFallbackMessage() { return undefined; }
  get cwd() { return this._services.cwd; }
  get diagnostics() { return []; }

  setRebindSession(fn) { this.rebindSession = fn; }
  setBeforeSessionInvalidate(fn) { this.beforeSessionInvalidate = fn; }

  async dispose() { this._session.dispose(); }
  async newSession(options) { return { cancelled: false }; }
  async fork(entryId, options) { return { cancelled: false }; }
  async switchSession(sessionPath, options) { return { cancelled: false }; }
  async importFromJsonl(inputPath, cwdOverride) { throw new Error("import not supported in remote mode"); }
}

export { RemoteSession, RemoteSessionManager, RemoteSessionRuntime };