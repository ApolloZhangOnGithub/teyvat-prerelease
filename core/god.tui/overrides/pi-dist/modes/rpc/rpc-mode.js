/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */
import * as crypto from "node:crypto";
import { flushRawStdout, takeOverStdout, waitForRawStdoutBackpressure, writeRawStdout, } from "../../core/output-guard.js";
import { killTrackedDetachedChildren } from "../../utils/shell.js";
import { theme } from "../interactive/theme/theme.js";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.js";
// 2026-12-18 daemon 化阶段 0（PROPOSAL 043）：Unix socket 多客户端传输
import * as net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(runtimeHost) {
    takeOverStdout();
    let session = runtimeHost.session;
    let unsubscribe;
    let unsubscribeBackpressure;
    // ── 2026-12-18 daemon 化阶段 0（PROPOSAL 043）：`--listen unix://<sock>` 多客户端 JSONL socket ──
    // 默认（没有 --listen）行为与原来完全一致：stdin/stdout JSONL 单客户端。
    // 有 --listen 时：Unix socket server，多客户端连接；事件广播所有连接，命令响应按 id 只回发起连接；
    //   stdin EOF 不 shutdown（daemon 常驻）；stdio 通道仍可用（兼容 one-shot 客户端）。
    const listenSpec = (() => {
        const a = process.argv;
        for (let i = 0; i < a.length; i++) {
            if (a[i] === "--listen" && a[i + 1]) return a[i + 1];
            if (a[i].startsWith("--listen=")) return a[i].slice("--listen=".length);
        }
        return process.env.PAIMON_RPC_LISTEN || null;
    })();
    const listenMode = !!listenSpec;
    const sockPath = listenSpec ? String(listenSpec).replace(/^unix:\/\//, "") : null;
    const connections = new Set();
    const responseOwner = new Map(); // command.id → 发起该命令的连接（响应定向，事件广播）
    let rpcServer = null;
    // 2026-12-18 PROPOSAL 044 Stage B：listenMode 单调事件序号 + 500 条环形补帧缓冲 + 35ms 流式合帧
    let eventSeq = 0;
    const EVENT_RING_MAX = 500;
    const eventRing = [];
    let pendingUpdateEvent = null;
    let updateFlushTimer = null;
    const broadcastPayload = (ev) => {
        const stamped = (ev && typeof ev === "object" && ev.type !== "response")
            ? { ...ev, seq: ++eventSeq, ts: ev.ts || Date.now() }
            : ev;
        if (stamped && stamped.seq) {
            eventRing.push(stamped);
            if (eventRing.length > EVENT_RING_MAX) eventRing.shift();
        }
        let payload;
        try { payload = serializeJsonLine(stamped); } catch { return; }
        for (const c of connections) {
            try { c.write(payload); } catch { connections.delete(c); }
        }
    };
    const flushPendingUpdate = () => {
        if (updateFlushTimer) { clearTimeout(updateFlushTimer); updateFlushTimer = null; }
        if (pendingUpdateEvent) {
            const ev = pendingUpdateEvent;
            pendingUpdateEvent = null;
            broadcastPayload(ev);
        }
    };
    const output = (obj) => {
        if (!listenMode) {
            writeRawStdout(serializeJsonLine(obj));
            return;
        }
        if (obj && obj.type === "response" && obj.id !== undefined && responseOwner.has(obj.id)) {
            const owner = responseOwner.get(obj.id);
            responseOwner.delete(obj.id);
            let payload;
            try { payload = serializeJsonLine(obj); } catch { return; }
            try { owner.write(payload); } catch { connections.delete(owner); }
            return;
        }
        if (obj && obj.type === "message_update") {
            const subType = obj.assistantMessageEvent && obj.assistantMessageEvent.type;
            const isCoalesceableDelta = subType === "text_delta" || subType === "thinking_delta" || subType === "toolcall_delta" || subType === "tool_use_delta";
            if (isCoalesceableDelta) {
                pendingUpdateEvent = obj;
                if (!updateFlushTimer) {
                    updateFlushTimer = setTimeout(flushPendingUpdate, 35);
                    if (updateFlushTimer.unref) updateFlushTimer.unref();
                }
                return;
            }
        }
        flushPendingUpdate();
        broadcastPayload(obj);
    };
    if (listenMode && globalThis.__teyvatRpcBridge && typeof globalThis.__teyvatRpcBridge.setEmit === "function") {
        globalThis.__teyvatRpcBridge.setEmit((ev) => output(ev));
    }
    const success = (id, command, data) => {
        if (data === undefined) {
            return { id, type: "response", command, success: true };
        }
        return { id, type: "response", command, success: true, data };
    };
    const error = (id, command, message) => {
        return { id, type: "response", command, success: false, error: message };
    };
    // Pending extension UI requests waiting for response
    const pendingExtensionRequests = new Map();
    // Shutdown request flag
    let shutdownRequested = false;
    let shuttingDown = false;
    const signalCleanupHandlers = [];
    /** Helper for dialog methods with signal/timeout support */
    function createDialogPromise(opts, defaultValue, request, parseResponse) {
        if (opts?.signal?.aborted)
            return Promise.resolve(defaultValue);
        const id = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            let timeoutId;
            const cleanup = () => {
                if (timeoutId)
                    clearTimeout(timeoutId);
                opts?.signal?.removeEventListener("abort", onAbort);
                pendingExtensionRequests.delete(id);
            };
            const onAbort = () => {
                cleanup();
                resolve(defaultValue);
            };
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
            if (opts?.timeout) {
                timeoutId = setTimeout(() => {
                    cleanup();
                    resolve(defaultValue);
                }, opts.timeout);
            }
            pendingExtensionRequests.set(id, {
                resolve: (response) => {
                    cleanup();
                    resolve(parseResponse(response));
                },
                reject,
            });
            output({ type: "extension_ui_request", id, ...request });
        });
    }
    /**
     * Create an extension UI context that uses the RPC protocol.
     */
    const createExtensionUIContext = () => ({
        select: (title, options, opts) => createDialogPromise(opts, undefined, { method: "select", title, options, timeout: opts?.timeout }, (r) => "cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
        confirm: (title, message, opts) => createDialogPromise(opts, false, { method: "confirm", title, message, timeout: opts?.timeout }, (r) => "cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false),
        input: (title, placeholder, opts) => createDialogPromise(opts, undefined, { method: "input", title, placeholder, timeout: opts?.timeout }, (r) => "cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
        notify(message, type) {
            // Fire and forget - no response needed
            output({
                type: "extension_ui_request",
                id: crypto.randomUUID(),
                method: "notify",
                message,
                notifyType: type,
            });
        },
        onTerminalInput() {
            // Raw terminal input not supported in RPC mode
            return () => { };
        },
        setStatus(key, text) {
            // Fire and forget - no response needed
            output({
                type: "extension_ui_request",
                id: crypto.randomUUID(),
                method: "setStatus",
                statusKey: key,
                statusText: text,
            });
        },
        setWorkingMessage(_message) {
            // Working message not supported in RPC mode - requires TUI loader access
        },
        setWorkingVisible(_visible) {
            // Working visibility not supported in RPC mode - requires TUI loader access
        },
        setWorkingIndicator(_options) {
            // Working indicator customization not supported in RPC mode - requires TUI loader access
        },
        setHiddenThinkingLabel(_label) {
            // Hidden thinking label not supported in RPC mode - requires TUI message rendering access
        },
        setWidget(key, content, options) {
            // Only support string arrays in RPC mode - factory functions are ignored
            if (content === undefined || Array.isArray(content)) {
                output({
                    type: "extension_ui_request",
                    id: crypto.randomUUID(),
                    method: "setWidget",
                    widgetKey: key,
                    widgetLines: content,
                    widgetPlacement: options?.placement,
                });
            }
            // Component factories are not supported in RPC mode - would need TUI access
        },
        setFooter(_factory) {
            // Custom footer not supported in RPC mode - requires TUI access
        },
        setHeader(_factory) {
            // Custom header not supported in RPC mode - requires TUI access
        },
        setTitle(title) {
            // Fire and forget - host can implement terminal title control
            output({
                type: "extension_ui_request",
                id: crypto.randomUUID(),
                method: "setTitle",
                title,
            });
        },
        async custom() {
            // Custom UI not supported in RPC mode
            return undefined;
        },
        pasteToEditor(text) {
            // Paste handling not supported in RPC mode - falls back to setEditorText
            this.setEditorText(text);
        },
        setEditorText(text) {
            // Fire and forget - host can implement editor control
            output({
                type: "extension_ui_request",
                id: crypto.randomUUID(),
                method: "set_editor_text",
                text,
            });
        },
        getEditorText() {
            // Synchronous method can't wait for RPC response
            // Host should track editor state locally if needed
            return "";
        },
        async editor(title, prefill) {
            const id = crypto.randomUUID();
            return new Promise((resolve, reject) => {
                pendingExtensionRequests.set(id, {
                    resolve: (response) => {
                        if ("cancelled" in response && response.cancelled) {
                            resolve(undefined);
                        }
                        else if ("value" in response) {
                            resolve(response.value);
                        }
                        else {
                            resolve(undefined);
                        }
                    },
                    reject,
                });
                output({ type: "extension_ui_request", id, method: "editor", title, prefill });
            });
        },
        addAutocompleteProvider() {
            // Autocomplete provider composition is not supported in RPC mode
        },
        setEditorComponent() {
            // Custom editor components not supported in RPC mode
        },
        getEditorComponent() {
            // Custom editor components not supported in RPC mode
            return undefined;
        },
        get theme() {
            return theme;
        },
        getAllThemes() {
            return [];
        },
        getTheme(_name) {
            return undefined;
        },
        setTheme(_theme) {
            // Theme switching not supported in RPC mode
            return { success: false, error: "Theme switching not supported in RPC mode" };
        },
        getToolsExpanded() {
            // Tool expansion not supported in RPC mode - no TUI
            return false;
        },
        setToolsExpanded(_expanded) {
            // Tool expansion not supported in RPC mode - no TUI
        },
    });
    runtimeHost.setRebindSession(async () => {
        await rebindSession();
    });
    const rebindSession = async () => {
        session = runtimeHost.session;
        await session.bindExtensions({
            uiContext: createExtensionUIContext(),
            mode: "rpc",
            commandContextActions: {
                waitForIdle: () => session.waitForIdle(),
                newSession: async (options) => runtimeHost.newSession(options),
                fork: async (entryId, forkOptions) => {
                    const result = await runtimeHost.fork(entryId, forkOptions);
                    return { cancelled: result.cancelled };
                },
                navigateTree: async (targetId, options) => {
                    const result = await session.navigateTree(targetId, {
                        summarize: options?.summarize,
                        customInstructions: options?.customInstructions,
                        replaceInstructions: options?.replaceInstructions,
                        label: options?.label,
                    });
                    return { cancelled: result.cancelled };
                },
                switchSession: async (sessionPath, options) => {
                    return runtimeHost.switchSession(sessionPath, options);
                },
                reload: async () => {
                    await session.reload();
                },
            },
            shutdownHandler: () => {
                shutdownRequested = true;
            },
            onError: (err) => {
                output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
            },
        });
        unsubscribe?.();
        unsubscribeBackpressure?.();
        unsubscribe = session.subscribe((event) => {
            output(event);
            if (event.type === "agent_settled") {
                void checkShutdownRequested();
            }
        });
        unsubscribeBackpressure = session.agent.subscribe(async () => {
            await waitForRawStdoutBackpressure();
        });
    };
    const registerSignalHandlers = () => {
        const signals = ["SIGTERM"];
        if (process.platform !== "win32") {
            signals.push("SIGHUP");
        }
        for (const signal of signals) {
            const handler = () => {
                killTrackedDetachedChildren();
                void shutdown(signal === "SIGHUP" ? 129 : 143, signal);
            };
            process.on(signal, handler);
            signalCleanupHandlers.push(() => process.off(signal, handler));
        }
    };
    await rebindSession();
    registerSignalHandlers();
    // Handle a single command
    const handleCommand = async (command) => {
        const id = command.id;
        switch (command.type) {
            // =================================================================
            // Prompting
            // =================================================================
            case "prompt": {
                // Start prompt handling immediately, but emit the authoritative response only after
                // prompt preflight succeeds. Queued and immediately handled prompts also count as success.
                let preflightSucceeded = false;
                void session
                    .prompt(command.message, {
                    images: command.images,
                    streamingBehavior: command.streamingBehavior,
                    source: "rpc",
                    preflightResult: (didSucceed) => {
                        if (didSucceed) {
                            preflightSucceeded = true;
                            output(success(id, "prompt"));
                        }
                    },
                })
                    .catch((e) => {
                    if (!preflightSucceeded) {
                        output(error(id, "prompt", e.message));
                    }
                });
                return undefined;
            }
            case "steer": {
                await session.steer(command.message, command.images);
                return success(id, "steer");
            }
            case "follow_up": {
                await session.followUp(command.message, command.images);
                return success(id, "follow_up");
            }
            case "abort": {
                await session.abort();
                return success(id, "abort");
            }
            case "new_session": {
                const options = command.parentSession ? { parentSession: command.parentSession } : undefined;
                const result = await runtimeHost.newSession(options);
                if (!result.cancelled) {
                    await rebindSession();
                }
                return success(id, "new_session", result);
            }
            // =================================================================
            // State
            // =================================================================
            case "get_state": {
                const state = {
                    model: session.model,
                    thinkingLevel: session.thinkingLevel,
                    isStreaming: session.isStreaming,
                    isCompacting: session.isCompacting,
                    steeringMode: session.steeringMode,
                    followUpMode: session.followUpMode,
                    sessionFile: session.sessionFile,
                    sessionId: session.sessionId,
                    sessionName: session.sessionName,
                    autoCompactionEnabled: session.autoCompactionEnabled,
                    messageCount: session.messages.length,
                    pendingMessageCount: session.pendingMessageCount,
                };
                return success(id, "get_state", state);
            }
            // =================================================================
            // Model
            // =================================================================
            case "set_model": {
                const models = await session.modelRegistry.getAvailable();
                const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
                if (!model) {
                    return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
                }
                await session.setModel(model);
                try { globalThis.__teyvatRpcBridge?.emitStatusPatch?.(session, true); } catch (e) { /* bridge 未装忽略 */ }
                return success(id, "set_model", model);
            }
            case "cycle_model": {
                const result = await session.cycleModel();
                if (!result) {
                    return success(id, "cycle_model", null);
                }
                return success(id, "cycle_model", result);
            }
            case "get_available_models": {
                const models = await session.modelRegistry.getAvailable();
                return success(id, "get_available_models", { models });
            }
            // =================================================================
            // Thinking
            // =================================================================
            case "set_thinking_level": {
                session.setThinkingLevel(command.level);
                try { globalThis.__teyvatRpcBridge?.emitStatusPatch?.(session, true); } catch (e) { /* bridge 未装忽略 */ }
                return success(id, "set_thinking_level");
            }
            case "cycle_thinking_level": {
                const level = session.cycleThinkingLevel();
                if (!level) {
                    return success(id, "cycle_thinking_level", null);
                }
                return success(id, "cycle_thinking_level", { level });
            }
            // =================================================================
            // Queue Modes
            // =================================================================
            case "set_steering_mode": {
                session.setSteeringMode(command.mode);
                return success(id, "set_steering_mode");
            }
            case "set_follow_up_mode": {
                session.setFollowUpMode(command.mode);
                return success(id, "set_follow_up_mode");
            }
            // =================================================================
            // Compaction
            // =================================================================
            case "compact": {
                const result = await session.compact(command.customInstructions);
                return success(id, "compact", result);
            }
            case "set_auto_compaction": {
                session.setAutoCompactionEnabled(command.enabled);
                return success(id, "set_auto_compaction");
            }
            // =================================================================
            // Retry
            // =================================================================
            case "set_auto_retry": {
                session.setAutoRetryEnabled(command.enabled);
                return success(id, "set_auto_retry");
            }
            case "abort_retry": {
                session.abortRetry();
                return success(id, "abort_retry");
            }
            // =================================================================
            // Bash
            // =================================================================
            case "bash": {
                const result = await session.executeBash(command.command, undefined, {
                    excludeFromContext: command.excludeFromContext,
                });
                return success(id, "bash", result);
            }
            case "abort_bash": {
                session.abortBash();
                return success(id, "abort_bash");
            }
            // =================================================================
            // Session
            // =================================================================
            case "get_session_stats": {
                const stats = session.getSessionStats();
                return success(id, "get_session_stats", stats);
            }
            case "export_html": {
                const path = await session.exportToHtml(command.outputPath);
                return success(id, "export_html", { path });
            }
            case "switch_session": {
                const result = await runtimeHost.switchSession(command.sessionPath);
                if (!result.cancelled) {
                    await rebindSession();
                }
                return success(id, "switch_session", result);
            }
            case "fork": {
                const result = await runtimeHost.fork(command.entryId);
                if (!result.cancelled) {
                    await rebindSession();
                }
                return success(id, "fork", { text: result.selectedText, cancelled: result.cancelled });
            }
            case "clone": {
                const leafId = session.sessionManager.getLeafId();
                if (!leafId) {
                    return error(id, "clone", "Cannot clone session: no current entry selected");
                }
                const result = await runtimeHost.fork(leafId, { position: "at" });
                if (!result.cancelled) {
                    await rebindSession();
                }
                return success(id, "clone", { cancelled: result.cancelled });
            }
            case "get_fork_messages": {
                const messages = session.getUserMessagesForForking();
                return success(id, "get_fork_messages", { messages });
            }
            case "get_entries": {
                const sessionManager = session.sessionManager;
                let entries = sessionManager.getEntries();
                if (command.since !== undefined) {
                    const sinceIndex = entries.findIndex((e) => e.id === command.since);
                    if (sinceIndex === -1) {
                        return error(id, "get_entries", `Entry not found: ${command.since}`);
                    }
                    entries = entries.slice(sinceIndex + 1);
                }
                return success(id, "get_entries", { entries, leafId: sessionManager.getLeafId() });
            }
            case "get_tree": {
                const sessionManager = session.sessionManager;
                return success(id, "get_tree", { tree: sessionManager.getTree(), leafId: sessionManager.getLeafId() });
            }
            case "get_last_assistant_text": {
                const text = session.getLastAssistantText();
                return success(id, "get_last_assistant_text", { text });
            }
            case "set_session_name": {
                const name = command.name.trim();
                if (!name) {
                    return error(id, "set_session_name", "Session name cannot be empty");
                }
                session.setSessionName(name);
                return success(id, "set_session_name");
            }
            // =================================================================
            // Messages
            // =================================================================
            case "get_messages": {
                return success(id, "get_messages", { messages: session.messages });
            }
            // =================================================================
            // Commands (available for invocation via prompt)
            // =================================================================
            case "get_commands": {
                const commands = [];
                for (const command of session.extensionRunner.getRegisteredCommands()) {
                    commands.push({
                        name: command.invocationName,
                        description: command.description,
                        source: "extension",
                        sourceInfo: command.sourceInfo,
                    });
                }
                for (const template of session.promptTemplates) {
                    commands.push({
                        name: template.name,
                        description: template.description,
                        source: "prompt",
                        sourceInfo: template.sourceInfo,
                    });
                }
                for (const skill of session.resourceLoader.getSkills().skills) {
                    commands.push({
                        name: `skill:${skill.name}`,
                        description: skill.description,
                        source: "skill",
                        sourceInfo: skill.sourceInfo,
                    });
                }
                return success(id, "get_commands", { commands });
            }
            // =================================================================
            // PROPOSAL 044 Stage B：TEYVAT 领域协议（单次快照 / 斜杠命令 / 补帧）
            // =================================================================
            case "get_teyvat_snapshot": {
                const bridge = globalThis.__teyvatRpcBridge;
                if (bridge && typeof bridge.getSnapshot === "function") {
                    const snap = bridge.getSnapshot(session);
                    return success(id, "get_teyvat_snapshot", { ...snap, lastSeq: eventSeq });
                }
                const allMsgs = session.messages || [];
                return success(id, "get_teyvat_snapshot", {
                    sid: process.env.PAIMON_AGENT_ID || session.sessionId,
                    name: process.env.PAIMON_AGENT_NAME || session.sessionId,
                    version: process.env.PAIMON_CURRENT_VERSION || "",
                    cwd: session.sessionManager.getCwd(),
                    sessionFile: session.sessionManager.getSessionFile(),
                    sessionName: session.sessionManager.getSessionName(),
                    isStreaming: session.isStreaming,
                    model: session.model,
                    thinkingLevel: session.thinkingLevel,
                    contextUsage: { promptTokens: 0, contextWindow: session.model?.contextWindow || 0, pct: 0, updatedAt: Date.now() },
                    heartState: { kind: globalThis.__genshinHeartState || "working", reason: "" },
                    bgCount: globalThis.__genshinBgCount || 0,
                    routedProvider: null,
                    activeTools: [],
                    slashCommands: [],
                    messageCount: allMsgs.length,
                    recentMessages: allMsgs.slice(-200),
                    lastSeq: eventSeq,
                });
            }
            case "slash_command": {
                const raw = String(command.raw || "");
                const bridge = globalThis.__teyvatRpcBridge;
                if (bridge && typeof bridge.handleSlashCommand === "function") {
                    const res = await bridge.handleSlashCommand(raw, session);
                    return res.handled ? success(id, "slash_command", res) : error(id, "slash_command", res.error || "slash command failed");
                }
                return error(id, "slash_command", "rpc-bridge not installed");
            }
            case "replay_events": {
                const afterSeq = Number(command.afterSeq || 0);
                const events = eventRing.filter((e) => e && e.seq > afterSeq);
                return success(id, "replay_events", { events, lastSeq: eventSeq });
            }
            default: {
                const unknownCommand = command;
                return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
            }
        }
    };
    /**
     * Check if shutdown was requested and perform shutdown if so.
     * Called after handling each command when waiting for the next command.
     */
    let detachInput = () => { };
    async function shutdown(exitCode = 0, signal) {
        if (shuttingDown) {
            process.exit(exitCode);
        }
        shuttingDown = true;
        for (const cleanup of signalCleanupHandlers) {
            cleanup();
        }
        unsubscribe?.();
        unsubscribeBackpressure?.();
        // 2026-12-18 daemon 阶段 0 + PROPOSAL 044 Stage A/B：关闭 socket server、清理连接与 bridge emit
        if (updateFlushTimer) { clearTimeout(updateFlushTimer); updateFlushTimer = null; }
        pendingUpdateEvent = null;
        try { globalThis.__teyvatRpcBridge?.setEmit?.(null); } catch { /* 清理 bridge emit */ }
        try { rpcServer?.close(); } catch { /* server 已关/未开：忽略 */ }
        for (const c of connections) { try { c.destroy(); } catch { /* 连接已断：忽略 */ } }
        connections.clear();
        responseOwner.clear();
        if (listenMode && sockPath) {
            try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch { /* sock 已删：忽略 */ }
        }
        await runtimeHost.dispose();
        detachInput();
        process.stdin.pause();
        if (signal !== "SIGTERM") {
            await flushRawStdout();
        }
        process.exit(exitCode);
    }
    async function checkShutdownRequested() {
        if (!shutdownRequested)
            return;
        await shutdown();
    }
    const handleInputLine = async (line, conn) => {
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch (parseError) {
            output(error(undefined, "parse", `Failed to parse command: ${parseError instanceof Error ? parseError.message : String(parseError)}`));
            await waitForRawStdoutBackpressure();
            return;
        }
        // Handle extension UI responses BEFORE recording responseOwner (otherwise leaks an entry per UI dialog)
        if (typeof parsed === "object" &&
            parsed !== null &&
            "type" in parsed &&
            parsed.type === "extension_ui_response") {
            const response = parsed;
            const pending = pendingExtensionRequests.get(response.id);
            if (pending) {
                pendingExtensionRequests.delete(response.id);
                pending.resolve(response);
                // PROPOSAL 044 Stage B：广播 ui_request_resolved，通知其他附着客户端关闭重复弹窗
                if (listenMode) {
                    output({ type: "teyvat:ui_request_resolved", id: response.id });
                }
            }
            return;
        }
        // daemon 阶段 0：记下命令的发起连接（响应按 id 定向回去；事件仍广播）
        if (conn && parsed && typeof parsed === "object" && parsed.id !== undefined) {
            responseOwner.set(parsed.id, conn);
        }
        const command = parsed;
        try {
            const response = await handleCommand(command);
            if (response) {
                output(response);
                await waitForRawStdoutBackpressure();
            }
            await checkShutdownRequested();
        }
        catch (commandError) {
            output(error(command.id, command.type, commandError instanceof Error ? commandError.message : String(commandError)));
            await waitForRawStdoutBackpressure();
        }
    };
    const onInputEnd = () => {
        // daemon 阶段 0：listen 模式下 stdin EOF 不等于会话结束（等 socket 客户端）
        if (listenMode) return;
        void shutdown();
    };
    process.stdin.on("end", onInputEnd);
    detachInput = (() => {
        const detachJsonl = attachJsonlLineReader(process.stdin, (line) => {
            void handleInputLine(line, null);
        });
        return () => {
            detachJsonl();
            process.stdin.off("end", onInputEnd);
        };
    })();
    // ── daemon 阶段 0：Unix socket server（JSONL over socket，多客户端）──
    if (listenMode && sockPath) {
        try {
            fs.mkdirSync(path.dirname(sockPath), { recursive: true });
            try { if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath); } catch { /* stale socket 清理失败 → listen() 会报错 */ }
            rpcServer = net.createServer((sock) => {
                connections.add(sock);
                sock.setEncoding("utf8");
                let buf = "";
                const MAX_RPC_LINE = 16 * 1024 * 1024;
                sock.on("data", (chunk) => {
                    buf += chunk;
                    if (buf.length > MAX_RPC_LINE) {
                        buf = "";
                        sock.destroy();
                        return;
                    }
                    let nl;
                    while ((nl = buf.indexOf("\n")) >= 0) {
                        const line = buf.slice(0, nl).trim();
                        buf = buf.slice(nl + 1);
                        if (line) void handleInputLine(line, sock);
                    }
                });
                const drop = () => {
                    connections.delete(sock);
                    for (const [rid, owner] of responseOwner) {
                        if (owner === sock) responseOwner.delete(rid);
                    }
                };
                sock.on("close", drop);
                sock.on("error", drop);
            });
            rpcServer.on("error", (e) => {
                process.stderr.write(`[rpc-mode] listen ${sockPath} failed: ${e?.message || e}\n`);
            });
            const prevUmask = process.umask(0o077);
            rpcServer.listen(sockPath, () => {
                process.umask(prevUmask);
                try { fs.chmodSync(sockPath, 0o600); } catch { /* 权限收紧失败不致命 */ }
                process.stderr.write(`[rpc-mode] listening unix://${sockPath}\n`);
            });
        } catch (e) {
            process.stderr.write(`[rpc-mode] listen setup error: ${e?.message || e}\n`);
        }
    }
    // Keep process alive forever
    return new Promise(() => { });
}
//# sourceMappingURL=rpc-mode.js.map