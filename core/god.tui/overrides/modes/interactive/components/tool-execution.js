import { Box, Container, getCapabilities, Image, Markdown, Spacer, Text, visibleWidth, wrapTextWithAnsi, sliceByColumn } from "@earendil-works/pi-tui";
import { createAllToolDefinitions } from "../../../core/tools/index.js";
import { getTextOutput as getRenderedTextOutput } from "../../../core/tools/render-utils.js";
import { convertToPng } from "../../../utils/image-convert.js";
import { theme, getMarkdownTheme } from "../theme/theme.js";
import { initBlockrender, dot as blockDot, renderToolCall, renderMessage, isToolError, GUTTER, SYM, fmtElapsedMs, stripResultTokenMark, extractBioclockTag } from "./blocks_nongod.js";
import { mkdirSync } from "node:fs";
import { debug } from "#gene_riboswitch";
// ESM 下 require 未定义：显式建垫片。原先裸用 require() 会在执行到时抛错，
// 而 Makefile 的 ESM 检查因 glob 失效一直没抓到（2026-07-29 修）。
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// teyvat 2026-09-13：状态点替换正则——只认行首（可带 ANSI/空白前缀）的 •/◦/⏺；WSL 下 SYM.dot 是 "*" 也要认（blocks_nongod 在 import 时已设 __genshinSYM）
const __dotRe = new RegExp("^((?:\\x1b\\[[0-9;]*m|\\s)*)[•◦⏺" + (globalThis.__genshinSYM && globalThis.__genshinSYM.dot === "*" ? "\\*" : "") + "]");
initBlockrender(Text, Container, visibleWidth, wrapTextWithAnsi, Markdown, getMarkdownTheme(), sliceByColumn);
// teyvat 2026-09-13（ISSUE 226）：状态点替换 / 行尾追加 各只留一份——此前同一段 replaceDot 在本文件复制了 3 份（第三份漏掉了"只认行首"的修复）、
// appendToLastText 复制了 2 份。递归遍历 Text/Container 树：replaceLeadingDot 只替换行首（可带 ANSI/空白前缀）的状态点；
// appendToLastText 给最后一个 Text 节点追加后缀（_waitSuffixed 防重复）。
function replaceLeadingDot(node, dotStr) {
  if (!node) return;
  if (typeof node.text === "string" && __dotRe.test(node.text)) {
    node.text = node.text.replace(__dotRe, "$1" + dotStr);
    if (typeof node.invalidate === "function") node.invalidate();
  }
  if (typeof node.children !== "undefined") for (const child of node.children) replaceLeadingDot(child, dotStr);
}
function appendToLastText(node, suffix) {
  if (!node) return false;
  if (typeof node.text === "string" && !node._waitSuffixed) {
    node.text += suffix;
    node._waitSuffixed = true;
    if (typeof node.invalidate === "function") node.invalidate();
    return true;
  }
  if (node.children) {
    for (let i = node.children.length - 1; i >= 0; i--) if (appendToLastText(node.children[i], suffix)) return true;
  }
  return false;
}
// 从文件路径推断语言（用于代码高亮）
function langFromPath(p) {
  if (!p) return undefined;
  const ext = p.split('.').pop()?.toLowerCase();
  const map = { ts:'typescript', js:'javascript', mjs:'javascript', cjs:'javascript', py:'python', sh:'bash', bash:'bash', zsh:'bash',
    json:'json', yaml:'yaml', yml:'yaml', md:'markdown', html:'html', css:'css', sql:'sql',
    rs:'rust', go:'go', java:'java', c:'c', cpp:'cpp', h:'c', hpp:'cpp', rb:'ruby', swift:'swift',
    wiki:'markdown', issue:'markdown', index:'markdown', spec:'markdown', norm:'markdown', proposal:'markdown', lesson:'markdown', chr:'markdown', dna:'markdown' };
  return map[ext] || ext;
}

// 对代码行做高亮（返回高亮后的行数组，失败返回 null）
function hlLines(code, path) {
  const hl = globalThis.__genshinHighlightCode;
  if (!hl) return null;
  return hl(code, langFromPath(path));
}

// diff 背景色 & 装饰色 — 与 Claude Code dark theme 完全一致
const BG_ADDED = "\x1b[48;2;2;40;0m";
const BG_REMOVED = "\x1b[48;2;61;1;0m";
const FG_ADD_DECO = "\x1b[38;2;80;200;80m";
const FG_DEL_DECO = "\x1b[38;2;220;90;90m";
const FG_DEFAULT = "\x1b[38;2;248;248;242m";
function bgLine(text, bgAnsi) {
  return bgAnsi + text.replace(/\x1b\[(?:0?m|49m)/g, (m) => m + bgAnsi) + "\x1b[49m";
}
// bulletText 容器缩进："  ⎿  " = GUTTER(2) + ⎿(1) + space(1) + separator(1) = 5
const DIFF_CONTAINER_INDENT = 5;
// 行内 diff 高亮：找公共前缀/后缀，中间变化部分加粗+下划线（2026-09-11 ISSUE 181D）
// diff 行内高亮（2026-09-11）：变化部分用更亮的背景色而非 bold+underline（参考 Claude Code 风格）
const BG_ADD_HIGHLIGHT = "\x1b[48;2;20;80;20m";   // 添加行变化部分：更亮绿底
const BG_DEL_HIGHLIGHT = "\x1b[48;2;100;20;20m";  // 删除行变化部分：更亮红底
const BG_RESET = "\x1b[49m";
// 2026-09-25（ISSUE 260 续）：找公共前缀/后缀切点时，**绝不能把边界落在某个 ANSI 序列中间**。
// 旧 bug：高亮开后两行都以 `\x1b[` 开头 → 公共前缀 = 2 → substring(0,2) 把 `\x1b[` 切开 →
// 拼出「残缺序列 `\x1b[` + 新序列」→ 下游解析吃掉残缺段 → 只剩裸 `38;2;…m`（用户报的残渣）。
// 高亮关时两行都无 ANSI → 不会踩到，所以只在开高亮时出现。
const _ANSI_SPAN_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;:?<=>!]*[\x20-\x2f]*[\x40-\x7e]|\x1b[\x30-\x7e]/g;
function _ansiSpans(s) {
    const out = [];
    _ANSI_SPAN_RE.lastIndex = 0;
    let m;
    while ((m = _ANSI_SPAN_RE.exec(s))) out.push([m.index, m.index + m[0].length]);
    return out;
}
function _snapForwardToBoundary(spans, i) {
    for (const [a, b] of spans) if (i > a && i < b) return b;
    return i;
}
function _snapBackToBoundary(spans, i) {
    for (const [a, b] of spans) if (i > a && i < b) return a;
    return i;
}
function inlineHighlight(text, oldText, type) {
    if (!oldText || !text) return text;
    let prefix = 0;
    const minLen = Math.min(text.length, oldText.length);
    while (prefix < minLen && text[prefix] === oldText[prefix]) prefix++;
    let suffix = 0;
    while (suffix < minLen - prefix && text[text.length - 1 - suffix] === oldText[oldText.length - 1 - suffix]) suffix++;
    if (prefix === text.length && suffix === 0) return text;
    const spans = _ansiSpans(text);
    const changedStart = _snapForwardToBoundary(spans, prefix);
    const changedEnd = _snapBackToBoundary(spans, text.length - suffix);
    if (changedStart >= changedEnd) return text;
    const bg = type === "del" ? BG_DEL_HIGHLIGHT : BG_ADD_HIGHLIGHT;
    return text.substring(0, changedStart) + bg + text.substring(changedStart, changedEnd) + BG_RESET + text.substring(changedEnd);
}

function buildDiffLines(content, lineNum, marker, decorFg) {
    const termWidth = process.stdout.columns || 80;
    const lnLen = lineNum.length;
    const gutterWidth = 1 + lnLen + 1 + 1;
    const lineWidth = termWidth - DIFF_CONTAINER_INDENT - gutterWidth;
    const contentWidth = Math.max(10, lineWidth);
    let wrapped;
    try {
        wrapped = wrapTextWithAnsi(content, contentWidth);
        if (!wrapped || !wrapped.length) wrapped = [content];
    } catch { wrapped = [content]; }
    const result = [];
    for (let i = 0; i < wrapped.length; i++) {
        const ln = i === 0 ? lineNum : ' '.repeat(lnLen);
        result.push(`${decorFg} ${ln} ${marker}\x1b[39m` + wrapped[i]);
    }
    return result;
}

const _genshinBuiltinRenderers = {
    read: {
        renderShell: "self",
        renderCall: (args, t) => renderToolCall.label(t, "Read", args?.file_path || args?.path || ""),
        renderResult: (result, _opts, t, ctx) => {
            if (ctx?.isError) return renderMessage.summary(t, { isError: true }, (result?.content || [])[0]?.text);
            // 2026-09-15（用户）：/s 工具输出隐藏——成功结果不显示只留调用行，错误仍显示
            if (globalThis.__genshinToolOutputHide === true) return renderMessage.silent();
            const raw = (result?.content || [])[0]?.text || "";
            const elapsed = toolElapsed(t, _opts);
            const filePath = _opts?.args?.file_path || _opts?.args?.path || "";
            // 解析 "Read  XX lines (lines YYY-ZZZ)" → 高亮数字
            const m = raw.match(/^Read\s+(\d+)\s+lines\s+\(lines\s+(\d+)-(\d+)\)/);
            if (m) {
                const actualLines = parseInt(m[3]) - parseInt(m[2]) + 1;
                const summary = `Read ${t.bold(String(actualLines))} lines (lines ${t.bold(m[2])}-${t.bold(m[3])})${elapsed}`;
                // Read 开关权限最高：__genshinReadExpanded !== true 时折叠，全局 Tool 输出展开也压不住（UX 冲突修复）
                if (globalThis.__genshinReadExpanded !== true) return renderMessage.summary(t, ctx, summary);
                const rawLines = raw.split("\n").slice(1);
                const codeLines = [];
                const hintLines = [];
                for (const l of rawLines) {
                    if (/^\[\d+\s+more\s+lines\s+in\s+file\.\s+Use\s+offset=\d+\s+to\s+continue\.\]$/.test(l)) {
                        hintLines.push(t.fg("dim", l));
                    } else {
                        codeLines.push(l);
                    }
                }
                const hlBody = hlLines(codeLines.join("\n"), filePath);
                const bodyLines = hlBody ? hlBody : codeLines;
                const body = [...bodyLines, ...hintLines].join("\n");
                return renderMessage.summary(t, ctx, summary + (body ? "\n" + body : ""));
            }
            // pi's Read: raw content without header — count lines for summary
            if (raw) {
                const rawLines = raw.split("\n");
                const codeLines = [];
                const hintLines = [];
                for (const l of rawLines) {
                    if (/^\[\d+\s+more\s+lines\s+in\s+file\.\s+Use\s+offset=\d+\s+to\s+continue\.\]$/.test(l)) {
                        hintLines.push(t.fg("dim", l));
                    } else {
                        codeLines.push(l);
                    }
                }
                const lineCount = codeLines.length;
                const fileName = filePath ? filePath.split('/').pop() : "";
                // xattr 编辑链
                let metaSuffix = "";
                if (filePath && process.platform === "darwin") {
                  try {
                    // 2026-09-16（用户：execSync 去掉）——渲染 Read 行时不再同步 execSync(xattr)。
                    // 进程内缓存 + 异步 execFile；数据回来后 refreshUI 重绘（用户要保留 refreshUI）。
                    const { execFile } = require("child_process");
                    const _g = globalThis;
                    _g.__genshinMetaCache = _g.__genshinMetaCache || new Map();
                    if (_g.__genshinMetaCache.size > 500) {
                      const _oldest = _g.__genshinMetaCache.keys().next().value;
                      if (_oldest !== undefined) _g.__genshinMetaCache.delete(_oldest);
                    }
                    const _cached = _g.__genshinMetaCache.get(filePath);
                    if (_cached !== undefined) {
                      if (_cached) metaSuffix = " " + theme.fg("dim", `[last editor: ${_cached}]`);
                    } else {
                      _g.__genshinMetaCache.set(filePath, null); // 占位：避免重复触发
                      execFile("xattr", ["-p", "com.genshin.meta", filePath], { encoding: "utf8", timeout: 1000 }, (err, stdout) => {
                        try {
                          if (!err) {
                            const meta = JSON.parse(String(stdout || "").trim());
                            const last = meta?.edits?.[meta.edits.length - 1]?.agent || meta?.created?.agent;
                            _g.__genshinMetaCache.set(filePath, last || null);
                            try { globalThis.__genshinRefreshUI?.(); } catch (e) { console.error("[tool-execution.js] refreshUI: " + ((e && e.message) || e)); }
                          }
                        } catch (e) { console.error("[tool-execution.js] meta parse: " + ((e && e.message) || e)); }
                      });
                    }
                  } catch (e) { console.error("[tool-execution.js] meta: " + ((e && e.message) || e)); }
                }
                const summary = `Read ${t.bold(String(lineCount))} lines${fileName ? " from " + fileName : ""}${metaSuffix}${elapsed}`;
                // Read 开关权限最高（同第一处）
                if (globalThis.__genshinReadExpanded !== true) return renderMessage.summary(t, ctx, summary);
                const hlBody = hlLines(codeLines.join("\n"), filePath);
                const bodyLines = hlBody ? hlBody : codeLines;
                const body = [...bodyLines, ...hintLines].join("\n");
                return renderMessage.summary(t, ctx, summary + "\n" + body);
            }
            const rawHd = ((result?.content || [])[0]?.text || "").split("\n")[0] || "";
            const hd = rawHd.replace(/\s+/g, " ").replace(/(\d+)/g, m => t.bold(m));
            return renderMessage.summary(t, ctx, hd);
        },
    },
    write: {
        renderShell: "self",
        renderCall: (args, t, ctx) => {
            const fp = args?.file_path || args?.path || "";
            const err = ctx?.isError || ctx?.hasTextError;
            const label = fp || (err ? "" : (args?.content ? t.fg("dim", "(model is thinking about path)") : ""));
            return renderToolCall.label(t, "Write", label);
        },
        renderResult: (result, _opts, t, ctx) => {
            if (ctx?.isError) return renderMessage.summary(t, { isError: true }, (result?.content || [])[0]?.text);
            // 2026-09-15（用户）：/s 工具输出隐藏
            if (globalThis.__genshinToolOutputHide === true) return renderMessage.silent();
            const filePath = _opts?.args?.file_path || _opts?.args?.path || "";
            const fileContent = _opts?.args?.content || "";
            const rawLines = fileContent.split("\n");
            const nonEmpty = [];
            for (let oi = 0; oi < rawLines.length; oi++) {
                if (rawLines[oi].trim()) nonEmpty.push({ text: rawLines[oi], origIdx: oi });
            }
            const num = nonEmpty.length || 1;
            const hlResult = hlLines(fileContent, filePath);
            const writeMaxW = (process.stdout.columns || 80) - DIFF_CONTAINER_INDENT;
            const lnPad = 3;
            const gutterW = lnPad + 2;
            const contentW = Math.max(10, writeMaxW - gutterW);
            const numbered = nonEmpty.map((item, i) => {
                const hl = hlResult ? (hlResult[item.origIdx] ?? item.text) : item.text;
                let wrapped;
                try {
                    wrapped = wrapTextWithAnsi(hl, contentW);
                    if (!wrapped || !wrapped.length) wrapped = [hl];
                } catch { wrapped = [hl]; }
                return wrapped.map((wl, wi) => {
                    const ln = wi === 0 ? String(i+1).padStart(lnPad) : ' '.repeat(lnPad);
                    return `${t.fg("dim", ln)}  ${wl}`;
                }).join("\n");
            }).join("\n");
            const elapsed = toolElapsed(t, _opts);
            const summary = `Wrote ${t.bold(String(num))} ${num !== 1 ? "lines" : "line"}${elapsed}`;
            return renderMessage.summary(t, ctx, summary + "\n" + numbered);
        },
    },
    edit: {
        renderShell: "self",
        renderCall: (args, t, ctx) => {
            const fp = args?.file_path || args?.path || "";
            const err = ctx?.isError || ctx?.hasTextError;
            const label = fp || (err ? "" : ((args?.old_string || args?.edits) ? t.fg("dim", "(model is thinking about path)") : ""));
            return renderToolCall.label(t, "Edit", label);
        },
        renderResult: (result, _opts, t, ctx) => {
            if (ctx?.isError) return renderMessage.summary(t, { isError: true }, (result?.content || [])[0]?.text);
            // 2026-09-15（用户）：/s 工具输出隐藏（优先于 DETAIL_EDIT）
            if (globalThis.__genshinToolOutputHide === true) return renderMessage.silent();
            if (process.env.DETAIL_EDIT === "0") return renderMessage.silent();
            let diff = result?.details?.diff;
            if (!diff) return renderMessage.silent();
            // 2026-09-16（ISSUE 260/windows agent 补充）：diff 显示层也清洗 ANSI 残渣（只清显示，不动磁盘原字节）
            diff = String(diff);
            // pi diff 格式: "+NNN content" / "-NNN content" / " NNN content"（绝对行号内嵌）
            // 也兼容 unified diff 的 @@ header
            const lines = diff.split("\n");
            let added = 0, removed = 0;
            let oldLn = 0, newLn = 0;
            const entries = [];
            const parseLine = (s) => {
                const m = s.match(/^(\s*\d+)\s(.*)/);
                return m ? { num: m[1], content: m[2] } : { num: null, content: s };
            };
            const filePath = _opts?.args?.file_path || _opts?.args?.path || "";
            // 收集原始 -/+ 行用于行内 diff 配对
            const rawMinusQueue = [];
            for (const l of lines) {
                const hm = l.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
                if (hm) { oldLn = parseInt(hm[1]) - 1; newLn = parseInt(hm[3]) - 1; rawMinusQueue.length = 0; continue; }
                if (l.startsWith("---") || l.startsWith("+++")) continue;
                if (l.startsWith("+")) {
                    added++;
                    const p = parseLine(l.slice(1));
                    const ln = p.num || String(++newLn).padStart(4);
                    const hl = hlLines(p.content, filePath);
                    const rawAddContent = hl ? hl[0] || p.content : p.content;
                    let content = rawAddContent;
                    // 行内 diff：同域比较（均经 hlLines 或均原文），避免高亮串 vs 原文错位及双向二次高亮污染
                    const pairedInfo = rawMinusQueue.shift();
                    if (pairedInfo) {
                        const hlPaired = hlLines(pairedInfo.content, filePath);
                        const pairedBase = hlPaired ? hlPaired[0] || pairedInfo.content : pairedInfo.content;
                        content = inlineHighlight(rawAddContent, pairedBase, "add");
                        const delContent = inlineHighlight(pairedBase, rawAddContent, "del");
                        if (pairedInfo.entryIdx >= 0 && pairedInfo.entryIdx < entries.length) {
                            entries[pairedInfo.entryIdx].lines = buildDiffLines(delContent, pairedInfo.ln, "-", FG_DEL_DECO);
                        }
                    }
                    entries.push({d: true, lines: buildDiffLines(content, ln, "+", FG_ADD_DECO), bg: BG_ADDED});
                } else if (l.startsWith("-")) {
                    removed++;
                    const p = parseLine(l.slice(1));
                    const ln = p.num || String(++oldLn).padStart(4);
                    const hlDel = hlLines(p.content, filePath);
                    const delContent = hlDel ? hlDel[0] || p.content : p.content;
                    rawMinusQueue.push({ content: p.content, ln, entryIdx: entries.length });
                    entries.push({d: true, lines: buildDiffLines(delContent, ln, "-", FG_DEL_DECO), bg: BG_REMOVED});
                } else if (l.startsWith(" ") || l === "") {
                    rawMinusQueue.length = 0; // context 行重置配对队列
                    const p = parseLine(l.slice(1));
                    const raw = (p.content || "").trim();
                    if (!raw || raw === "...") continue;
                    const ln = p.num || String(++newLn).padStart(4);
                    if (!p.num) oldLn++;
                    const hl = hlLines(p.content, filePath);
                    const content = hl ? hl[0] || p.content : p.content;
                    entries.push({d: false, line: t.fg("dim", ` ${ln}  ${content}`)});
                }
            }
            const termW = process.stdout.columns || 80;
            const diffPadW = termW - DIFF_CONTAINER_INDENT;
            const body = [];
            for (const e of entries) {
                if (e.d) {
                    for (const l of e.lines) {
                        const vw = visibleWidth(l);
                        const pad = vw < diffPadW ? ' '.repeat(diffPadW - vw) : '';
                        body.push(bgLine(l + pad, e.bg));
                    }
                } else {
                    body.push(e.line);
                }
            }
            const elapsed = toolElapsed(t, _opts);
            const summary = `Added ${t.bold(String(added))} ${added !== 1 ? "lines," : "line,"} removed ${t.bold(String(removed))} ${removed !== 1 ? "lines" : "line"}${elapsed}`;
            const { Text: Txt, Container: CC } = require("@earendil-works/pi-tui");
            const cc = new CC();
            const indent = " ".repeat(GUTTER);
            cc.addChild(new Txt(indent + t.fg("dim", SYM.result + "  ") + summary, 0, 0));
            const contIndent = " ".repeat(GUTTER + 3);
            for (const l of body) cc.addChild(new Txt(contIndent + l, 0, 0));
            return cc;
        },
    },
};

// 2026-09-13（用户）：工具结果耗时戳 [0.009s] 默认隐藏——/s 面板「工具耗时」开关控制（__genshinToolElapsed）
function toolElapsed(t, opts) {
  if (!globalThis.__genshinToolElapsed) return "";
  // 2026-09-13（ISSUE 226）：耗时格式走 blocks_nongod.fmtElapsedMs（唯一实现），本地 elapsedStr 删除
  return opts?.elapsedMs ? ` ${t.fg("muted", `[${fmtElapsedMs(opts.elapsedMs)}]`)}` : "";
}
export class ToolExecutionComponent extends Container {
    contentBox;
    contentText;
    selfRenderContainer;
    callRendererComponent;
    resultRendererComponent;
    rendererState = {};
    imageComponents = [];
    imageSpacers = [];
    toolName;
    toolCallId;
    args;
    expanded = false;
    showImages;
    imageWidthCells;
    isPartial = true;
    toolDefinition;
    builtInToolDefinition;
    ui;
    cwd;
    executionStarted = false;
    argsComplete = false;
    result;
    convertedImages = new Map();
    hideComponent = false;
    constructor(toolName, toolCallId, args, options = {}, toolDefinition, ui, cwd) {
        super();
        this.toolName = toolName;
        this.toolCallId = toolCallId;
        this.args = args;
        this.toolDefinition = toolDefinition;
        this.builtInToolDefinition = createAllToolDefinitions(cwd)[toolName];
        if (_genshinBuiltinRenderers[toolName]) {
            const override = _genshinBuiltinRenderers[toolName];
            this.builtInToolDefinition = { ...this.builtInToolDefinition, ...override };
            this.toolDefinition = { ...(toolDefinition || {}), ...override };
        }
        this.showImages = options.showImages ?? true;
        this.imageWidthCells = options.imageWidthCells ?? 60;
        this.ui = ui;
        // 每工具独立展开开关（默认展开）
        const expandKey = `__genshinExpand_${toolName}`;
        if (globalThis[expandKey] === false) this.expanded = false;
        // Read 内容展开开关（/u 面板可调，默认折叠=不展开文件内容）
        if (toolName === "read" && globalThis.__genshinReadExpanded !== true) this.expanded = false;
        this.cwd = cwd;
        // 2026-09-13（用户）：耗时戳从 tool_execution_start（markExecutionStarted）算起，不含 think/参数流式时间。
        // （原在构造时设 Date.now()——reasoning 模型里组件在 think 阶段就提前创建，耗时把 think 也算进去了。
        //   改为 null，只有 markExecutionStarted 才设真实执行起点；若 tool_execution_start 未到则 elapsedMs=undefined→不显示耗时。）
        this._execStartTime = null;
        this._showedSpinner = false;
        this.addChild(new Spacer(1));
        // Always create all shell variants. contentBox is used for default renderer-based composition.
        // selfRenderContainer is used when the tool renders its own framing.
        // contentText is reserved for generic fallback rendering when no tool definition exists.
        // teyvat: paddingX/Y 都设 0 —— paddingX=1 会把 • 推到第 1 列(和说话顶格 col0 不对齐);
        // paddingY=1 会在工具块上下各加一个空行(配合 Spacer(1) 就是 2 个,光污染)。归 0 后:
        // • 顶格对齐说话,块间留白只靠那一个 Spacer(1)。
        this.contentBox = new Box(0, 0, (text) => theme.bg("toolPendingBg", text));
        this.contentText = new Text("", 1, 1, (text) => text); // 透明背景
        this.selfRenderContainer = new Container();
        if (this.hasRendererDefinition()) {
            this.addChild(this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox);
        }
        else {
            this.addChild(this.contentText);
        }
        this.updateDisplay();
    }
    getCallRenderer() {
        if (!this.builtInToolDefinition) {
            return this.toolDefinition?.renderCall;
        }
        if (!this.toolDefinition) {
            return this.builtInToolDefinition.renderCall;
        }
        return this.toolDefinition.renderCall ?? this.builtInToolDefinition.renderCall;
    }
    getResultRenderer() {
        if (!this.builtInToolDefinition) {
            return this.toolDefinition?.renderResult;
        }
        if (!this.toolDefinition) {
            return this.builtInToolDefinition.renderResult;
        }
        return this.toolDefinition.renderResult ?? this.builtInToolDefinition.renderResult;
    }
    hasRendererDefinition() {
        return this.builtInToolDefinition !== undefined || this.toolDefinition !== undefined;
    }
    getRenderShell() {
        if (!this.builtInToolDefinition) {
            return this.toolDefinition?.renderShell ?? "default";
        }
        if (!this.toolDefinition) {
            return this.builtInToolDefinition.renderShell ?? "default";
        }
        return this.toolDefinition.renderShell ?? this.builtInToolDefinition.renderShell ?? "default";
    }
    getRenderContext(lastComponent) {
        return {
            args: this.args,
            toolCallId: this.toolCallId,
            invalidate: () => {
                this.invalidate();
                this.ui.requestRender();
            },
            lastComponent,
            state: this.rendererState,
            cwd: this.cwd,
            executionStarted: this.executionStarted,
            argsComplete: this.argsComplete,
            isPartial: this.isPartial,
            expanded: this.expanded,
            showImages: this.showImages,
            toolName: this.toolName,
            isError: this.result?.isError ?? false,
            hasTextError: (() => { try { const t = (this.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(''); return /could not find|not found|error|failed|invalid|禁止|请先|还有|任务在运行|拒绝/i.test(t); } catch { return false; } })(),
        };
    }
    getToolSubtitle(args) {
        if (!args || typeof args !== 'object') return '';
        // Try title, query, name, url, file_path in order.
        for (const k of ['title', 'query', 'name', 'url', 'file_path', 'path']) {
            const v = args[k];
            if (typeof v === 'string' && v.length > 0 && v.length < 80) return ' ' + v;
        }
        return '';
    }
    createCallFallback() {
        const dot = blockDot(theme, { partial: this.isDotPartial(), error: this.isDotError(), blink: (this.toolName === "wait" || this.toolName === "hibernate") && this.isDotPartial() });
        const displayName = this.toolName.charAt(0).toUpperCase() + this.toolName.slice(1);
        let text = dot + " " + theme.fg("toolTitle", theme.bold(displayName));
        // 显示文件名/路径
        const sub = this.getToolSubtitle(this.args);
        if (sub) text += " " + sub;
        this._resultInlined = false;
        // 短 result 并到同一行（wait/hibernate/nap/sleep 一行就完的，当 subtitle）。
        // bioclock 在结果尾部追加 \n[时:分:秒 +Xs]，把它单独剥出来；正文若是单行短文本，就连同
        // 时间戳一起并到标题行（之前直接判 includes('\n') 会因为时间戳那一行而判定多行，把整条挤到第二行或被吃掉）。
        if (this.result && !this.isPartial) {
            const out = this.getTextOutput();
            if (out) {
                // 2026-09-13（ISSUE 226）：尾标签取/剥统一走 blocks_nongod（extractBioclockTag / stripResultTokenMark），本文件不再自带时间戳正则
                const ts = extractBioclockTag(out);
                const body = stripResultTokenMark(out).trimEnd();
                // hibernate/wait 不显示时间戳
                const noTs = this.toolName === 'next' || this.toolName === 'wait' || this.toolName === 'hibernate';
                if (body.length < 100 && !body.includes('\n')) {
                    const inlErr = isToolError(this.toolName, body, { isError: this.result?.isError, toolCallId: this.toolCallId });
                    text += "  " + theme.fg(inlErr ? "error" : "toolOutput", body) + (noTs ? "" : (ts ? " " + theme.fg("muted", ts) : ""));
                    this._resultInlined = true;
                }
            }
        }
        return new Text(text, 0, 0);
    }
    createResultFallback() {
        const output = this.getTextOutput();
        if (!output) return undefined;
        // 统一走 bulletText 管线，保证折行与工具调用行一致（renderMessage.output 内部已 stripResultTokenMark——
        // 2026-09-13 ISSUE 226：原先 next 工具在这里单独剥时间戳，是重复的第 5 份正则，删）
        return renderMessage.output(theme, { isError: !!this.result?.isError }, [{ type: "text", text: output }]);
    }
    updateArgs(args) {
        // 2026-08-20 修复（最终版）：工具参数流式/异步到达时，updateArgs 可能先收到空参数——
        // 空渲染的组件被下方"已有 call 行只更新 dot"逻辑缓存，后续完整参数到达时不重建 →
        // 调用行永远显示空渲染（如 hibernate 只显示 `• Hibernate`）。
        // 修复："空→非空"转变时清一次缓存（强制用完整 args 重建），_argsSettled 保证只触发一次，
        // 后续非空→非空变化不清缓存（避免 updateArgs 高频时每次重建导致闪烁）。
        if ((!this.args || Object.keys(this.args).length === 0) && args && Object.keys(args).length > 0 && !this._argsSettled) {
            this._argsSettled = true;
            this.callRendererComponent = null;
        }
        this.args = args;
        this.updateDisplay();
        this.ui.requestRender();
    }
    markExecutionStarted() {
        // 总是重置计时——从实际执行开始算，不算模型流式输出参数的时间
        // （edit/write 模型花 10s 流式输出 old_string/new_string，实际执行瞬间完成，用户不想看 11s）
        this._execStartTime = Date.now();
        this._execEndTime = null;
        this.executionStarted = true;
        this.updateDisplay();
        this.ui.requestRender();
    }
    setArgsComplete() {
        this.argsComplete = true;
        // 2026-08-20 修复：工具参数流式/异步到达时，updateArgs 可能先收到空参数，空渲染的组件被
        // 下方"已有 call 行只更新 dot"逻辑缓存 → 后续完整参数到达时不重建 → 调用行永远显示空渲染
        // （如 hibernate 只显示 `• Hibernate`）。参数完整标记到达时清缓存，强制用完整 args 重建一次
        // （setArgsComplete 只调一次 → 只重建一次，不闪烁；updateArgs 保持不重建）。
        this.callRendererComponent = null;
        this.updateDisplay();
        this.ui.requestRender();
    }
    /**
     * 黄点判定（2026-08-13 用户规范：进行中/等待中 = 黄色）：
     * 1) 无结果/流式中 → partial
     * 2) wait：工具已返回（terminate），但 heart 还在 resting（倒计时未结束）→ 仍进行中
     * 3) hibernate：heart 还在 hibernated（休眠未醒）→ 仍进行中
     * 4) execute：该任务的 recId 仍在后台运行集合中（异步/终端未完成）→ 仍进行中
     */
    /** 红点判定（统一管线 2026-08-15）。
     *  - result.isError 可靠时只信它（read/write/edit 等 pi 内置工具）。
     *  - Paimon 工具（wait/hibernate/execute/amem）的 tool_execution_end 常不带 isError
     *    （pi 对扩展工具不传），必须按各自已知的错误形态从结果文本检测。
     *  - 判定逻辑已收敛到 blocks_nongod 的 isToolError(toolName, text, ctx) 单一入口，
     *    新工具错误形态只需在那加一行，这里不再分派。
     *  - 2026-08-13 修复误报：此前对所有工具做宽泛文本猜测（含 error/failed/invalid 等词），
     *    Read 正常文件内容里出现这些词就把点染红——猜测只保留给 isError 不可靠的 Paimon 工具，
     *    且用行首锚定的精确模式。 */
    isDotError() {
        // wait 永远不红（用户定稿）——等待/被打断都是正常行为
        if (this.toolName === "wait") return false;
        try {
            const t = (this.result?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
            return isToolError(this.toolName, t, { isError: this.result?.isError, toolCallId: this.toolCallId });
        } catch { /* 无文本内容 */ }
        if (this.toolName === "hibernate" && this.toolCallId && globalThis.__genshinWaitInterruptedId === this.toolCallId) {
            if (globalThis.__genshinWaitInterruptedForUser === true) return false;
            const reason = globalThis.__genshinWaitInterruptedReason;
            if (reason === "system" || reason === "user") return false;
            return true;
        }
        return false;
    }
    isDotPartial() {
        if (!this.result || this.isPartial) return true;
        const hs = globalThis.__genshinHeartState;
        if (this.toolName === "wait" && hs === "resting") return true;
        if (this.toolName === "hibernate" && hs === "hibernated") return true;
        if (this.toolName === "execute") {
            const recId = this.result?.details?.recId;
            if (recId) {
                const s = globalThis.__genshinBgRunningRecIds;
                if (s && s.has(recId)) return true;
            }
        }
        return false;
    }
    updateResult(result, isPartial = false) {
        this.result = result;
        this.isPartial = isPartial;
        // teyvat 2026-09-13：结果定稿时记下结束时刻——耗时标注用它而不是渲染时的 Date.now()（心跳状态切换会 invalidate 全部历史组件重渲染，历史行的 [2s] 几分钟后变成 [5m12s]）
        if (!isPartial && !this._execEndTime) this._execEndTime = Date.now();
        this.updateDisplay();
        this.maybeConvertImagesForKitty();
    }
    maybeConvertImagesForKitty() {
        const caps = getCapabilities();
        if (caps.images !== "kitty")
            return;
        if (!this.result)
            return;
        const imageBlocks = this.result.content.filter((c) => c.type === "image");
        for (let i = 0; i < imageBlocks.length; i++) {
            const img = imageBlocks[i];
            if (!img.data || !img.mimeType)
                continue;
            if (img.mimeType === "image/png")
                continue;
            if (this.convertedImages.has(i))
                continue;
            const index = i;
            convertToPng(img.data, img.mimeType).then((converted) => {
                if (converted) {
                    this.convertedImages.set(index, converted);
                    this.updateDisplay();
                    this.ui.requestRender();
                }
            });
        }
    }
    setExpanded(expanded) {
        this.expanded = expanded;
        this.updateDisplay();
    }
    setShowImages(show) {
        this.showImages = show;
        this.updateDisplay();
    }
    setImageWidthCells(width) {
        this.imageWidthCells = Math.max(1, Math.floor(width));
        this.updateDisplay();
    }
    invalidate() {
        super.invalidate();
        // 仅在主题实际切换或首次渲染时才重建内容（避免每次 resize/全局 invalidate 对数百张历史卡片重跑语法高亮）
        const curThemeKey = theme?.name || theme?.fg;
        if (this._lastThemeKey !== curThemeKey) {
            this._lastThemeKey = curThemeKey;
            this.updateDisplay();
        }
    }
    render(width) {
        const viewMode = globalThis.__piViewMode || "full";
        if (viewMode === "clean") return [];
        if (viewMode === "fold" && !this.expanded) {
            const args = this.args || {};
            const dot = blockDot(theme, { partial: this.isDotPartial(), error: this.isDotError(), blink: (this.toolName === "wait" || this.toolName === "hibernate") && this.isDotPartial() });
            const capName = this.toolName.charAt(0).toUpperCase() + this.toolName.slice(1);
            let summary = dot + " " + capName;
            if (args.command) summary += ' ' + String(args.command).split("\n")[0].slice(0, 80);
            else if (args.file_path) summary += ' ' + args.file_path;
            else if (args.path) summary += ' ' + args.path;
            else if (args.query) summary += ' ' + args.query;
            else if (args.url) summary += ' ' + args.url;
            if (this.result && !this.isPartial) summary += this.result.isError ? " ✗" : " ✓";
            else if (this.executionStarted || this.isPartial) summary += " …";
            return [summary];
        }
        if (this.hideComponent) {
            return [];
        }
        if (this.hasRendererDefinition() && this.getRenderShell() === "self") {
            const contentLines = this.selfRenderContainer.render(width);
            if (contentLines.length === 0 && this.imageComponents.length === 0) {
                return [];
            }
            const lines = [];
            if (contentLines.length > 0) {
                lines.push("");
                lines.push(...contentLines);
            }
            for (let i = 0; i < this.imageComponents.length; i++) {
                const spacer = this.imageSpacers[i];
                if (spacer) {
                    lines.push(...spacer.render(width));
                }
                const imageComponent = this.imageComponents[i];
                if (imageComponent) {
                    lines.push(...imageComponent.render(width));
                }
            }
            return lines;
        }
        return super.render(width);
    }
    updateDisplay() {
        const bgFn = (text) => text; // 透明背景
        let hasContent = false;
        this.hideComponent = false;
        if (this.hasRendererDefinition()) {
            const renderContainer = this.getRenderShell() === "self" ? this.selfRenderContainer : this.contentBox;
            if (renderContainer instanceof Box) {
                renderContainer.setBgFn(bgFn);
            }
            renderContainer.clear();
            const callRenderer = this.getCallRenderer();
            if (!callRenderer) {
                renderContainer.addChild(this.createCallFallback());
                hasContent = true;
            }
            else {
                // 已有 call 行则只更新 dot，不重建（防 updateArgs 二次渲染）
                if (this.callRendererComponent && !this.result) {
                    const dot = blockDot(theme, { partial: this.isDotPartial(), error: this.isDotError(), blink: (this.toolName === "wait" || this.toolName === "hibernate") && this.isDotPartial() });
                    // teyvat 2026-09-13：只替换行首（可带 ANSI/空白前缀）的状态点——之前对每个 text 节点替换首个 •/◦/⏺，命令或摘要正文里的 • 也被换成彩色状态点；
                    // WSL 下状态点是 "*"（SYM.dot），也要认，否则结果到达后点永远停在 partial 色
                    replaceLeadingDot(this.callRendererComponent, dot);
                    renderContainer.addChild(this.callRendererComponent);
                    hasContent = true;
                } else {
                try {
                    const component = callRenderer(this.args, theme, this.getRenderContext(this.callRendererComponent));
                    this.callRendererComponent = component;
                    // 展开视图：把 • 替换成带状态颜色的版本（递归处理 Text 和 Box 子节点）
                    const dot = blockDot(theme, { partial: this.isDotPartial(), error: this.isDotError(), blink: (this.toolName === "wait" || this.toolName === "hibernate") && this.isDotPartial() });
                    replaceLeadingDot(component, dot);
                    renderContainer.addChild(component);
                    hasContent = true;
                }
                catch (err) {
                    // LESSON 024 根治（2026-08-20）：渲染失败必须可见——不再用 createCallFallback 伪装成
                    // 正常工具名（fallback 掩盖真实错误，theme.dim TypeError 被吞 3 轮排查才找到）。
                    // 直接显示错误形态：红点 + 工具名 + 错误消息，让渲染 bug 一眼暴露。
                    console.error(`[tool-execution] renderCall 失败 (${this.toolName}):`, err?.message || err);
                    // 2026-09-11（prime-agent）：__genshinDlog 这个挂点全项目（含 pi dist）都没有任何赋值 ——
                    // 原来这行是静默 no-op，renderCall 失败连一行日志都没有。没注册时退回 console.error，保证可见。
                    try {
                        const _dlog = globalThis.__genshinDlog;
                        if (typeof _dlog === "function") _dlog(`renderCall fail (${this.toolName}): ${err?.message}`);
                        else console.error(`[renderCall fail] ${this.toolName}: ${err?.message}（__genshinDlog 未注册，已退回 console.error）`);
                    } catch (e) { console.error("[god.tui/overrides/modes/interactive/components/tool-execution.js] " + (e?.message || e)); }
                    this.callRendererComponent = undefined;
                    renderContainer.addChild(renderToolCall.label(theme,
                        this.toolName.charAt(0).toUpperCase() + this.toolName.slice(1),
                        "✗ " + ((err?.message || "renderCall failed").split("\n")[0]),
                        { error: true }));
                    hasContent = true;
                }
                } // end else-try-catch
            }
            // wait/hibernate 打断：把结果追加到 call 行末尾（单行渲染）
            if ((this.toolName === "wait" || this.toolName === "hibernate")
                && this.toolCallId && globalThis.__genshinWaitInterruptedId === this.toolCallId
                && this.callRendererComponent) {
                const secs = globalThis.__genshinWaitInterruptedSecs ?? this.args?.seconds ?? "?";
                const reason = globalThis.__genshinWaitInterruptedReason;
                const reasonLabel = { esc: "ESC", user: "user message", system: "task completed", sleep: "sleep cycle", reload: "reload", shutdown: "shutdown", command: "/pause" };
                const reasonStr = reason ? ` (${reasonLabel[reason] || reason})` : "";
                const forUser = globalThis.__genshinWaitInterruptedForUser === true;
                const color = (forUser || reason === "system" || reason === "user") ? "success" : "error";
                appendToLastText(this.callRendererComponent, " → " + `Waited ${secs}s${reasonStr}`);
            }
            // wait/hibernate 正常结束（未被打断）：追加 → Waited Xs
            // 条件：result 已到 + 不再 resting/hibernated（wait 真的结束了，不是刚开始 terminate:true 返回）
            const hs = globalThis.__genshinHeartState;
            if ((this.toolName === "wait" || this.toolName === "hibernate")
                && this.result && !this.isPartial
                && hs !== "resting" && hs !== "hibernated"
                && this.callRendererComponent && !this.callRendererComponent._waitSuffixed
                && !(this.toolCallId && globalThis.__genshinWaitInterruptedId === this.toolCallId)
                && (this.result?.details?.wait || this.args?.seconds)) { // teyvat 2026-09-13：hibernate 没有秒数（details 只有摘要）——之前醒来后每条摘要末尾追加 "→ Waited ?s"
                const waitSecs = this.result?.details?.wait || this.args?.seconds || "?";
                appendToLastText(this.callRendererComponent, " → " + `Waited ${waitSecs}s`);
            }
            if (this.result) {
                // 结果到达 → 把 call 行的 ◦（partial）换成正确的状态点
                if (this.callRendererComponent) {
                    const fixDot = blockDot(theme, { error: this.isDotError(), partial: this.isDotPartial(), blink: (this.toolName === "wait" || this.toolName === "hibernate") && this.isDotPartial() });
                    replaceLeadingDot(this.callRendererComponent, fixDot);
                }
                // 跟踪是否展示过 spinner（意味着结果异步到达）
                if (this.result?.details?.loading) {
                    this._showedSpinner = true;
                }
                const resultRenderer = this.getResultRenderer();
                if (!resultRenderer) {
                    if (!this._resultInlined) {
                        const component = this.createResultFallback();
                        if (component) {
                            renderContainer.addChild(component);
                            hasContent = true;
                        }
                    }
                }
                else {
                    try {
                        const ctx = this.getRenderContext(this.resultRendererComponent);
                        ctx.isAsync = this._showedSpinner;
                        const component = resultRenderer({ content: this.result.content, details: this.result.details }, { expanded: this.expanded, isPartial: this.isPartial, args: this.args, elapsedMs: this._execStartTime ? ((this._execEndTime || Date.now()) - this._execStartTime) : undefined }, theme, ctx);
                        this.resultRendererComponent = component;
                        renderContainer.addChild(component);
                        hasContent = true;
                    }
                    catch {
                        this.resultRendererComponent = undefined;
                        if (!this._resultInlined) {
                            const component = this.createResultFallback();
                            if (component) {
                                renderContainer.addChild(component);
                                hasContent = true;
                            }
                        } else { hasContent = true; }
                    }
                }
            }
        }
        else {
            this.contentText.setCustomBgFn(bgFn);
        }
        for (const img of this.imageComponents) {
            this.removeChild(img);
        }
        this.imageComponents = [];
        for (const spacer of this.imageSpacers) {
            this.removeChild(spacer);
        }
        this.imageSpacers = [];
        if (this.result) {
            const imageBlocks = this.result.content.filter((c) => c.type === "image");
            const caps = getCapabilities();
            for (let i = 0; i < imageBlocks.length; i++) {
                const img = imageBlocks[i];
                if (caps.images && this.showImages && img.data && img.mimeType) {
                    const converted = this.convertedImages.get(i);
                    const imageData = converted?.data ?? img.data;
                    const imageMimeType = converted?.mimeType ?? img.mimeType;
                    if (caps.images === "kitty" && imageMimeType !== "image/png")
                        continue;
                    const spacer = new Spacer(1);
                    this.addChild(spacer);
                    this.imageSpacers.push(spacer);
                    const imageComponent = new Image(imageData, imageMimeType, { fallbackColor: (s) => theme.fg("toolOutput", s) }, { maxWidthCells: this.imageWidthCells });
                    this.imageComponents.push(imageComponent);
                    this.addChild(imageComponent);
                }
            }
        }
        if (this.hasRendererDefinition() && !hasContent && this.imageComponents.length === 0) {
            this.hideComponent = true;
        }
    }
    getTextOutput() {
        return getRenderedTextOutput(this.result, this.showImages);
    }
    formatToolExecution() {
        let text = theme.fg("toolTitle", theme.bold(this.toolName.charAt(0).toUpperCase() + this.toolName.slice(1)));
        const content = JSON.stringify(this.args, null, 2);
        if (content) {
            text += `\n\n${content}`;
        }
        const output = this.getTextOutput();
        if (output) {
            text += `\n${output}`;
        }
        return text;
    }
}
//# sourceMappingURL=tool-execution.js.map