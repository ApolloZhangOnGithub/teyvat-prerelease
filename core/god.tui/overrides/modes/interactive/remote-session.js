// remote-session.js — PROPOSAL 043/044 Stage B+C：纯前端 RemoteSession / RemoteExtensionRunner / RemoteResourceLoader
// 连 daemon.sock → attach(sid) → 暴露兼容 AgentSession 的接口给 InteractiveMode。
// 零器官依赖：不加载 index.ts / spirit.bio.organs/*，所有会话与领域状态通过 daemon.sock RPC 同步。
//
// 用法（在 main.js override 中）：
//   if (process.env.PAIMON_ATTACH_SID && appMode === "interactive") {
//     const rs = new RemoteSession(process.env.PAIMON_ATTACH_SID);
//     await rs.connect();
//     runtime = new RemoteSessionRuntime(rs, { cwd, agentDir, authStorage, settingsManager, modelRegistry });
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
// 只读视觉全局变量初始化（PROPOSAL 044 Stage C：取代 core.ts 在 attach 下的职责，零磁盘写入）
// =========================================================================
function initAttachVisualGlobals(sid, name) {
  const attachId = String(sid || process.env.PAIMON_ATTACH_SID || process.env.PAIMON_AGENT_ID || "");
  const attachName = String(name || process.env.PAIMON_AGENT_NAME || attachId);
  globalThis.__genshinPersonId = attachId;
  globalThis.__genshinPersonName = attachName;
  globalThis.__genshinPersonDir = path.join(PAIMON_HOME, "MemoryData", attachId);
  globalThis.__genshinRuntimeDir = path.join(PAIMON_HOME, "RuntimeCache", attachId);
  globalThis.__genshinSessionDir = path.join(PAIMON_HOME, "SessionData", attachId);
  if (!globalThis.__genshinLang) {
    try {
      const settingsPath = path.join(PAIMON_HOME, "UserAccount", "settings.json");
      if (fs.existsSync(settingsPath)) {
        const s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        globalThis.__genshinLang = s.lang === "zh" ? "zh" : "en";
      } else {
        globalThis.__genshinLang = "en";
      }
    } catch (e) {
      globalThis.__genshinLang = "en";
    }
  }
  try {
    process.title = `genshin:${attachName}(attach,${attachId},tui)`;
  } catch (e) { /* 标题设置失败不影响 attach */ }
}

function attachI18n(zh, en) {
  return globalThis.__genshinLang === "zh" ? zh : en;
}

// =========================================================================
// RemoteResourceLoader — 纯前端空壳（零扩展/器官/技能磁盘扫描）
// =========================================================================
class RemoteResourceLoader {
  getExtensions() { return { extensions: [], errors: [], runtime: null }; }
  getSkills() { return { skills: [], diagnostics: [] }; }
  getPrompts() { return { prompts: [], diagnostics: [] }; }
  getThemes() { return { themes: [], diagnostics: [] }; }
  getAgentsFiles() { return { agentsFiles: [] }; }
}

// =========================================================================
// RemoteExtensionRunner — 纯前端命令与渲染器注册表（PROPOSAL 044 Stage C）
// 完整实现 InteractiveMode 调用的全部 8 个方法，无任何器官依赖。
// =========================================================================
class RemoteExtensionRunner {
  constructor(remoteSession) {
    this._rs = remoteSession;
    this._commands = new Map();
    this._registerBuiltinRemoteCommands();
  }

  _reg(name, description, handler, extra = {}) {
    this._commands.set(name, {
      name,
      invocationName: name,
      description,
      sourceInfo: { source: "remote", path: "remote-session" },
      handler,
      ...extra,
    });
  }

  _desc(longName, zh, en) {
    return longName.padEnd(10) + attachI18n(zh, en);
  }

  _registerBuiltinRemoteCommands() {
    const rs = this._rs;

    // /h — 纯前端 detach（后端 Worker 在 daemon 常驻，不 spawn 第二个 headless）
    this._reg("h", this._desc("hide", "断开当前窗口（agent 继续在后台运行）", "Detach window (agent keeps running in daemon)"), async (_args, ctx) => {
      try { rs.detach(); } catch (e) { /* 忽略断开异常 */ }
      globalThis.__genshinDetaching = true;
      ctx?.ui?.notify?.(attachI18n("已断开窗口（agent 继续在 daemon 后台运行）", "Detached (agent keeps running in daemon)"), "info");
      ctx?.shutdown?.();
    });

    // /q — attach 模式下纯 detach 退出窗口，提示停止后台用 genshin k
    this._reg("q", this._desc("exit", "退出当前窗口（后台用 genshin k 停止）", "Close attach window (use genshin k to stop worker)"), async (_args, ctx) => {
      try { rs.detach(); } catch (e) { /* 忽略断开异常 */ }
      globalThis.__genshinDetaching = true;
      ctx?.shutdown?.();
    });

    // /p — 路由到后端 Worker 的暂停/恢复心跳处理器
    this._reg("p", this._desc("pause", "暂停/恢复当前 Agent", "Pause/resume agent"), async (args, ctx) => {
      try {
        const res = await rs.runSlashCommand(args ? `/p ${args}` : "/p");
        if (res?.heartState) {
          rs._applyHeartState(res.heartState);
          rs._notifyListeners({ type: "teyvat:heart_state", ...res.heartState });
        }
        if (Array.isArray(res?.messages) && res.messages.length > 0) {
          for (const m of res.messages) ctx?.ui?.notify?.(m.text || "", m.level || "info");
        } else if (res?.error) {
          ctx?.ui?.notify?.(res.error, "warning");
        } else {
          ctx?.ui?.notify?.(attachI18n("已切换暂停状态", "Toggled pause state"), "info");
        }
      } catch (e) {
        ctx?.ui?.notify?.(attachI18n("后端 Worker 版本较旧，暂不支持远程 /p（重启 daemon 后生效）", "Worker predates remote /p — restart daemon first"), "warning");
      }
    });

    // /m — 切换模型（无参弹本地交互搜索选择器；有参透传交互式精确匹配或后端切换）
    this._reg("m", this._desc("model", "切换模型（搜索式选择器）", "Switch model (search selector)"), async (args, ctx) => {
      const fn = globalThis.__genshinHandleModelCommand;
      if (typeof fn === "function") {
        await fn(args || "");
        return;
      }
      ctx?.ui?.notify?.(attachI18n("模型选择器未就绪", "Model selector not ready"), "warning");
    });

    // /copy — 拷贝历史回复（树选择器）
    this._reg("copy", this._desc("copy", "拷贝历史回复（树选择器）", "Copy a reply from history (tree selector)"), async (_args, ctx) => {
      const fn = globalThis.__genshinHandleCopyCommand;
      if (typeof fn === "function") {
        await fn();
        return;
      }
      ctx?.ui?.notify?.(attachI18n("复制选择器未就绪", "Copy selector not ready"), "warning");
    });

    // /login / /logout — Provider 认证菜单
    this._reg("login", this._desc("login", "Provider 认证（OAuth / API key 菜单）", "Provider auth (OAuth / API key)"), async (args, ctx) => {
      const fn = globalThis.__genshinHandleLoginCommand;
      if (typeof fn === "function") {
        await fn(args || undefined);
        return;
      }
      ctx?.ui?.notify?.(attachI18n("登录菜单未就绪", "Login menu not ready"), "warning");
    });
    this._reg("logout", this._desc("logout", "移除已存凭证（authStorage）", "Remove stored credentials"), async (_args, ctx) => {
      const fn = globalThis.__genshinHandleLogoutCommand;
      if (typeof fn === "function") {
        await fn();
        return;
      }
      ctx?.ui?.notify?.(attachI18n("登出菜单未就绪", "Logout menu not ready"), "warning");
    });

    // /a — 路由到后端 Worker 的白名单授权/工具授权命令
    this._reg("a", this._desc("authdir", "白名单授权目录 + 工具持久授权", "Whitelist dirs + persistent tool auth"), async (args, ctx) => {
      try {
        const res = await rs.runSlashCommand(args ? `/a ${args}` : "/a");
        if (Array.isArray(res?.messages) && res.messages.length > 0) {
          for (const m of res.messages) ctx?.ui?.notify?.(m.text || "", m.level || "info");
        } else if (res?.error) {
          ctx?.ui?.notify?.(res.error, "warning");
        }
      } catch (e) {
        ctx?.ui?.notify?.(attachI18n("远程 /a 执行失败（请确认 daemon 已更新）: ", "Remote /a failed: ") + (e?.message || e), "warning");
      }
    });

    // /s — 纯前端 TUI 显示设置面板（不依赖器官，直接改 settingsManager 并即时刷新 UI）
    this._reg("s", this._desc("settings", "显示与视图设置面板", "Display & view settings"), async (_args, ctx) => {
      const showList = globalThis.__genshinShowSettingsList;
      const sm = rs.settingsManager;
      if (typeof showList !== "function" || !sm) {
        ctx?.ui?.notify?.(attachI18n("设置面板未就绪", "Settings panel not ready"), "warning");
        return;
      }
      const g = globalThis;
      const getItems = () => [
        { id: "renderMode", label: attachI18n("流式渲染模式", "Render Mode"), currentValue: String(g.__piRenderMode || "line"), values: ["line", "streaming", "block"] },
        { id: "statebarPos", label: attachI18n("状态栏位置", "StateBar Position"), currentValue: String(g.__genshinStatebarPosition ?? "footer"), values: ["footer", "messages"] },
        { id: "footerModel", label: attachI18n("底栏模型名", "Footer Model"), currentValue: g.__genshinFooterModel !== false ? "on" : "off", values: ["on", "off"] },
        { id: "footerVersion", label: attachI18n("底栏版本号", "Footer Version"), currentValue: g.__genshinFooterVersion !== false ? "on" : "off", values: ["on", "off"] },
        { id: "footerBalance", label: attachI18n("底栏余额", "Footer Balance"), currentValue: g.__genshinFooterBalance === true ? "on" : "off", values: ["on", "off"] },
        { id: "footerAge", label: attachI18n("底栏年龄", "Footer Age"), currentValue: g.__genshinFooterAge === true ? "on" : "off", values: ["on", "off"] },
        { id: "footerTokenmaxxed", label: attachI18n("底栏履历", "Footer Tokenmaxxed"), currentValue: g.__genshinFooterTokenmaxxed === true ? "on" : "off", values: ["on", "off"] },
        { id: "executeSummary", label: attachI18n("Execute 摘要", "Execute Summary"), currentValue: g.__genshinExecuteSummary === true ? "on" : "off", values: ["on", "off"] },
        { id: "executeResult", label: attachI18n("Execute 结果", "Execute Result"), currentValue: String(g.__genshinExecuteResult || "all"), values: ["all", "summary", "hide"] },
        { id: "toolOutputHide", label: attachI18n("隐藏工具输出", "Hide Tool Output"), currentValue: g.__genshinToolOutputHide === true ? "on" : "off", values: ["on", "off"] },
      ];
      await showList(attachI18n("显示设置 (attach)", "Display Settings (attach)"), getItems, (id, value) => {
        const gs = sm.globalSettings || sm.settings || {};
        if (id === "renderMode") { g.__piRenderMode = value; gs.renderMode = value; }
        else if (id === "statebarPos") { g.__genshinStatebarPosition = value; gs.statebarPos = value; }
        else if (id === "footerModel") { g.__genshinFooterModel = value === "on"; gs.footerModel = value === "on"; }
        else if (id === "footerVersion") { g.__genshinFooterVersion = value === "on"; gs.footerVersion = value === "on"; }
        else if (id === "footerBalance") { g.__genshinFooterBalance = value === "on"; gs.footerBalance = value === "on"; }
        else if (id === "footerAge") { g.__genshinFooterAge = value === "on"; gs.footerAge = value === "on"; }
        else if (id === "footerTokenmaxxed") { g.__genshinFooterTokenmaxxed = value === "on"; gs.footerTokenmaxxed = value === "on"; }
        else if (id === "executeSummary") { g.__genshinExecuteSummary = value === "on"; gs.executeSummary = value === "on"; }
        else if (id === "executeResult") { g.__genshinExecuteResult = value; gs.executeResult = value; }
        else if (id === "toolOutputHide") { g.__genshinToolOutputHide = value === "on"; gs.toolOutputHide = value === "on"; }
        try { sm.markModified?.(id); sm.save?.(); } catch (e) { /* 持久化失败仅保留内存态 */ }
      });
    });

    // /c — 凭证配置入口提示
    this._reg("c", this._desc("config", "服务与凭证配置", "Services & credentials"), async (_args, ctx) => {
      const fn = globalThis.__genshinHandleLoginCommand;
      if (typeof fn === "function") {
        await fn(undefined);
        return;
      }
      ctx?.ui?.notify?.(attachI18n("请用 /login 配置 Provider 凭证，或编辑 ~/.teyvat/config/env-keys.sh", "Use /login to configure provider credentials, or edit ~/.teyvat/config/env-keys.sh"), "info");
    });
  }

  getRegisteredCommands() {
    const out = new Map(this._commands);
    // 合并后端快照中未在前端注册的斜杠命令（通过 runSlashCommand 透传执行）
    for (const remoteCmd of (this._rs._slashCommands || [])) {
      const n = remoteCmd && remoteCmd.name;
      if (!n || out.has(n)) continue;
      out.set(n, {
        name: n,
        invocationName: n,
        description: remoteCmd.description || "",
        sourceInfo: { source: "remote-worker", path: "worker" },
        handler: async (args, ctx) => {
          try {
            const res = await this._rs.runSlashCommand(args ? `/${n} ${args}` : `/${n}`);
            if (Array.isArray(res?.messages)) {
              for (const m of res.messages) ctx?.ui?.notify?.(m.text || "", m.level || "info");
            } else if (res?.error) {
              ctx?.ui?.notify?.(res.error, "warning");
            }
          } catch (e) {
            ctx?.ui?.notify?.(String(e?.message || e), "warning");
          }
        },
      });
    }
    return Array.from(out.values());
  }

  getCommand(name) {
    if (!name) return undefined;
    if (this._commands.has(name)) return this._commands.get(name);
    const hit = (this._rs._slashCommands || []).find((c) => c && c.name === name);
    if (!hit) return undefined;
    return this.getRegisteredCommands().find((c) => c.name === name);
  }

  getMessageRenderer(type) {
    return getFrontendMessageRenderer(type);
  }

  getEntryRenderer(_type) { return undefined; }
  getCommandDiagnostics() { return []; }
  getShortcutDiagnostics() { return []; }
  getShortcuts(_effectiveKeybindings) { return new Map(); }
  async emitUserBash(_ev) { return undefined; }
}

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
    this._state = null;          // get_state / get_teyvat_snapshot 缓存
    this._messages = [];         // 会话消息缓存
    this._contextUsage = null;   // PROPOSAL 044 Stage B：后端实时 contextUsage
    this._heartState = null;     // PROPOSAL 044 Stage B：后端实时 heart 五态
    this._hasWorkerHeartEvents = false; // Worker 是否已支持原生 teyvat:heart_state
    this._pendingToolArgs = new Map();  // 兼容老 Worker：记录进行中的 wait/hibernate 参数
    this._lastSeq = 0;           // PROPOSAL 044 Stage B：最近收到的事件序号
    this._slashCommands = [];    // 后端注册斜杠命令清单
    this._extBindings = null;    // InteractiveMode.bindExtensions 传入的 UI/shutdown 绑定
    this._sessionManager = null; // 由 RemoteSessionRuntime 设置
    this._settingsManager = null;
    this._modelRegistry = null;
    this._extensionRunner = null;
    this._resourceLoader = null;

    // AgentSession 兼容属性（注意：footer.js 读 this.session.state.model 与 thinkingLevel！）
    this._model = null;
    this.agent = {
      signal: new AbortController().signal,
      streamFn: null,  // 远程模式不用本地 stream
      subscribe: () => () => {},  // 不用本地 agent event
      state: {
        messages: [],
        model: null,
        thinkingLevel: "off",
        availableThinkingLevels: ["off", "low", "medium", "high"],
      },
    };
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

  // ---- model 与 thinkingLevel 同步到 agent.state（修复 footer.js 显示 no-model 与 contextWindow 回退 1M） ----
  get model() { return this._model; }
  set model(m) {
    this._model = m || null;
    this.agent.state.model = this._model;
  }

  _setThinkingLevelLocal(level) {
    const lv = level || "off";
    this.agent.state.thinkingLevel = lv;
    if (this._state) this._state.thinkingLevel = lv;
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
          // 2026-12-18：attach 后先拉初始状态（get_teyvat_snapshot 或降级 get_state/get_messages/get_commands）再 resolve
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

    // agent 事件（attach 后的 RPC 事件流）—— 2026-12-18：全量转发 + 维护 ViewStore 与 _messages
    if (typeof obj.type === "string") {
      if (typeof obj.seq === "number" && obj.seq > this._lastSeq) this._lastSeq = obj.seq;
      if (obj.type === "agent_start") this._isAgentRunActive = true;
      if (obj.type === "agent_end" || obj.type === "agent_settled") this._isAgentRunActive = false;
      if (obj.type === "message_end" && obj.message) {
        this._messages.push(obj.message);
        this.agent.state.messages = this._messages;
      }
      if (obj.type === "teyvat:heart_state") {
        this._hasWorkerHeartEvents = true;
        this._applyHeartState(obj);
      } else if (obj.type === "teyvat:status_patch") {
        this._applyStatusPatch(obj);
      } else if (!this._hasWorkerHeartEvents) {
        // 兼容老 Worker（尚未重启至 Stage B）：从工具事件实时推导 resting/hibernated，防状态栏永远卡在 Working...
        if (obj.type === "tool_execution_start" && obj.toolCallId && (obj.toolName === "wait" || obj.toolName === "hibernate")) {
          this._pendingToolArgs.set(obj.toolCallId, { toolName: obj.toolName, args: obj.args || {} });
        } else if (obj.type === "tool_execution_end" && (obj.toolName === "wait" || obj.toolName === "hibernate")) {
          const meta = obj.toolCallId ? this._pendingToolArgs.get(obj.toolCallId) : null;
          if (obj.toolCallId) this._pendingToolArgs.delete(obj.toolCallId);
          if (!obj.isError) {
            const det = (obj.result && obj.result.details) || {};
            const args = (meta && meta.args) || {};
            if (obj.toolName === "wait") {
              const hs = {
                type: "teyvat:heart_state",
                kind: "resting",
                waitSecs: Number(det.wait || args.seconds || 0) || null,
                waitForUser: det.waiting === true || args.wait_for_user === true,
                waitMonitorTitle: String(args.monitor_title || ""),
                sinceTs: Date.now(),
              };
              this._applyHeartState(hs);
              this._notifyListeners(obj);
              this._notifyListeners(hs);
              return;
            }
            if (obj.toolName === "hibernate") {
              const hs = { type: "teyvat:heart_state", kind: "hibernated", sinceTs: Date.now() };
              this._applyHeartState(hs);
              this._notifyListeners(obj);
              this._notifyListeners(hs);
              return;
            }
          }
        }
      }
      this._notifyListeners(obj);
      return;
    }
  }

  _onClose() {
    const wasAttached = this._attached;
    this._attached = false;
    this._conn = null;
    this._notifyListeners({ type: "daemon_error", error: "daemon connection closed" });
    for (const [id, p] of this._pending) {
      clearTimeout(p.timer);
      p.reject(new Error("daemon disconnected"));
    }
    this._pending.clear();
    // 2026-12-21（ISSUE 295）：daemon 平滑重启（worker 保留）→ 自动重连 + 重新 attach，TUI 不断
    if (!this._isDisposed && wasAttached) this._reconnect(0);
  }

  /** 2026-12-21（ISSUE 295）：daemon 重启后的自动重连（attach create:true → 拿快照 → 通知 session_ready） */
  _reconnect(attempt) {
    if (this._isDisposed) return;
    if (attempt > 60) { this._notifyListeners({ type: "daemon_error", error: "daemon reconnect gave up" }); return; }
    const delay = Math.min(2000, 200 + attempt * 200);
    setTimeout(() => {
      if (this._isDisposed) return;
      const conn = net.createConnection(this._sockPath);
      let connected = false;
      conn.setEncoding("utf8");
      conn.on("connect", () => {
        connected = true;
        this._conn = conn;
        this._buf = "";
        this._onceAttached = async (success, data) => {
          if (!success) { try { conn.destroy(); } catch (e) { /* ignore */ } this._reconnect(attempt + 1); return; }
          this._attached = true;
          try { await this._onAttached(data); } catch (e) { /* 降级：连接仍可用 */ }
          this._notifyListeners({ type: "session_ready", sid: this._sid, reconnected: true });
        };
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
      conn.on("error", () => { if (!connected) this._reconnect(attempt + 1); });
      conn.on("close", () => { if (this._conn === conn) this._onClose(); });
    }, delay);
  }

  _notifyListeners(event) {
    for (const fn of this._listeners) {
      try { fn(event); } catch (e) { /* isolate listener error */ }
    }
  }

  // ---- ViewStore 同步辅助（PROPOSAL 044 Stage B） ----
  _applyHeartState(hs) {
    if (!hs || typeof hs !== "object") return;
    this._heartState = hs;
    const kind = hs.kind || "working";
    globalThis.__genshinHeartState = kind;
    globalThis.__genshinHeartSinceTs = Number(hs.sinceTs || 0) || Date.now();
    if (kind === "resting") {
      globalThis.__genshinWaitSecs = Number(hs.waitSecs || 0) || 0;
      globalThis.__genshinWaitSinceTs = Number(hs.sinceTs || 0) || Date.now();
      globalThis.__genshinWaitLabel = hs.waitLabel !== undefined ? hs.waitLabel : null;
      globalThis.__genshinWaitForUser = hs.waitForUser === true;
      globalThis.__genshinWaitMonitorTitle = hs.waitMonitorTitle || "";
    } else {
      globalThis.__genshinWaitSecs = 0;
      globalThis.__genshinWaitSinceTs = 0;
      globalThis.__genshinWaitLabel = null;
      globalThis.__genshinWaitForUser = false;
      globalThis.__genshinWaitMonitorTitle = "";
    }
    if (kind === "hibernated") {
      if (hs.untilTs !== undefined) globalThis.__genshinHibernateUntilTs = hs.untilTs;
      if (hs.untilLabel !== undefined) globalThis.__genshinHibernateUntil = hs.untilLabel;
    } else {
      globalThis.__genshinHibernateUntilTs = null;
      globalThis.__genshinHibernateUntil = null;
    }
  }

  // 老 Worker（尚无 get_teyvat_snapshot / rpc-bridge）时的只读磁盘+历史态兜底，确保 StateBar 立即显示真实状态与倒计时
  _readDiskHeartFallback() {
    try {
      const rcDir = path.join(PAIMON_HOME, "RuntimeCache", this._sid);
      const memDir = path.join(PAIMON_HOME, "MemoryData", this._sid);
      const readTs = (fp) => {
        try {
          const raw = fs.readFileSync(fp, "utf8").trim();
          const n = Number(raw);
          return Number.isFinite(n) && n > 1e12 ? n : fs.statSync(fp).mtimeMs;
        } catch (e) { return Date.now(); }
      };
      const hibPath = path.join(rcDir, "main-hibernate");
      if (fs.existsSync(hibPath)) {
        let untilTs = null;
        try {
          const w = JSON.parse(fs.readFileSync(path.join(rcDir, "wake-at"), "utf8"));
          if (w && typeof w.until === "number") untilTs = w.until;
        } catch (e) { /* 无 wake-at */ }
        return { kind: "hibernated", sinceTs: readTs(hibPath), untilTs };
      }
      if (fs.existsSync(path.join(rcDir, "paused")) || fs.existsSync(path.join(memDir, "paused"))) {
        return { kind: "paused", sinceTs: Date.now() };
      }
      const restPath = path.join(rcDir, "main-resting");
      if (fs.existsSync(restPath)) {
        const sinceTs = readTs(restPath);
        // 从最近一条 wait toolCall 恢复 seconds / wait_for_user / monitor_title，对齐独立窗口的 Waiting for user... (x/y)
        let waitSecs = 0, waitForUser = false, waitMonitorTitle = "";
        const msgs = this._messages || [];
        for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - 20; i--) {
          const m = msgs[i];
          if (m && m.role === "assistant" && Array.isArray(m.content)) {
            for (let j = m.content.length - 1; j >= 0; j--) {
              const b = m.content[j];
              if (b && b.type === "toolCall" && (b.name === "wait" || b.toolName === "wait")) {
                const a = b.arguments || b.input || {};
                waitSecs = Number(a.seconds || 0) || 0;
                waitForUser = a.wait_for_user === true;
                waitMonitorTitle = String(a.monitor_title || "");
                break;
              }
            }
            if (waitSecs > 0) break;
          }
        }
        return { kind: "resting", sinceTs, waitSecs, waitForUser, waitMonitorTitle };
      }
    } catch (e) { /* 只读兜底失败回退工作态 */ }
    return { kind: "working", sinceTs: Date.now() };
  }

  _applyStatusPatch(patch) {
    if (!patch || typeof patch !== "object") return;
    if (patch.model) this.model = patch.model;
    if (patch.thinkingLevel) this._setThinkingLevelLocal(patch.thinkingLevel);
    if (patch.contextUsage) {
      this._contextUsage = patch.contextUsage;
      if (patch.contextUsage.promptTokens > 0) {
        globalThis.__genshinPondSess = { ...(globalThis.__genshinPondSess || {}), prevPrompt: patch.contextUsage.promptTokens };
      }
    }
    if (typeof patch.bgCount === "number") globalThis.__genshinBgCount = patch.bgCount;
    if (patch.routedProvider) {
      globalThis.__genshinRoutedProvider = patch.routedProvider.provider || "";
      globalThis.__genshinRoutedProviderModel = patch.routedProvider.model || "";
    }
  }

  _syncProcessTitle(name, sessionFile) {
    try {
      const m = sessionFile ? String(sessionFile).match(/_([a-f0-9-]+)\.jsonl$/i) : null;
      const hash = m ? m[1].split("-").pop() : "attach";
      process.title = `genshin:${name || this._sid}(attach,${this._sid},${hash})`;
    } catch (e) { /* 标题设置失败不影响 attach */ }
  }

  // ---- attach 后的初始化 ----
  async _onAttached(data) {
    globalThis.__genshinRemoteSession = this;
    // PROPOSAL 044 Stage B：优先单次往返拉取完整 TEYVAT 快照；老 Worker 兼容降级到三连 RPC
    try {
      const snap = await this._request("get_teyvat_snapshot");
      if (snap && typeof snap === "object") {
        this._state = snap;
        this.model = snap.model || null;
        this._setThinkingLevelLocal(snap.thinkingLevel || "off");
        this._isAgentRunActive = !!snap.isStreaming;
        this._messages = Array.isArray(snap.recentMessages) ? snap.recentMessages : [];
        this.agent.state.messages = this._messages;
        // ISSUE 291 F2（debug-01 复核）：snapshot 仅带最近 200 条，若会话总数超出则补拉一次 get_messages 恢复全量历史
        if (typeof snap.messageCount === "number" && snap.messageCount > this._messages.length) {
          try {
            const msgData = await this._request("get_messages");
            if (msgData && Array.isArray(msgData.messages)) {
              this._messages = msgData.messages;
              this.agent.state.messages = this._messages;
            }
          } catch (e) { /* 补拉全量失败保留 recentMessages */ }
        }
        if (typeof snap.lastSeq === "number") this._lastSeq = snap.lastSeq;
        if (snap.cwd && this._sessionManager) this._sessionManager.setCwd(snap.cwd);
        if (Array.isArray(snap.slashCommands)) this._slashCommands = snap.slashCommands;
        if (snap.heartState) this._applyHeartState(snap.heartState);
        else this._applyHeartState(this._readDiskHeartFallback());
        this._applyStatusPatch(snap);
        this._syncProcessTitle(snap.name || (data && data.name) || process.env.PAIMON_AGENT_NAME, snap.sessionFile);
        return;
      }
    } catch (e) { /* 老 Worker 不支持 get_teyvat_snapshot，降级到 get_state + get_messages */ }

    try {
      const state = await this._request("get_state");
      this._state = state;
      this.model = state.model || null;
      this._setThinkingLevelLocal(state.thinkingLevel || "off");
      this._isAgentRunActive = !!state.isStreaming;
      this.agent.state.messages = [];
      this._syncProcessTitle((data && data.name) || process.env.PAIMON_AGENT_NAME, state && state.sessionFile);
    } catch (e) { /* 降级 */ }

    try {
      const msgData = await this._request("get_messages");
      this._messages = (msgData && msgData.messages) || [];
      this.agent.state.messages = this._messages;
    } catch (e) { /* 降级 */ }

    // 必须在拉完 _messages 后执行，才能从最新 wait toolCall 恢复 waitSecs 与 waitForUser
    this._applyHeartState(this._readDiskHeartFallback());

    try {
      const cmdData = await this._request("get_commands");
      if (cmdData && Array.isArray(cmdData.commands)) {
        this._slashCommands = cmdData.commands;
        for (const cmd of cmdData.commands) {
          if (cmd.name) this._toolDefinitions.set(cmd.name, cmd);
        }
      }
    } catch (e) { /* 降级 */ }
  }

  /** 执行后端斜杠命令（/p, /m <id>, /a ...） */
  async runSlashCommand(raw) {
    return await this._request("slash_command", { raw: String(raw || "") });
  }

  /** 纯前端 detach：从 daemon 退订而不停止后端 Worker */
  detach() {
    try { this._send({ type: "detach" }); } catch (e) { /* 断开忽略 */ }
    this.dispose();
  }

  _createCommandContext() {
    const b = this._extBindings || {};
    return {
      ui: b.uiContext || {
        notify(text) { console.error("[attach]", text); },
        setStatus() {},
        setWidget() {},
      },
      hasUI: !!b.uiContext,
      cwd: this._sessionManager ? this._sessionManager.getCwd() : process.cwd(),
      sessionManager: this._sessionManager,
      modelRegistry: this._modelRegistry,
      model: this._model,
      isIdle: () => this.isIdle,
      abort: () => { void this.abort(); },
      hasPendingMessages: () => this.pendingMessageCount > 0,
      shutdown: () => { if (typeof b.shutdownHandler === "function") b.shutdownHandler(); },
      getContextUsage: () => this.getContextUsage(),
      waitForIdle: () => this.waitForIdle(),
    };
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

  /** 发送用户消息或分派前端/远端斜杠命令 */
  async prompt(text, options) {
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (trimmed.startsWith("/") && this._extensionRunner && typeof this._extensionRunner.getCommand === "function") {
      const sp = trimmed.indexOf(" ");
      const cmdName = (sp >= 0 ? trimmed.slice(1, sp) : trimmed.slice(1)).trim();
      const cmdArgs = sp >= 0 ? trimmed.slice(sp + 1).trim() : "";
      const cmd = this._extensionRunner.getCommand(cmdName);
      if (cmd && typeof cmd.handler === "function") {
        await cmd.handler(cmdArgs, this._createCommandContext());
        return null;
      }
    }
    const id = nextId();
    const payload = { id, type: "prompt", message: text };
    if (options && options.streamingBehavior) payload.streamingBehavior = options.streamingBehavior;
    if (options && options.images) payload.images = options.images;
    this._send(payload);
    return id;
  }

  /** 中止当前生成 */
  async abort() {
    this._send({ type: "abort" });
  }

  /** 获取上下文用量（优先使用后端推送的实时 contextUsage，其次从最新 assistant usage 推导） */
  getContextUsage() {
    if (this._contextUsage && this._contextUsage.promptTokens > 0) {
      const cw = this._contextUsage.contextWindow || (this.model && this.model.contextWindow) || 0;
      return {
        tokens: this._contextUsage.promptTokens,
        totalTokens: this._contextUsage.promptTokens,
        contextWindow: cw,
        percent: this._contextUsage.pct ?? (cw > 0 ? Math.min(100, (this._contextUsage.promptTokens / cw) * 100) : 0),
      };
    }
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
  // 2026-12-18：InteractiveMode / FooterComponent 读 this.session.state.{messages,model,thinkingLevel}
  get state() { return this.agent.state; }
  get autoCompactionEnabled() { return false; }
  get scopedModels() { return this._scopedModels; }
  set scopedModels(v) { this._scopedModels = v; }
  get sessionFile() { return this._sessionManager ? this._sessionManager.getSessionFile() : null; }
  get isStreaming() { return this._isAgentRunActive; }
  get sessionId() { return this._sid; }

  get extensionMode() { return "tui"; }
  setThinkingLevel(level) {
    this._setThinkingLevelLocal(level);
    try { this._send({ id: nextId(), type: "set_thinking_level", level }); } catch (e) { console.error("[remote-session] set_thinking_level: " + ((e && e.message) || e)); }
  }
  cycleThinkingLevel() { return null; }
  dispose() { this._isDisposed = true; if (this._conn) { try { this._conn.end(); } catch(e) { console.error("[remote-session] dispose: " + ((e && e.message) || e)); } } }
  setExtensionMode() {}
  // 2026-12-18：InteractiveMode 还会调的 AgentSession 接口
  get promptTemplates() { return this._promptTemplates || []; }
  get thinkingLevel() { return this.agent.state.thinkingLevel || (this._state && this._state.thinkingLevel) || "off"; }
  get isCompacting() { return false; }
  get isBashRunning() { return false; }
  async setModel(modelOrProvider, modelId) {
    let provider, id;
    if (modelOrProvider && typeof modelOrProvider === "object") { provider = modelOrProvider.provider; id = modelOrProvider.id; }
    else { provider = modelOrProvider; id = modelId; }
    try {
      const m = await this._request("set_model", { provider, modelId: id });
      if (m) this.model = m;
    } catch (e) { /* model 切换失败：保留旧值 */ }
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
  get messages() { return this._messages || []; }
  getSteeringMessages() { return this._steeringMessages || []; }
  getFollowUpMessages() { return this._followUpMessages || []; }
  get steeringMode() { return "all"; }
  get followUpMode() { return "all"; }
  get retryAttempt() { return 0; }
  getAvailableThinkingLevels() { return ["off", "low", "medium", "high"]; }
  getSessionStats() { return this._state ? { messageCount: this._state.messageCount || this._messages.length || 0 } : {}; }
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
  async bindExtensions(bindings) {
    this._extBindings = bindings || null;
  }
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
  // 2026-12-18 PROPOSAL 044：补齐 footer.js:269 等调用的 sessionManager 方法
  getSessionName() { return (this._rs && this._rs._state && this._rs._state.sessionName) || undefined; }
  getLeafId() {
    const msgs = (this._rs && this._rs._messages) || [];
    return msgs.length > 0 ? "rm-" + (msgs.length - 1) : null;
  }
  usesDefaultSessionDir() { return false; }
  appendLabelChange() {}
  getLabel() { return undefined; }
  // 2026-12-18：get_state 返回了 sessionFile —— 必须给回去，否则 _replayPreviousSession 的 curSessionFile 排除失效
  getSessionFile() { return (this._rs && this._rs._state && this._rs._state.sessionFile) || null; }
  getSessionDir() { const f = this.getSessionFile(); return f ? f.replace(/\/[^/]+$/, "") : ""; }
  // 2026-12-18：getEntries 从 RemoteSession._messages 动态转成 session entry 形状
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
  // 构造标准 SessionTreeNode[]（与 SessionManager.getTree() 同构，确保 /copy TreeSelector 正常工作）
  getTree() {
    const entries = this.getEntries();
    if (entries.length === 0) return [];
    const nodes = entries.map((entry) => ({ entry, children: [], label: undefined, labelTimestamp: undefined }));
    for (let i = 1; i < nodes.length; i++) {
      nodes[i - 1].children.push(nodes[i]);
    }
    return [nodes[0]];
  }
  getEntry(id) {
    if (!id || typeof id !== "string" || !id.startsWith("rm-")) return null;
    const idx = Number(id.slice(3));
    if (!Number.isInteger(idx) || idx < 0) return null;
    const entries = this.getEntries();
    return entries[idx] || null;
  }
  isPersisted() { return false; }
  buildSessionContext() { return { messages: this._rs._messages || [], model: this._rs.model, thinkingLevel: this._rs.thinkingLevel }; }
  buildContextEntries() { return this.getEntries(); }
  appendSessionInfo() {}
  newSession() {}
  createBranchedSession() {}
  setCwd(cwd) { this._cwd = cwd; }
}

// =========================================================================
// RemoteSessionRuntime — 兼容 AgentSessionRuntime 的纯前端远程实现（Stage C）
// =========================================================================
class RemoteSessionRuntime {
  constructor(remoteSession, services) {
    initAttachVisualGlobals(remoteSession._sid, (remoteSession._state && remoteSession._state.name) || process.env.PAIMON_AGENT_NAME);
    const resourceLoader = services.resourceLoader || new RemoteResourceLoader();
    let extensionRunner = services.extensionRunner || new RemoteExtensionRunner(remoteSession);
    if (services.extensionRunner && typeof services.extensionRunner.getMessageRenderer === "function") {
      const origGetRenderer = services.extensionRunner.getMessageRenderer.bind(services.extensionRunner);
      services.extensionRunner.getMessageRenderer = (type) => origGetRenderer(type) || getFrontendMessageRenderer(type);
      extensionRunner = services.extensionRunner;
    }
    this._session = remoteSession;
    this._services = {
      ...services,
      resourceLoader,
      extensionRunner,
    };
    this.rebindSession = null;
    this.beforeSessionInvalidate = null;
    // 设置 session 对 runtime 组件的引用
    const sm = new RemoteSessionManager(remoteSession._sid, remoteSession);
    if (services.cwd) sm.setCwd(services.cwd);
    remoteSession.sessionManager = sm;
    remoteSession.settingsManager = services.settingsManager;
    remoteSession.modelRegistry = services.modelRegistry;
    remoteSession.extensionRunner = extensionRunner;
    remoteSession.resourceLoader = resourceLoader;
  }
  get session() { return this._session; }
  get services() { return this._services; }
  get modelFallbackMessage() { return undefined; }
  get cwd() { return this._services.cwd; }
  get diagnostics() { return []; }

  setRebindSession(fn) { this.rebindSession = fn; }
  setBeforeSessionInvalidate(fn) { this.beforeSessionInvalidate = fn; }

  async dispose() { this._session.dispose(); }
  async newSession(_options) { return { cancelled: false }; }
  async fork(_entryId, _options) { return { cancelled: false }; }
  async switchSession(_sessionPath, _options) { return { cancelled: false }; }
  async importFromJsonl(_inputPath, _cwdOverride) { throw new Error("import not supported in remote mode"); }
}

export { RemoteSession, RemoteSessionManager, RemoteSessionRuntime, RemoteExtensionRunner, RemoteResourceLoader, initAttachVisualGlobals };
