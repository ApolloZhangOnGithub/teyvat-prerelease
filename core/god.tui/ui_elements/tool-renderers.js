// tool-renderers.js — 纯前端工具与自定义消息渲染注册表（PROPOSAL 044 Stage A/C）
// 零器官依赖：不 import 任何 spirit.bio.organs/*，只依赖 ./blocks_nongod.js 与 @earendil-works/pi-tui。
// 部署目标：$PI_DIST/modes/interactive/components/tool-renderers.js（与 blocks_nongod.js / diff.js 同目录）。
import { Container, Text } from "@earendil-works/pi-tui";
import {
  GUTTER,
  SYM,
  bulletText,
  lineNumbered,
  parseLegacyCmdDone,
  renderExecuteResult,
  renderMessage,
  renderToolCall,
  stripInlineBgTag,
  stripResultTokenMark,
} from "./blocks_nongod.js";
import { renderDiff } from "./diff.js";
import { generateDiffString } from "../../../core/tools/edit-diff.js";

function getResultContent(result) {
  return result?.details?._content || result?.content || [];
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content.filter((b) => b?.type === "text").map((b) => b.text || "").join("\n");
}

function fmtStamp(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${ms}`;
}

function fmtTime(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function emojifyTerminalSafe(s) {
  return String(s || "")
    .replace(/✅/g, "✓")
    .replace(/✔️?/g, "✓")
    .replace(/❌/g, "✗")
    .replace(/✖️?/g, "✗")
    .replace(/⚠️/g, "!")
    .replace(/🎉/g, "»")
    .replace(/🚀/g, "»")
    .replace(/🔥/g, "»")
    .replace(/🐛/g, "*")
    .replace(/💡/g, "*")
    .replace(/👍/g, "+");
}

function ordinal(n) {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

// ── 16 个 Paimon 工具纯前端渲染器 ────────────────────────────────────────────
const FRONTEND_TOOL_RENDERERS = {
  execute: {
    renderShell: "self",
    renderCall(args, theme) {
      let cmd = args?.command || (args?.action ? `${args.action}${args.id != null ? ` ${args.id}` : ""}` : "...");
      const title = String(args?.title || "").trim();
      const showSummary = globalThis.__genshinExecuteSummary === true;
      const showDot = globalThis.__genshinExecuteDot === true;
      const dotOpts = showDot ? undefined : { noDot: true };
      const label = args?.terminal === true ? "Execute(T)" : "Execute";
      if (!showSummary) {
        if (title) return renderToolCall.label(theme, label, '"' + title + '"', dotOpts);
        const cmdShort = String(cmd).split("\n")[0].slice(0, 60) + (String(cmd).length > 60 ? "…" : "");
        return renderToolCall.label(theme, label, theme.fg("dim", cmdShort), dotOpts);
      }
      if (globalThis.__genshinExecuteBreakAnd && String(cmd).includes(" && ")) {
        cmd = String(cmd).split(" && ").join(" &&\n");
      }
      const _lines = String(cmd).split("\n").filter((l) => l.trim());
      const brief = _lines.length > 3 ? _lines.slice(0, 3).join("\n") + "\n... +" + (_lines.length - 3) + " more" : String(cmd);
      return renderToolCall.detail(theme, label, title ? '"' + title + '"' : title, brief, dotOpts);
    },
    renderResult(result, _options, theme, ctx) {
      const d = result?.details || {};
      const execId = d.execId;
      const createdInfo = d.createdInfo;
      if (execId && !createdInfo) {
        const rc = d.renderText != null ? [{ type: "text", text: d.renderText }] : getResultContent(result);
        const outText = stripResultTokenMark(rc.filter((b) => b?.type === "text").map((b) => b.text).join("\n"));
        return renderExecuteResult(theme, { kind: "fast", exitCode: d.exitCode, elapsedMs: d.elapsedMs, endTs: d.endTs, output: outText });
      }
      if (execId && createdInfo) {
        return renderExecuteResult(theme, { kind: "created", created: createdInfo.created, total: createdInfo.total, terminal: d.terminal === true, tname: d.tname, recId: d.recId || execId, endTs: createdInfo.ts });
      }
      const resultMode = globalThis.__genshinExecuteResult ?? "full";
      if (resultMode === "hide") return renderMessage.silent();
      const rc0 = d.renderText != null ? [{ type: "text", text: d.renderText }] : getResultContent(result);
      const rc = rc0.map((x) => {
        if (x?.type !== "text" || typeof x.text !== "string") return x;
        let t = stripResultTokenMark(stripInlineBgTag(x.text));
        if (resultMode === "summary") {
          const ls = t.split("\n");
          if (ls.length > 5) t = ls.slice(0, 5).join("\n");
        }
        return t === x.text ? x : { ...x, text: t };
      });
      return renderMessage.output(theme, ctx, rc);
    },
  },

  read: {
    renderShell: "self",
    renderCall(args, theme) {
      const off = args?.offset ?? 1;
      const range = args?.offset !== undefined || args?.limit !== undefined
        ? `:${off}${args?.limit !== undefined ? `-${off + args.limit - 1}` : ""}`
        : "";
      return renderToolCall.label(theme, "read", `${args?.path || "?"}${range}`);
    },
    renderResult(result, _opts, t, ctx) {
      if (ctx?.isError) return renderMessage.summary(t, { isError: true }, (result?.content || [])[0]?.text);
      const text = stripResultTokenMark(textFromContent(result?.content)).trimEnd();
      const lines = text.split("\n");
      const head = lines.slice(0, 12).join("\n");
      const more = lines.length > 12 ? `\n... (${lines.length - 12} more lines, expand to view)` : "";
      return renderMessage.output(t, ctx, [{ type: "text", text: head + more }]);
    },
  },

  remove: {
    renderShell: "self",
    renderCall(args, theme) {
      return renderToolCall.detail(theme, "Remove", args?.action || "", args?.path || "");
    },
    renderResult(result, _options, theme, ctx) {
      const content = getResultContent(result);
      return renderMessage.summary(theme, ctx, content?.[0]?.text);
    },
  },

  wait: {
    renderShell: "self",
    renderCall(args, theme) {
      if (!globalThis.__genshinWaitShow) return renderMessage.silent();
      const s = args?.seconds ?? "?";
      const title = args?.title || "";
      const wu = args?.wait_for_user ? " (for user)" : "";
      const monDisplay = args?.monitor ? (args?.monitor_title ? ` monitor: ${args.monitor_title}` : ` monitor: ${args.monitor}`) : "";
      const msg = args?.message ? ` — ${args.message}` : "";
      const detail = title ? `${title} ${s}s${wu}${monDisplay}${msg}` : `${s}s${wu}${monDisplay}${msg}`;
      return renderToolCall.label(theme, "Wait", detail);
    },
    renderResult() {
      return renderMessage.silent();
    },
  },

  hibernate: {
    renderShell: "self",
    renderCall(args, theme) {
      const until = args?.until ? String(args.until).trim() : "";
      const untilStr = until ? `until ${until}` : "";
      const s = (args?.summary ?? "").trim();
      if (args?.reuse === true && !s) {
        const text = (untilStr ? untilStr + " " : "") + "(reused hibernate message)";
        return bulletText("✻", text);
      }
      const text = ((untilStr ? untilStr + " " : "") + (s || "hibernating")).trim();
      return bulletText("✻", text);
    },
    renderResult(result, _opts, t, ctx) {
      const text = (result?.content || [])[0]?.text || "";
      const isErr = ctx?.isError || /^(ERR:|还有|禁止|请先)/.test(text);
      if (isErr) return renderMessage.summary(t, { isError: true }, text);
      return renderMessage.silent();
    },
  },

  social: {
    renderShell: "self",
    renderCall(args, theme) {
      const a = args?.action ?? "";
      if (a === "send") {
        const toName = String(args?.to ?? "");
        const isChan = toName.startsWith("public:") || toName.startsWith("group:");
        const toDisplay = isChan
          ? `(${theme.fg("room", toName.replace(/^(public|group):/, ""))})`
          : (toName ? theme.fg("accent", toName) : "");
        const modeWord = args?.mode === "queue" ? "queue" : "interrupt";
        const article = /^[aeiou]/i.test(modeWord) ? "an" : "a";
        const title = isChan
          ? `send ${article} ${modeWord} message in ${toDisplay}`.trim()
          : `send ${article} ${modeWord} message to ${toDisplay}`.trim();
        return renderToolCall.detail(theme, "Social", title, "");
      }
      if (a === "public" && args?.gop === "send" && args?.gid) {
        const mw = args?.mode === "queue" ? "queue" : "interrupt";
        const art = /^[aeiou]/i.test(mw) ? "an" : "a";
        return renderToolCall.detail(theme, "Social", `send ${art} ${mw} message in (${theme.fg("room", String(args.gid))})`, "");
      }
      const d = a === "focus" ? (args?.mode ?? "")
        : a === "group" ? `${args?.gop ?? ""}${args?.gname || args?.gid ? ` ${args?.gname || args?.gid}` : ""}`
        : a === "public" ? `${args?.gop ?? ""}${args?.gid || args?.gname ? ` ${args?.gid || args?.gname}` : ""}`
        : a === "check-message" ? `${args?.gid ?? "new"}${args?.text ? ` ${args.text}` : ""}`
        : "";
      return renderToolCall.label(theme, "Social", [a, d].filter(Boolean).join(" "));
    },
    renderResult(result, _opts, theme, ctx) {
      const d = result?.details || {};
      const text = result?.details?._content?.[0]?.text ?? result?.content?.[0]?.text ?? "";
      if (ctx?.isError) return renderMessage.summary(theme, { isError: true }, text || "error");
      if (d.social) {
        if (d.action === "list" && d.markdown && text) return renderMessage.markdown(theme, ctx, [{ type: "text", text }]);
        const indent = " ".repeat(GUTTER);
        const tsStr = fmtStamp(d.ts || Date.now());
        const c = new Container();
        const a = d.action;
        let summary = a || "done";
        if (a === "send") {
          if (d.count === 1 && d.modeUsed && !d.chanId) {
            const name = d.targetName ?? d.target ?? "?";
            const sid = d.targetSid;
            summary = `Sent and ${theme.bold(d.modeUsed)} ${theme.fg("accent", String(name))}${sid ? ` (${sid})` : ""}`;
          } else if (d.chanId) {
            summary = `Sent a message in ${theme.fg("room", String(d.chanName ?? d.chanId))} (${theme.fg("room", String(d.chanId))})`;
          } else {
            summary = d.count === 1 ? `Sent to ${theme.fg("accent", d.targetDisplay ?? d.target ?? "?")}` : `Sent to ${theme.bold(String(d.count))} receivers`;
          }
        } else if (a === "list") summary = `Agents ${theme.bold(String(d.count ?? 0))}`;
        else if (a === "inbox") summary = `${d.count ? theme.bold(String(d.count)) : "No"} message${d.count === 1 ? "" : "s"}`;
        else if (a === "focus") summary = `focus ${theme.fg("accent", d.mode ?? "")}`;
        else if (a === "group") summary = `Group ${d.gop || ""}${d.count ? ` · ${theme.bold(String(d.count))} receivers` : ""}`;
        else if (a === "public") {
          const g = String(d.gop ?? "");
          const tag = d.roomName ? `${d.roomName}${d.roomId ? ` (${d.roomId})` : ""}` : (d.roomId ? String(d.roomId) : "");
          if (g === "create") summary = `create ${tag} · ${theme.bold(String(d.count ?? 0))} members`;
          else if (g === "list") summary = `${theme.bold(String(d.count ?? 0))} room(s)`;
          else if (g === "join") summary = `join ${theme.fg("room", tag)} as ${theme.fg("accent", String(d.memberName ?? ""))}`;
          else if (g === "leave") summary = `leave ${tag} · ${theme.bold(String(d.count ?? 0))} members left`;
          else if (g === "send") summary = `Sent a message in ${theme.fg("room", String(d.roomName ?? d.roomId ?? ""))} (${theme.fg("room", String(d.roomId ?? ""))})`;
          else if (g === "history") summary = `${tag} · ${theme.bold(String(d.count ?? 0))} msg`;
          else if (g === "rename") summary = `rename ${theme.fg("accent", String(d.oldName ?? ""))} → ${theme.fg("accent", String(d.roomName ?? ""))} (${d.roomId ?? ""})`;
          else if (g === "dissolve") summary = `dissolve ${tag} · notified ${theme.bold(String(d.count ?? 0))}`;
          else if (g === "mute" || g === "manage") summary = `set mute(${tag}) = ${d.mute ? "on" : "off"}${d.at_mute ? " +@mute" : ""}`;
          else summary = `${g} ${tag}`;
        } else if (a === "check-message") summary = `${d.unread !== undefined ? `${theme.bold(String(d.unread))} new / ` : ""}${theme.bold(String(d.count ?? 0))} msg`;
        c.addChild(new Text(indent + theme.fg("dim", SYM.result + "  ") + summary + "  " + theme.fg("dim", `[${tsStr}]`), 0, 0));
        if ((a === "send" || (a === "public" && d.gop === "send")) && d.text) {
          c.addChild(new Text(indent + "  " + d.text, 0, 0));
        }
        const skipLines = a === "send" && d.count === 1;
        for (const ln of (skipLines ? [] : (d.lines || []))) {
          c.addChild(new Text(indent + "  " + ln, 0, 0));
        }
        if (a === "global" && text && text !== "(无设备)") {
          for (const ln of String(text).split("\n")) c.addChild(new Text(indent + "  " + ln, 0, 0));
        }
        return c;
      }
      if (!text) return renderMessage.silent();
      return renderMessage.output(theme, ctx, [{ type: "text", text }]);
    },
  },

  amem: {
    renderShell: "self",
    renderCall(args, theme) {
      const a = args?.action || "";
      const phase = args?.hash_key ? theme.fg("success", "apply") : a === "fetch" || a === "mark_enter" || a === "mark_exit" || a === "memory-reboot" ? "" : theme.fg("warning", "check");
      const title = args?.title || args?.summary || "";
      const phaseStr = phase ? `${a} [${phase}]` : a;
      const detail = title ? `${phaseStr} ${title}` : phaseStr;
      return renderToolCall.label(theme, "Amem", detail);
    },
    renderResult(result, _options, theme, ctx) {
      const raw = getResultContent(result)?.[0]?.text || "";
      const isErr = !!(ctx?.isError || result?.isError) || /^ERR:/.test(raw);
      if (!raw || isErr) {
        return renderMessage.summary(theme, { ...ctx, isError: true }, raw.replace(/^amem\s+\w+:\s*/, ""));
      }
      const amemDisplay = globalThis.__genshinAmemDisplay ?? "show";
      if (amemDisplay === "hide") return renderMessage.silent();
      const indent = " ".repeat(GUTTER);
      const c = new Container();
      const lines = raw.split("\n").filter((l) => l.trim());
      const firstLine = lines[0] || "";
      const a = (firstLine.match(/^amem\s+([a-z_]+)/i)?.[1] || "").toLowerCase();
      const verb = (a === "archive" || a === "sweep") ? "Archived" : a === "manage" ? "Managed" : a === "revert" ? "Reverted" : a === "fetch" ? "Fetched" : (a === "mark_enter" || a === "mark_exit") ? "Marked" : "";
      const tokM = raw.match(/~\s*(\d+)\s*tok/);
      const tokN = tokM ? Number(tokM[1]) : 0;
      const tokStr = Number.isFinite(tokN) && tokN > 0 ? (tokN >= 1000 ? `${(tokN / 1000).toFixed(1)}K tokens` : `${tokN} tokens`) : "";
      const summary = (verb && tokStr) ? `${verb} ${tokStr}` : firstLine
        .replace(/^amem\s+\w+\s*/, "")
        .replace(/^"[^"]*"\s*→\s*/, "")
        .replace(/\s*\([^)]*\)/, "")
        .replace(/,\s*archived\s+\S+/, "")
        .trim();
      c.addChild(new Text(indent + theme.fg("dim", SYM.result + "  ") + theme.fg("toolOutput", summary || firstLine), 0, 0));
      if (amemDisplay === "fold") return c;
      const kvPairs = [];
      const plainLines = [];
      for (let i = 1; i < lines.length; i++) {
        const ln = lines[i].trim();
        const kv = ln.match(/^([\w_]+)\s*[:：]\s*(.+)/);
        if (kv) kvPairs.push([kv[1], kv[2]]);
        else plainLines.push(ln);
      }
      if (kvPairs.length > 0) {
        const maxKeyLen = Math.max(...kvPairs.map(([k]) => k.length));
        for (const [k, v] of kvPairs) {
          c.addChild(new Text(indent + "   " + theme.fg("dim", k.padEnd(maxKeyLen)) + "  " + v, 0, 0));
        }
      }
      for (const ln of plainLines) {
        c.addChild(new Text(indent + "   " + theme.fg("dim", ln), 0, 0));
      }
      return c;
    },
  },

  intentions: {
    renderShell: "self",
    renderCall(_args, theme) {
      if (!globalThis.__genshinIntentionShow) return renderMessage.silent();
      return renderToolCall.label(theme, "Intention");
    },
    renderResult(result, _options, theme, ctx) {
      if (!globalThis.__genshinIntentionShow) return renderMessage.silent();
      const content = getResultContent(result);
      let text = stripResultTokenMark(content?.[0]?.text || "");
      if (result?.details?.action === "read") {
        if (!text || text === "(empty)") return renderMessage.silent();
        const cc = new Container();
        const lineCount = text.split("\n").filter((l) => l.trim()).length;
        const indent = " ".repeat(GUTTER);
        cc.addChild(new Text(indent + theme.fg("dim", SYM.result + "  ") + `${lineCount} lines`, 0, 0));
        const rendered = lineNumbered(text, theme);
        const contIndent = " ".repeat(GUTTER + 3);
        for (const line of rendered.split("\n")) cc.addChild(new Text(contIndent + line, 0, 0));
        return cc;
      }
      if ((ctx?.isError || result?.isError) && text) return renderMessage.summary(theme, { isError: true }, text);
      if (text === "(cleared)" || text === "(empty)" || text.startsWith("(cleared)") || text.startsWith("(empty)")) return renderMessage.silent();
      if (text && result?.details?.action === "edit") {
        const oldStr = result?.details?._old || "";
        const newStr = result?.details?._new || "";
        const oldLines = oldStr.split("\n").filter((l) => l.trim()).length;
        const newLines = newStr.split("\n").filter((l) => l.trim()).length;
        let added = newStr && !oldStr ? newLines : 0;
        let removed = oldStr && !newStr ? oldLines : 0;
        if (!added && !removed) { removed = oldLines; added = newLines; }
        const num = (n) => theme.bold(theme.fg("text", String(n)));
        const summary = `Removed ${num(removed)} intention${removed !== 1 ? "s" : ""}, added ${num(added)} intention${added !== 1 ? "s" : ""}`;
        const diff = renderDiff(generateDiffString(oldStr, newStr).diff);
        return renderMessage.output(theme, ctx, [{ type: "text", text: summary + "\n" + diff }]);
      }
      if (result?.details?.action === "write") {
        const fullText = result?.details?._full || "";
        const newLines = fullText.split("\n").filter((l) => l.trim()).length;
        const verb = result?.details?._force ? "Rewrote" : "Formed";
        const num = (n) => theme.bold(theme.fg("text", String(n)));
        const summary = `${verb} ${num(newLines)} intention${newLines !== 1 ? "s" : ""}`;
        const diff = renderDiff(generateDiffString("", fullText).diff);
        return renderMessage.output(theme, ctx, [{ type: "text", text: summary + "\n" + diff }]);
      }
      if (text) return renderMessage.output(theme, ctx, [{ type: "text", text }]);
      return renderMessage.silent();
    },
  },

  web: {
    renderShell: "self",
    renderCall(args, theme) {
      const op = args?.op || "";
      const target = op === "search" ? args?.query : op === "upload" ? args?.path : args?.url;
      return renderToolCall.detail(theme, "Web", op, String(target ?? ""));
    },
    renderResult(result, _options, theme, ctx) {
      return renderMessage.output(theme, ctx, getResultContent(result));
    },
  },

  status: {
    renderShell: "self",
    renderCall(args, theme) {
      return renderToolCall.label(theme, "status", args?.instruction || "");
    },
    renderResult(result, _opts, t, ctx) {
      if (ctx?.isError) return renderMessage.summary(t, { isError: true }, (result?.content || [])[0]?.text);
      const text = textFromContent(result?.content);
      if (result?.details?.markdown) return renderMessage.markdown(t, ctx, [{ type: "text", text }]);
      return renderMessage.output(t, ctx, [{ type: "text", text }]);
    },
  },

  help: {
    renderShell: "self",
    renderCall(args, theme) {
      return renderToolCall.label(theme, "Help", args?.name || "");
    },
    renderResult(result, _opts, theme, ctx) {
      if (ctx?.isError || result?.isError) return renderMessage.summary(theme, { isError: true }, (result?.content || [])[0]?.text);
      return renderMessage.output(theme, ctx, [{ type: "text", text: textFromContent(result?.content) }]);
    },
  },

  eyes: {
    renderShell: "self",
    renderCall(args, theme) {
      const a = args?.action ?? "ocr";
      let detail;
      if (a === "ax") detail = `${args?.app || (args?.pid ? `pid ${args.pid}` : "frontmost")}${args?.mode === "text" ? " [text]" : ""}${args?.roles ? ` roles=${args.roles}` : ""}`;
      else if (a === "ocr") detail = `${args?.path || "?"}${args?.mode === "structure" ? " [structure]" : ""}`;
      else detail = `${args?.path || "?"}${args?.model ? ` [${args.model}]` : ""}`;
      return renderToolCall.label(theme, "Eyes", `${a} ${detail}`);
    },
    renderResult(result, _opts, theme, ctx) {
      // 2026-12-20（用户）：Eyes native 成功（绿点）时下面不显示 ⎿ 内容（同 Studio 连接器）；ocr / ax 照常显示。
      if (_opts?.args?.action === "native" && !(ctx?.isError || result?.isError)) return renderMessage.silent();
      return renderMessage.output(theme, ctx, getResultContent(result));
    },
  },

  ear: {
    renderShell: "self",
    renderCall(args, theme) {
      const act = args?.action || "";
      const detail = act === "file" ? args?.path : act === "seek" ? `${args?.seconds || 0}s` : "";
      return renderToolCall.label(theme, `Ears ${act}`, detail);
    },
    renderResult(result, _options, theme, ctx) {
      const content = getResultContent(result);
      return renderMessage.summary(theme, ctx, content?.[0]?.text);
    },
  },

  mouth: {
    renderShell: "self",
    renderCall(args, theme) {
      return renderToolCall.label(theme, "Mouth", (args?.text ?? "").slice(0, 80));
    },
    renderResult() {
      return renderMessage.silent();
    },
  },

  mobile: {
    renderShell: "self",
    renderCall(args, theme) {
      return renderToolCall.detail(theme, "Mobile", "", String(args?.input ?? ""));
    },
    renderResult(result, _options, theme, ctx) {
      if (result?.details?.loading) return renderMessage.spinner();
      return renderMessage.output(theme, ctx, getResultContent(result));
    },
  },

  highlight: {
    renderShell: "self",
    renderCall(args, theme) {
      const label = args?.unpin ? "取消高亮" : `${args?.color || "?"} 染色`;
      return renderToolCall.label(theme, "Highlight", `${args?.block || "?"} ${label}`);
    },
    renderResult(result, _opts, theme, ctx) {
      return renderMessage.output(theme, ctx, getResultContent(result));
    },
  },
};

// ── 17 个自定义消息纯前端渲染器（覆盖 renderers.ts + social + ear + mobile）──
function _sysMsg(theme, body) {
  const c = new Container();
  c.addChild(new Text(theme.fg("muted", body), 0, 0));
  return c;
}

const FRONTEND_MESSAGE_RENDERERS = {
  "continuous-resume": (message, _opts, theme) => {
    const content = (message.content ?? "").toString();
    const d = message.details || {};
    if (d.recap || d.lifeRestarted) {
      const label = d.label || "Life Restarted";
      const timeStr = d.ts ? fmtTime(d.ts) : "";
      return renderMessage.alert(theme, { color: "lifeEvent" }, label + (timeStr ? ` · ${timeStr}` : ""), d.reason || "");
    }
    if (d.from === "wait" || d.from === "hibernate") {
      return renderMessage.notice(theme, d.from === "hibernate" ? "Awake" : "Resumed", content.split("\n")[0] || "");
    }
    return _sysMsg(theme, content.split("\n")[0] || "Resumed");
  },
  "sleep-wake-resume": (message, _opts, theme) => _sysMsg(theme, (message.content ?? "").toString().split("\n")[0] || "Awake"),
  "continuous-date": (message, _opts, theme) => _sysMsg(theme, (message.content ?? "").toString()),
  "memory-capacity": (message, _opts, theme) => _sysMsg(theme, (message.content ?? "").toString()),
  "memory-reminder": (message, _opts, theme) => _sysMsg(theme, (message.content ?? "").toString()),
  "display-hidden": (message, _opts, theme) => renderMessage.alert(theme, { color: "lifeEvent" }, "Display Hidden", (message.content ?? "").toString()),
  "display-shown": (message, _opts, theme) => renderMessage.alert(theme, { color: "lifeEvent" }, "Display Restored", (message.content ?? "").toString()),
  "system-error": (message, _opts, theme) => renderMessage.alert(theme, { isError: true }, "System Error", (message.content ?? "").toString()),
  "hippocampus-error": (message, _opts, theme) => renderMessage.alert(theme, { isError: true }, "Hippocampus Error", (message.content ?? "").toString()),
  "continuous-error-retry": (message, _opts, theme) => renderMessage.alert(theme, { isError: true }, "Error Retry", (message.content ?? "").toString()),
  "syntax-error": (message, _opts, theme) => renderMessage.alert(theme, { isError: true }, "Syntax Error", (message.content ?? "").toString()),
  "continuous-cmd-done": (message, _opts, theme) => {
    const raw = (message.content ?? "").toString();
    const d = message.details || {};
    if (d.cmdDone || d.execId) {
      return renderExecuteResult(theme, {
        kind: "cmd-done",
        title: d.title || d.command || "",
        exitCode: d.exitCode,
        elapsedMs: d.elapsedMs,
        endTs: d.endTs || d.ts,
        recId: d.recId || d.execId,
        output: d.renderText ?? raw,
      });
    }
    const parsed = parseLegacyCmdDone(raw);
    if (parsed) return renderExecuteResult(theme, { kind: "cmd-done", ...parsed });
    return renderMessage.notice(theme, "Result", raw);
  },
  "social-message": (message, _opts, theme) => {
    const d = message.details || {};
    const from = d.from_name || d.from || "unknown";
    const chanTag = d.chan ? `${d.chan} · ` : "";
    const mode = d.mode_used || d.mode || "";
    const atTag = d.at?.length ? ` @${d.at.join(",")}` : "";
    const tsTag = d.ts ? ` · ${fmtTime(d.ts)}` : "";
    const label = `${chanTag}${from}${atTag}${mode ? ` [${mode}]` : ""}${tsTag}`;
    const content = emojifyTerminalSafe((message.content ?? "").toString());
    const c = new Container();
    c.addChild(new Text(theme.fg("socialMessage", "➤") + " " + theme.fg("socialMessage", theme.bold(label)), 0, 0));
    if (content) {
      const rendered = lineNumbered(content, theme);
      const contIndent = " ".repeat(GUTTER);
      for (const line of rendered.split("\n")) c.addChild(new Text(contIndent + line, 0, 0));
    }
    return c;
  },
  "budget-trip": (message, _opts, theme) => {
    const d = message.details || {};
    const body = d.text || d.message || "";
    return new Text(theme.fg("warning", "◇ ") + theme.bold("Budget Alert") + (body ? " — " + body : ""), 0, 0);
  },
  "ear": (message, _opts, theme) => renderMessage.notice(theme, "Voice", (message.content ?? "").toString()),
  "mobile-notification": (message, _opts, theme) => {
    const d = message.details || {};
    const from = d.from || "unknown";
    const msgText = d.text || String(message.content || "");
    return renderMessage.alert(theme, {}, "Notification from WeChat", `  Message from ${from}: ${msgText}`);
  },
  "reminder-check": (message, _opts, theme) => renderMessage.notice(theme, "Reminder", textFromContent(message.content)),
};

export function getFrontendToolRenderer(name) {
  if (!name) return undefined;
  return FRONTEND_TOOL_RENDERERS[name] || FRONTEND_TOOL_RENDERERS[String(name).toLowerCase()];
}

export function getFrontendMessageRenderer(customType) {
  if (!customType) return undefined;
  return FRONTEND_MESSAGE_RENDERERS[customType];
}

export function listFrontendToolRendererNames() {
  return Object.keys(FRONTEND_TOOL_RENDERERS);
}

export function listFrontendMessageRendererTypes() {
  return Object.keys(FRONTEND_MESSAGE_RENDERERS);
}
