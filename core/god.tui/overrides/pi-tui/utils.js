import { eastAsianWidth } from "get-east-asian-width";
// segmenters (shared instance)
// teyvat 2026-08-14（ISSUE 092）：Intl.Segmenter.segment() 每次调用创建/销毁 ICU BreakIterator → 长会话 GC 风暴。
// 缓存包装：segment() 返回切分结果数组（for...of 兼容，调用方零改动）；LRU 缓存短文本（≤50 字符），长文本不缓存防内存膨胀；行为完全一致。
const _rawGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const _rawWordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const _segCacheMax = 256;
const _segCacheMaxLen = 50;
const _graphemeSegCache = new Map();
const _wordSegCache = new Map();
function _segmentsWithCache(raw, cache, text) {
  if (text.length <= _segCacheMaxLen) {
    const hit = cache.get(text);
    if (hit) return hit;
    const arr = [...raw.segment(text)];
    if (cache.size >= _segCacheMax) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(text, arr);
    return arr;
  }
  return [...raw.segment(text)];
}
const graphemeSegmenter = { segment: (text) => _segmentsWithCache(_rawGraphemeSegmenter, _graphemeSegCache, text) };
const wordSegmenter = { segment: (text) => _segmentsWithCache(_rawWordSegmenter, _wordSegCache, text) };
/**
 * Get the shared grapheme segmenter instance.
 */
export function getGraphemeSegmenter() {
    return graphemeSegmenter;
}
/**
 * Get the shared word segmenter instance.
 */
export function getWordSegmenter() {
    return wordSegmenter;
}
/**
 * Check if a grapheme cluster (after segmentation) could possibly be an RGI emoji.
 * This is a fast heuristic to avoid the expensive rgiEmojiRegex test.
 * The tested Unicode blocks are deliberately broad to account for future
 * Unicode additions.
 */
function couldBeEmoji(segment) {
    const cp = segment.codePointAt(0);
    return ((cp >= 0x1f000 && cp <= 0x1fbff) || // Emoji and Pictograph
        (cp >= 0x2300 && cp <= 0x23ff) || // Misc technical
        (cp >= 0x2600 && cp <= 0x27bf) || // Misc symbols, dingbats
        (cp >= 0x2b50 && cp <= 0x2b55) || // Specific stars/circles
        segment.includes("\uFE0F") || // Contains VS16 (emoji presentation selector)
        segment.length > 2 // Multi-codepoint sequences (ZWJ, skin tones, etc.)
    );
}
// Regexes for character classification (same as string-width library)
const zeroWidthRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/v;
const leadingNonPrintingRegex = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/v;
const nonPrintingCharRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})$/v;
const markCharRegex = /^\p{Mark}$/v;
// Marks that terminals allocate cells for when attached to a base character.
// This includes Unicode spacing marks and non-spacing exceptions in legacy wcwidth tables.
const terminalSpacingMarkRegex = /^(?:[\p{Spacing_Mark}--[\u1734\u302E\u302F]]|[\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E])+$/v;
const rgiEmojiRegex = /^\p{RGI_Emoji}$/v;
// 2026-09-23（ISSUE 270 追加）：文本呈现 emoji（⚠ ❤ 等：emoji 区块里、\p{Emoji} 但默认文本、不带 VS16）。
// rgiEmojiRegex 只认带 VS16 的 RGI 形态，漏了这类 → EAW 表判窄(1 格)、终端画宽(2 格) → 叠字。
const textEmojiRegex = /^\p{Emoji}$/v;
// Cache for non-ASCII strings
const WIDTH_CACHE_SIZE = 8192; // teyvat: 0.80.7 时代定制（原 512），长会话减少宽度缓存抖动
const widthCache = new Map();
export const cjkBreakRegex = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
function isPrintableAscii(str) {
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code < 0x20 || code > 0x7e) {
            return false;
        }
    }
    return true;
}
function truncateFragmentToWidth(text, maxWidth) {
    if (maxWidth <= 0 || text.length === 0) {
        return { text: "", width: 0 };
    }
    if (isPrintableAscii(text)) {
        const clipped = text.slice(0, maxWidth);
        return { text: clipped, width: clipped.length };
    }
    const hasAnsi = text.includes("\x1b");
    const hasTabs = text.includes("\t");
    if (!hasAnsi && !hasTabs) {
        let result = "";
        let width = 0;
        for (const { segment } of graphemeSegmenter.segment(text)) {
            const w = graphemeWidth(segment);
            if (width + w > maxWidth) {
                break;
            }
            result += segment;
            width += w;
        }
        return { text: result, width };
    }
    let result = "";
    let width = 0;
    let i = 0;
    let pendingAnsi = "";
    while (i < text.length) {
        const ansi = extractAnsiCode(text, i);
        if (ansi) {
            pendingAnsi += ansi.code;
            i += ansi.length;
            continue;
        }
        if (text[i] === "\t") {
            if (width + 3 > maxWidth) {
                break;
            }
            if (pendingAnsi) {
                result += pendingAnsi;
                pendingAnsi = "";
            }
            result += "\t";
            width += 3;
            i++;
            continue;
        }
        let end = i;
        while (end < text.length && text[end] !== "\t") {
            const nextAnsi = extractAnsiCode(text, end);
            if (nextAnsi) {
                break;
            }
            end++;
        }
        for (const { segment } of graphemeSegmenter.segment(text.slice(i, end))) {
            const w = graphemeWidth(segment);
            if (width + w > maxWidth) {
                return { text: result, width };
            }
            if (pendingAnsi) {
                result += pendingAnsi;
                pendingAnsi = "";
            }
            result += segment;
            width += w;
        }
        i = end;
    }
    return { text: result, width };
}
function finalizeTruncatedResult(prefix, prefixWidth, ellipsis, ellipsisWidth, maxWidth, pad) {
    const reset = "\x1b[0m";
    const hyperlinkClose = getActiveOsc8Close(prefix);
    const visibleWidth = prefixWidth + ellipsisWidth;
    let result;
    if (ellipsis.length > 0) {
        result = `${prefix}${hyperlinkClose}${reset}${ellipsis}${reset}`;
    }
    else {
        result = `${prefix}${hyperlinkClose}${reset}`;
    }
    return pad ? result + " ".repeat(Math.max(0, maxWidth - visibleWidth)) : result;
}
/**
 * Calculate the terminal width of a single grapheme cluster.
 * Based on code from the string-width library, but includes a possible-emoji
 * check to avoid running the RGI_Emoji regex unnecessarily.
 */
function graphemeWidth(segment) {
    if (segment === "\t") {
        return 3;
    }
    // Some marks occupy cells even without a base character.
    if (terminalSpacingMarkRegex.test(segment)) {
        return [...segment].length;
    }
    // Zero-width clusters
    if (zeroWidthRegex.test(segment)) {
        return 0;
    }
    // keycap emoji（1️⃣ 2️⃣ … #️⃣ *️⃣）：digit/#/* + U+20E3（combining enclosing keycap）。
    // 带不带 VS16 终端都按 2 格宽渲染；EAW 表把 base 判窄、U+20E3 当 mark → 只算 1 格 → 叠字/光标错位（用户报"4️⃣ 和字重叠"）。
    if (segment.includes("\u20E3")) {
        return 2;
    }
    // Emoji check with pre-filter（2026-09-11 验证：⚠️/✅/🔄/🟢 等常见 emoji 在 Intl.Segmenter
    // 下保持为单个 grapheme，couldBeEmoji 通过 0x2600..0x27bf 范围 + VS16 检测正确识别，
    // rgiEmojiRegex 匹配成功返回 2。圈数字 ①②③ 在下方 0x2460-0x24ff 单独处理。
    // 2026-09-23：textEmojiRegex 补上「不带 VS16 但终端画宽」的 emoji（⚠ ❤），仍是 2 格。
    // 如果有终端下 emoji 对齐问题，原因更可能在字体渲染侧而非宽度计算。）
    if (couldBeEmoji(segment) && (rgiEmojiRegex.test(segment) || textEmojiRegex.test(segment))) {
        return 2;
    }
    // Get base visible codepoint
    const base = segment.replace(leadingNonPrintingRegex, "");
    const cp = base.codePointAt(0);
    if (cp === undefined) {
        return 0;
    }
    // Regional indicator symbols (U+1F1E6..U+1F1FF) are often rendered as
    // full-width emoji in terminals, even when isolated during streaming.
    // Keep width conservative (2) to avoid terminal auto-wrap drift artifacts.
    if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
        return 2;
    }
    let width = eastAsianWidth(cp);
    // teyvat 2026-08-14：全角序号 ①②③（U+2460-24FF Enclosed Alphanumerics，EAW=ambiguous）
    // iTerm2 中文环境按 2 列全角渲染，但 get-east-asian-width 默认按 1 列 → 叠字/折行错乱。
    // 注意：不能整体 ambiguousAsWide（Box Drawing │ 等 ambiguous 字符在终端是 1 列窄），只对序号强制 2。
    // teyvat 2026-09-13（用户：含 ② 的表格行右边框缩进一格）："排版按 2 格"只解决了字形重叠，终端实际只分配 1 格
    // （iTerm2 / Terminal.app / tmux 默认 ambiguous=narrow）→ 行比边框短 1 格。补齐契约：输出层在序号后补一个真实空格
    // （padEnclosedForNarrowCells，terminal.js write 调用），排版 2 格 = 屏幕 2 格；终端本身给 2 格（tui.js 启动 CPR 探测）时不补。
    if (cp >= 0x2460 && cp <= 0x24ff) width = 2;
    // teyvat 2026-09-17（ISSUE 261）：Windows 系终端（win32 / WSL / Windows Terminal）+ CJK 字体
    // 把 ambiguous / neutral 符号（→ ❯ ∴ • ◆ ✓ ⏺ ⎿ …）画成 2 格，而 EAW 表按 1 格算 → 行尾溢出 1 格，
    // 终端在最右列硬折、续行 col 0 顶头（用户报"Read 后面的地址换行第二行顶头"）。
    // EAW 表只能当候选集（不少符号 EAW 是 neutral，表里本来就查不出），唯一可靠判据是终端实测（CPR）。
    // 只在"终端实测说这类符号占 2 格"时纠正；黑名单（框线/拉丁/数学/货币/序号）恒 1 格。
    if (ambiguousCells() === 2 && isAmbiguousWideCp(cp)) width = 2;
    // Intl.Segmenter can group multiple terminal-spacing code points into one
    // grapheme. Count trailing visible code points that terminals may allocate
    // cells for: Indic consonants after marks, halfwidth/fullwidth forms, and
    // Thai/Lao AM vowels.
    let followsMark = false;
    const chars = [...base];
    for (const char of chars.slice(1)) {
        if (terminalSpacingMarkRegex.test(char)) {
            width += 1;
            followsMark = false;
        }
        else if (markCharRegex.test(char)) {
            followsMark = true;
        }
        else if (!nonPrintingCharRegex.test(char)) {
            const c = char.codePointAt(0);
            if (followsMark || (c >= 0xff00 && c <= 0xffef)) {
                // halfwidth + fullwidth forms
                width += eastAsianWidth(c);
            }
            else if (c === 0x0e33 || c === 0x0eb3) {
                width += 1;
            }
            followsMark = false;
        }
    }
    return width;
}
/**
 * teyvat 2026-09-13：全角序号的"两格契约"输出侧（见 graphemeWidth 里的注释）。
 * 排版把 ①②③（U+2460-24FF）算作 2 格；终端只分配 1 格时（默认假设；tui.js 启动用 CPR 探测，结果写
 * globalThis.__genshinEnclosedCells = 1|2；也可用环境变量 GENSHIN_ENCLOSED_CELLS 指定），在每个序号后补一个真实空格，
 * 让屏幕占位 = 排版占位，表格边框 / 折行 / 光标列全部对齐。终端分配 2 格时原样输出。
 * 只在 terminal.js 的 write() 出口调用一次——不要在组件层调用（会被 visibleWidth 重复计算）。
 */
export const enclosedAlnumRegex = /[①-⓿]/g;
export function padEnclosedForNarrowCells(str) {
  if (typeof str !== "string") return str;
  if (globalThis.__genshinEnclosedCells === 2) return str;
  if (!/[①-⓿]/.test(str)) return str;
  return str.replace(enclosedAlnumRegex, "$& ");
}
/**
 * teyvat 2026-09-17（ISSUE 261）：ambiguous/neutral 符号宽度判据。
 * 终端实测（tui.js 启动 CPR 探测 → globalThis.__genshinAmbiguousCells = 1|2；GENSHIN_AMBIGUOUS_CELLS 可指定）
 * 说这类符号占 2 格时才按 2 格算；探测不到 → 退化：Windows 系（win32/WSL/WT）按 2 格，其余按 1 格（mac/linux 不变）。
 * 用"符号区块"而不是 EAW 表——不少符号 EAW 是 neutral，表里查不出问题，但 CJK 字体按全角画。
 */
const AMBIGUOUS_WIDE_BLOCKS = [
    [0x2190, 0x21ff], // 箭头 → ↑
    [0x2300, 0x23ff], // 杂项技术 ⏺ ⎿ ⌘
    [0x25a0, 0x25ff], // 几何 + 白圆点 ◆ ◦ ●
    [0x2600, 0x26ff], // 杂项符号 ★ ☆
    [0x2700, 0x27bf], // 装饰 ✓ ✳ ❄ ❯
    [0x2b00, 0x2bff], // 杂项箭头/几何
    [0x1f000, 0x1faff] // emoji 兜底
];
// 黑名单（恒 1 格，即使落在候选区块里也不纠正）：框线/块元素、拉丁/希腊/西里尔、货币、数学运算符、带圈数字
const AMBIGUOUS_NARROW_BLOCKS = [
    [0x2500, 0x259f], // 框线 + 块元素（必须 1 格）
    [0x00a1, 0x04ff], // 拉丁扩展 / 希腊 / 西里尔
    [0x2010, 0x203f], // 标点
    [0x20a0, 0x218f], // 货币 + 字母式符号
    [0x2200, 0x22ff], // 数学运算符
    [0x2460, 0x24ff]  // 带圈数字（已有专门处理）
];
// 落在窄区块里、但 CJK 字体常按全角画的符号（例外）
const AMBIGUOUS_WIDE_EXCEPT = new Set([0x2022 /* • 着重号 */]);
function inBlocks(cp, blocks) {
    for (const [lo, hi] of blocks) { if (cp >= lo && cp <= hi) return true; }
    return false;
}
export function isAmbiguousWideCp(cp) {
    if (AMBIGUOUS_WIDE_EXCEPT.has(cp)) return true;
    if (inBlocks(cp, AMBIGUOUS_NARROW_BLOCKS)) return false;
    return inBlocks(cp, AMBIGUOUS_WIDE_BLOCKS);
}
let _ambiguousCellsFallback;
let _ambiguousCellsLast;
export function ambiguousCells() {
    const v = globalThis.__genshinAmbiguousCells;
    let resolved;
    if (v === 1 || v === 2) {
        resolved = v;
    } else {
        if (_ambiguousCellsFallback === undefined) {
            // 探测未出/不可用：Windows 系按 2 格（CJK 字体全角），其余按 1 格
            const isWinTerm = process.platform === "win32"
                || !!process.env.WSL_DISTRO_NAME || !!process.env.WSL_INTEROP
                || !!process.env.WT_SESSION;
            _ambiguousCellsFallback = isWinTerm ? 2 : 1;
        }
        resolved = _ambiguousCellsFallback;
    }
    // 判据变化（探测回包/环境变量）→ 清宽度缓存；否则 visibleWidth 会回旧的 1 格值，纠正不生效
    if (resolved !== _ambiguousCellsLast) {
        _ambiguousCellsLast = resolved;
        try { widthCache.clear(); } catch { /* widthCache 未就绪（模块初始化期） */ }
    }
    return resolved;
}
/**
 * Calculate the visible width of a string in terminal columns.
 */
export function visibleWidth(str) {
    if (str.length === 0) {
        return 0;
    }
    // Fast path: pure ASCII printable
    if (isPrintableAscii(str)) {
        return str.length;
    }
    // Check cache
    // teyvat 2026-09-17（ISSUE 261）：缓存键带上 ambiguous 判据（1|2）——探测回包后判据变，
    // 旧键自然落空、重算为新宽度（否则 visibleWidth 直接命中旧值，纠正不生效）。
    const cacheKey = str + "\u0000" + ambiguousCells();
    const cached = widthCache.get(cacheKey);
    if (cached !== undefined) {
        return cached;
    }
    // Normalize: tabs to 3 spaces, strip ANSI escape codes
    let clean = str;
    if (str.includes("\t")) {
        clean = clean.replace(/\t/g, "   ");
    }
    if (clean.includes("\x1b")) {
        let out = "", seg = 0, i = 0;
        while (i < clean.length) {
            const ansi = extractAnsiCode(clean, i);
            if (ansi) { out += clean.slice(seg, i); i += ansi.length; seg = i; }
            else i++;
        }
        clean = seg === 0 ? clean : out + clean.slice(seg);
    }
    // Calculate width
    let width = 0;
    for (const { segment } of graphemeSegmenter.segment(clean)) {
        width += graphemeWidth(segment);
    }
    // Cache result
    if (widthCache.size >= WIDTH_CACHE_SIZE) {
        const firstKey = widthCache.keys().next().value;
        if (firstKey !== undefined) {
            widthCache.delete(firstKey);
        }
    }
    widthCache.set(cacheKey, width);
    return width;
}
/** Remove ANSI, OSC, and APC control sequences while preserving visible text. */
export function stripTerminalSequences(str) {
    if (!str.includes("\x1b"))
        return str;
    let result = "";
    let i = 0;
    while (i < str.length) {
        const ansi = extractAnsiCode(str, i);
        if (ansi) {
            i += ansi.length;
            continue;
        }
        result += str[i];
        i++;
    }
    return result;
}
/** Return the terminal-cell range occupied by the grapheme at a visible column. */
export function getGraphemeCellRange(line, column) {
    let currentCol = 0;
    let i = 0;
    while (i < line.length) {
        const ansi = extractAnsiCode(line, i);
        if (ansi) {
            i += ansi.length;
            continue;
        }
        let textEnd = i;
        while (textEnd < line.length && !extractAnsiCode(line, textEnd))
            textEnd++;
        for (const { segment } of graphemeSegmenter.segment(line.slice(i, textEnd))) {
            const width = graphemeWidth(segment);
            if (width > 0 && column >= currentCol && column < currentCol + width) {
                return { start: currentCol, end: currentCol + width };
            }
            currentCol += width;
        }
        i = textEnd;
    }
    return undefined;
}
/** Return the OSC 8 hyperlink covering a visible terminal column. */
export function getOsc8LinkAtColumn(line, column) {
    let activeUrl;
    let currentCol = 0;
    let i = 0;
    while (i < line.length) {
        const ansi = extractAnsiCode(line, i);
        if (ansi) {
            const hyperlink = /^\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)$/.exec(ansi.code);
            if (hyperlink)
                activeUrl = hyperlink[1] || undefined;
            i += ansi.length;
            continue;
        }
        let textEnd = i;
        while (textEnd < line.length && !extractAnsiCode(line, textEnd))
            textEnd++;
        for (const { segment } of graphemeSegmenter.segment(line.slice(i, textEnd))) {
            const width = segment === "\t" ? 3 : graphemeWidth(segment);
            if (column >= currentCol && column < currentCol + width)
                return activeUrl;
            currentCol += width;
        }
        i = textEnd;
    }
    return undefined;
}
/**
 * Normalize text for terminal output without changing logical editor content.
 * Some terminals render precomposed Thai/Lao AM vowels inconsistently during
 * differential repaint. Their compatibility decompositions have the same cell
 * width but avoid stale-cell artifacts in terminal renderers. Visible tabs are
 * expanded to the fixed width used by layout so terminal tab stops cannot wrap
 * a logical line, while tabs inside terminal string sequences stay untouched.
 */
const THAI_LAO_AM_REGEX = /[\u0e33\u0eb3]/;
const THAI_LAO_AM_GLOBAL_REGEX = /[\u0e33\u0eb3]/g;
export function normalizeTerminalOutput(str) {
    let normalized = str;
    if (THAI_LAO_AM_REGEX.test(normalized)) {
        normalized = normalized.replace(THAI_LAO_AM_GLOBAL_REGEX, (char) => char === "\u0e33" ? "\u0e4d\u0e32" : "\u0ecd\u0eb2");
    }
    if (!normalized.includes("\t"))
        return normalized;
    let result = "";
    let i = 0;
    while (i < normalized.length) {
        const ansi = extractAnsiCode(normalized, i);
        if (ansi) {
            result += ansi.code;
            i += ansi.length;
            continue;
        }
        result += normalized[i] === "\t" ? "   " : normalized[i];
        i++;
    }
    return result;
}
/**
 * Extract ANSI escape sequences from a string at the given position.
 */
export function extractAnsiCode(str, pos) {
    if (pos >= str.length || str[pos] !== "\x1b")
        return null;
    const next = str[pos + 1];
    // CSI sequence: ESC [ ... m/G/K/H/J
    if (next === "[") {
        let j = pos + 2;
        while (j < str.length && !/[mGKHJ]/.test(str[j]))
            j++;
        if (j < str.length)
            return { code: str.substring(pos, j + 1), length: j + 1 - pos };
        return null;
    }
    // OSC sequence: ESC ] ... BEL or ESC ] ... ST (ESC \)
    // Used for hyperlinks (OSC 8), window titles, etc.
    if (next === "]") {
        let j = pos + 2;
        while (j < str.length) {
            if (str[j] === "\x07")
                return { code: str.substring(pos, j + 1), length: j + 1 - pos };
            if (str[j] === "\x1b" && str[j + 1] === "\\")
                return { code: str.substring(pos, j + 2), length: j + 2 - pos };
            j++;
        }
        return null;
    }
    // APC sequence: ESC _ ... BEL or ESC _ ... ST (ESC \)
    // Used for cursor marker and application-specific commands
    if (next === "_") {
        let j = pos + 2;
        while (j < str.length) {
            if (str[j] === "\x07")
                return { code: str.substring(pos, j + 1), length: j + 1 - pos };
            if (str[j] === "\x1b" && str[j + 1] === "\\")
                return { code: str.substring(pos, j + 2), length: j + 2 - pos };
            j++;
        }
        return null;
    }
    return null;
}
function parseOsc8Hyperlink(ansiCode) {
    if (!ansiCode.startsWith("\x1b]8;")) {
        return undefined;
    }
    const terminator = ansiCode.endsWith("\x07") ? "\x07" : "\x1b\\";
    const body = ansiCode.slice(4, terminator === "\x07" ? -1 : -2);
    const separatorIndex = body.indexOf(";");
    if (separatorIndex === -1) {
        return undefined;
    }
    const params = body.slice(0, separatorIndex);
    const url = body.slice(separatorIndex + 1);
    if (!url) {
        return null;
    }
    return { params, url, terminator };
}
function formatOsc8Hyperlink(hyperlink) {
    return `\x1b]8;${hyperlink.params};${hyperlink.url}${hyperlink.terminator}`;
}
function formatOsc8Close(terminator) {
    return `\x1b]8;;${terminator}`;
}
function getActiveOsc8Close(prefix) {
    if (!prefix.includes("\x1b]8;")) {
        return "";
    }
    let activeHyperlink = null;
    let i = 0;
    while (i < prefix.length) {
        const ansi = extractAnsiCode(prefix, i);
        if (ansi) {
            const hyperlink = parseOsc8Hyperlink(ansi.code);
            if (hyperlink !== undefined) {
                activeHyperlink = hyperlink;
            }
            i += ansi.length;
        }
        else {
            i++;
        }
    }
    return activeHyperlink ? formatOsc8Close(activeHyperlink.terminator) : "";
}
/**
 * Track active ANSI SGR codes to preserve styling across line breaks.
 */
class AnsiCodeTracker {
    // Track individual attributes separately so we can reset them specifically
    bold = false;
    dim = false;
    italic = false;
    underline = false;
    blink = false;
    inverse = false;
    hidden = false;
    strikethrough = false;
    fgColor = null; // Stores the full code like "31" or "38;5;240"
    bgColor = null; // Stores the full code like "41" or "48;5;240"
    activeHyperlink = null;
    process(ansiCode) {
        // OSC 8 hyperlink: \x1b]8;;<url>\x1b\\ (open) or \x1b]8;;\x1b\\ (close).
        // Preserve the original terminator because some terminals only make BEL-terminated
        // links clickable. OAuth login URLs use BEL, so reopening wrapped lines with ST
        // made only the first physical line clickable in those terminals.
        const hyperlink = parseOsc8Hyperlink(ansiCode);
        if (hyperlink !== undefined) {
            this.activeHyperlink = hyperlink;
            return;
        }
        if (!ansiCode.endsWith("m")) {
            return;
        }
        // Extract the parameters between \x1b[ and m
        const match = ansiCode.match(/\x1b\[([\d;]*)m/);
        if (!match)
            return;
        const params = match[1];
        if (params === "" || params === "0") {
            // Full reset
            this.reset();
            return;
        }
        // Parse parameters (can be semicolon-separated)
        const parts = params.split(";");
        let i = 0;
        while (i < parts.length) {
            const code = Number.parseInt(parts[i], 10);
            // Handle 256-color and RGB codes which consume multiple parameters
            if (code === 38 || code === 48) {
                // 38;5;N (256 color fg) or 38;2;R;G;B (RGB fg)
                // 48;5;N (256 color bg) or 48;2;R;G;B (RGB bg)
                if (parts[i + 1] === "5" && parts[i + 2] !== undefined) {
                    // 256 color: 38;5;N or 48;5;N
                    const colorCode = `${parts[i]};${parts[i + 1]};${parts[i + 2]}`;
                    if (code === 38) {
                        this.fgColor = colorCode;
                    }
                    else {
                        this.bgColor = colorCode;
                    }
                    i += 3;
                    continue;
                }
                else if (parts[i + 1] === "2" && parts[i + 4] !== undefined) {
                    // RGB color: 38;2;R;G;B or 48;2;R;G;B
                    const colorCode = `${parts[i]};${parts[i + 1]};${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
                    if (code === 38) {
                        this.fgColor = colorCode;
                    }
                    else {
                        this.bgColor = colorCode;
                    }
                    i += 5;
                    continue;
                }
            }
            // Standard SGR codes
            switch (code) {
                case 0:
                    this.reset();
                    break;
                case 1:
                    this.bold = true;
                    break;
                case 2:
                    this.dim = true;
                    break;
                case 3:
                    this.italic = true;
                    break;
                case 4:
                    this.underline = true;
                    break;
                case 5:
                    this.blink = true;
                    break;
                case 7:
                    this.inverse = true;
                    break;
                case 8:
                    this.hidden = true;
                    break;
                case 9:
                    this.strikethrough = true;
                    break;
                case 21:
                    this.bold = false;
                    break; // Some terminals
                case 22:
                    this.bold = false;
                    this.dim = false;
                    break;
                case 23:
                    this.italic = false;
                    break;
                case 24:
                    this.underline = false;
                    break;
                case 25:
                    this.blink = false;
                    break;
                case 27:
                    this.inverse = false;
                    break;
                case 28:
                    this.hidden = false;
                    break;
                case 29:
                    this.strikethrough = false;
                    break;
                case 39:
                    this.fgColor = null;
                    break; // Default fg
                case 49:
                    this.bgColor = null;
                    break; // Default bg
                default:
                    // Standard foreground colors 30-37, 90-97
                    if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
                        this.fgColor = String(code);
                    }
                    // Standard background colors 40-47, 100-107
                    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
                        this.bgColor = String(code);
                    }
                    break;
            }
            i++;
        }
    }
    reset() {
        this.bold = false;
        this.dim = false;
        this.italic = false;
        this.underline = false;
        this.blink = false;
        this.inverse = false;
        this.hidden = false;
        this.strikethrough = false;
        this.fgColor = null;
        this.bgColor = null;
        // SGR reset does not affect OSC 8 hyperlink state
    }
    /** Clear all state for reuse. */
    clear() {
        this.reset();
        this.activeHyperlink = null;
    }
    getActiveCodes() {
        const codes = [];
        if (this.bold)
            codes.push("1");
        if (this.dim)
            codes.push("2");
        if (this.italic)
            codes.push("3");
        if (this.underline)
            codes.push("4");
        if (this.blink)
            codes.push("5");
        if (this.inverse)
            codes.push("7");
        if (this.hidden)
            codes.push("8");
        if (this.strikethrough)
            codes.push("9");
        if (this.fgColor)
            codes.push(this.fgColor);
        if (this.bgColor)
            codes.push(this.bgColor);
        let result = codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
        if (this.activeHyperlink) {
            result += formatOsc8Hyperlink(this.activeHyperlink);
        }
        return result;
    }
    hasActiveCodes() {
        return (this.bold ||
            this.dim ||
            this.italic ||
            this.underline ||
            this.blink ||
            this.inverse ||
            this.hidden ||
            this.strikethrough ||
            this.fgColor !== null ||
            this.bgColor !== null ||
            this.activeHyperlink !== null);
    }
    /**
     * Get reset codes for attributes that need to be turned off at line end.
     * Underline must be closed to prevent bleeding into padding.
     * Active OSC 8 hyperlinks must be closed and re-opened on the next line.
     * Returns empty string if no attributes need closing.
     */
    getLineEndReset() {
        let result = "";
        if (this.underline) {
            result += "\x1b[24m"; // Underline off only
        }
        if (this.activeHyperlink) {
            result += formatOsc8Close(this.activeHyperlink.terminator); // Re-opened at line start via getActiveCodes()
        }
        return result;
    }
}
function updateTrackerFromText(text, tracker) {
    let i = 0;
    while (i < text.length) {
        const ansiResult = extractAnsiCode(text, i);
        if (ansiResult) {
            tracker.process(ansiResult.code);
            i += ansiResult.length;
        }
        else {
            i++;
        }
    }
}
/**
 * Split text into words while keeping ANSI codes attached.
 */
function splitIntoTokensWithAnsi(text) {
    const tokens = [];
    let current = "";
    let pendingAnsi = ""; // ANSI codes waiting to be attached to next visible content
    let currentKind = null;
    let i = 0;
    const flushCurrent = () => {
        if (!current) {
            return;
        }
        tokens.push(current);
        current = "";
        currentKind = null;
    };
    while (i < text.length) {
        const ansiResult = extractAnsiCode(text, i);
        if (ansiResult) {
            // Hold ANSI codes separately - they'll be attached to the next visible char
            pendingAnsi += ansiResult.code;
            i += ansiResult.length;
            continue;
        }
        let end = i;
        while (end < text.length && !extractAnsiCode(text, end)) {
            end++;
        }
        for (const { segment } of graphemeSegmenter.segment(text.slice(i, end))) {
            const segmentIsSpace = segment === " ";
            if (!segmentIsSpace && cjkBreakRegex.test(segment)) {
                flushCurrent();
                const token = pendingAnsi + segment;
                pendingAnsi = "";
                tokens.push(token);
                continue;
            }
            const segmentKind = segmentIsSpace ? "space" : "word";
            if (current && currentKind !== segmentKind) {
                flushCurrent();
            }
            // Attach any pending ANSI codes to this visible character
            if (pendingAnsi) {
                current += pendingAnsi;
                pendingAnsi = "";
            }
            currentKind = segmentKind;
            current += segment;
        }
        i = end;
    }
    // Handle any remaining pending ANSI codes (attach to last token)
    if (pendingAnsi) {
        if (current) {
            current += pendingAnsi;
        }
        else if (tokens.length > 0) {
            tokens[tokens.length - 1] += pendingAnsi;
        }
        else {
            current = pendingAnsi;
        }
    }
    if (current) {
        tokens.push(current);
    }
    return tokens;
}
/**
 * Wrap text with ANSI codes preserved.
 *
 * ONLY does word wrapping - NO padding, NO background colors.
 * Returns lines where each line is <= width visible chars.
 * Active ANSI codes are preserved across line breaks.
 *
 * @param text - Text to wrap (may contain ANSI codes and newlines)
 * @param width - Maximum visible width per line
 * @returns Array of wrapped lines (NOT padded to width)
 */
// teyvat 2026-08-15（ISSUE 092 续）：wrapTextWithAnsi 行级 memo——"窗口没变化就不从头渲染"
// 的落点。折行结果由 (text, width) 唯一决定，此前每帧对 transcript 全部行重跑
// Intl.Segmenter 分词（sample 实测主线程 74% 在 flatMap→Segmenter 链），元凶就是
// 没变化的行每帧都从零重折。LRU 缓存；命中返回浅拷贝（调用方会就地改数组元素，
// 如 hangWrapText 的 "/"-断点复原）；超长文本不缓存防内存膨胀。
const _wrapCache = new Map();
const _wrapCacheMax = 4096;
const _wrapCacheMaxLen = 1024;
export function wrapTextWithAnsi(text, width) {
    const key = width + "\u0000" + text;
    const hit = _wrapCache.get(key);
    if (hit !== undefined) {
        // 刷新 LRU 位置；浅拷贝返回，保护缓存不被调用方就地修改
        _wrapCache.delete(key);
        _wrapCache.set(key, hit);
        return [...hit];
    }
    const result = _wrapTextWithAnsiUncached(text, width);
    if (text && text.length <= _wrapCacheMaxLen && result.length > 0) {
        if (_wrapCache.size >= _wrapCacheMax) {
            const oldest = _wrapCache.keys().next().value;
            if (oldest !== undefined) _wrapCache.delete(oldest);
        }
        _wrapCache.set(key, result);
        return [...result];
    }
    return result;
}
function _wrapTextWithAnsiUncached(text, width) {
    if (!text) {
        return [""];
    }
    // Handle newlines by processing each line separately
    // Track ANSI state across lines so styles carry over after literal newlines
    const inputLines = text.split(/\r\n|\r|\n/);
    const result = [];
    const tracker = new AnsiCodeTracker();
    for (const inputLine of inputLines) {
        // Prepend active ANSI codes from previous lines (except for first line)
        const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
        const wrappedLines = wrapSingleLine(prefix + inputLine, width);
        for (const wrappedLine of wrappedLines) {
            result.push(wrappedLine);
        }
        // Update tracker with codes from this line for next iteration
        updateTrackerFromText(inputLine, tracker);
    }
    return result.length > 0 ? result : [""];
}
function wrapSingleLine(line, width) {
    if (!line) {
        return [""];
    }
    const visibleLength = visibleWidth(line);
    if (visibleLength <= width) {
        return [line];
    }
    const wrapped = [];
    const tracker = new AnsiCodeTracker();
    const tokens = splitIntoTokensWithAnsi(line);
    let currentLine = "";
    let currentVisibleLength = 0;
    for (const token of tokens) {
        const tokenVisibleLength = visibleWidth(token);
        const isWhitespace = token.trim() === "";
        // Token itself is too long - break it character by character
        if (tokenVisibleLength > width && !isWhitespace) {
            let longToken = token;
            if (currentLine) {
                // 2026-09-24（用户：URL 折行多空格）：leading 空格（缩进）单独成 currentLine 时，长 token 会把纯空格 push 成空行。
                // 纯 whitespace 的 currentLine 合并到长 token 前一起折（保留缩进，不再产生空行）。
                if (currentLine.trim() === "") {
                    longToken = currentLine + token;
                } else {
                    // Add specific reset for underline only (preserves background)
                    const lineEndReset = tracker.getLineEndReset();
                    if (lineEndReset) {
                        currentLine += lineEndReset;
                    }
                    wrapped.push(currentLine);
                }
                currentLine = "";
                currentVisibleLength = 0;
            }
            // Break long token - breakLongWord handles its own resets
            const broken = breakLongWord(longToken, width, tracker);
            for (let i = 0; i < broken.length - 1; i++) {
                wrapped.push(broken[i]);
            }
            currentLine = broken[broken.length - 1];
            currentVisibleLength = visibleWidth(currentLine);
            continue;
        }
        // Check if adding this token would exceed width
        const totalNeeded = currentVisibleLength + tokenVisibleLength;
        if (totalNeeded > width && currentVisibleLength > 0) {
            // Trim trailing whitespace, then add underline reset (not full reset, to preserve background)
            let lineToWrap = currentLine.trimEnd();
            const lineEndReset = tracker.getLineEndReset();
            if (lineEndReset) {
                lineToWrap += lineEndReset;
            }
            wrapped.push(lineToWrap);
            if (isWhitespace) {
                // Don't start new line with whitespace
                currentLine = tracker.getActiveCodes();
                currentVisibleLength = 0;
            }
            else {
                currentLine = tracker.getActiveCodes() + token;
                currentVisibleLength = tokenVisibleLength;
            }
        }
        else {
            // Add to current line
            currentLine += token;
            currentVisibleLength += tokenVisibleLength;
        }
        updateTrackerFromText(token, tracker);
    }
    if (currentLine) {
        // No reset at end of final line - let caller handle it
        wrapped.push(currentLine);
    }
    // Trailing whitespace can cause lines to exceed the requested width
    return wrapped.length > 0 ? wrapped.map((line) => line.trimEnd()) : [""];
}
export const PUNCTUATION_REGEX = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;
/**
 * Check if a character is whitespace.
 */
export function isWhitespaceChar(char) {
    return /\s/.test(char);
}
/**
 * Check if a character is punctuation.
 */
export function isPunctuationChar(char) {
    return PUNCTUATION_REGEX.test(char);
}
/**
 * 长 token 折行时，在这些字符「之后」断开比较自然（路径分隔符/标点），而不是逐字硬切。
 * 2026-09-22（用户：URL/path/标识符被逐字硬切中间断）。
 */
function isBreakAfterChar(g) {
    return g === "/" || g === "\\" || g === "." || g === "," || g === ";" || g === ":" || g === "=" || g === "|" || g === "&" || g === ")" || g === "]" || g === "}" || g === ">" || g === "-" || g === "_";
}
function breakLongWord(word, width, tracker) {
    const lines = [];
    let currentLine = tracker.getActiveCodes();
    let currentWidth = 0;
    // First, separate ANSI codes from visible content
    // We need to handle ANSI codes specially since they're not graphemes
    let i = 0;
    const segments = [];
    while (i < word.length) {
        const ansiResult = extractAnsiCode(word, i);
        if (ansiResult) {
            segments.push({ type: "ansi", value: ansiResult.code });
            i += ansiResult.length;
        }
        else {
            // Find the next ANSI code or end of string
            let end = i;
            while (end < word.length) {
                const nextAnsi = extractAnsiCode(word, end);
                if (nextAnsi)
                    break;
                end++;
            }
            // Segment this non-ANSI portion into graphemes
            const textPortion = word.slice(i, end);
            for (const seg of graphemeSegmenter.segment(textPortion)) {
                segments.push({ type: "grapheme", value: seg.segment });
            }
            i = end;
        }
    }
    // Now process segments
    // 2026-09-22（用户：长 token 折行硬切词中间断——URL/path/标识符被逐字硬切）：
    // 跟踪最近的可断点字符（/ \ . , ; : = | & ) ] } > - _），溢出时优先从可断点折，而不是硬切。
    let lastBreakEnd = 0;   // currentLine 里最近可断点之后的字符下标（字符串索引）
    let lastBreakWidth = 0; // 该断点处的可见宽度
    for (const seg of segments) {
        if (seg.type === "ansi") {
            currentLine += seg.value;
            tracker.process(seg.value);
            continue;
        }
        const grapheme = seg.value;
        // Skip empty graphemes to avoid issues with string-width calculation
        if (!grapheme)
            continue;
        const graphemeWidth = visibleWidth(grapheme);
        if (currentWidth + graphemeWidth > width) {
            // 优先从最近的可断点折（断点至少占宽度 40%，避免碎行）
            if (lastBreakEnd > 0 && lastBreakWidth >= Math.floor(width * 0.4)) {
                const lineEndReset = tracker.getLineEndReset();
                lines.push(currentLine.slice(0, lastBreakEnd) + (lineEndReset || ""));
                currentLine = tracker.getActiveCodes() + currentLine.slice(lastBreakEnd);
                currentWidth -= lastBreakWidth;
                lastBreakEnd = 0;
                lastBreakWidth = 0;
            }
            else {
                // Add specific reset for underline only (preserves background)
                const lineEndReset = tracker.getLineEndReset();
                if (lineEndReset) {
                    currentLine += lineEndReset;
                }
                lines.push(currentLine);
                currentLine = tracker.getActiveCodes();
                currentWidth = 0;
                lastBreakEnd = 0;
                lastBreakWidth = 0;
            }
        }
        currentLine += grapheme;
        currentWidth += graphemeWidth;
        if (isBreakAfterChar(grapheme)) {
            lastBreakEnd = currentLine.length;
            lastBreakWidth = currentWidth;
        }
    }
    if (currentLine) {
        // No reset at end of final segment - caller handles continuation
        lines.push(currentLine);
    }
    return lines.length > 0 ? lines : [""];
}
/**
 * Apply background color to a line, padding to full width.
 *
 * @param line - Line of text (may contain ANSI codes)
 * @param width - Total width to pad to
 * @param bgFn - Background color function
 * @returns Line with background applied and padded to width
 */
// teyvat: 提取行尾的 ANSI SGR reset + OSC 8 close 序列（不可见序列链）
// —— 空格补在它们之前，避免尾部空格落在 OSC 8 close 之后导致部分终端超链接下划线异常
const TAIL_ANSI_OSC_RE = /((?:\x1b\][0-9;]*\x1b\\|\x1b\[[0-9;]*m)+)$/;
export function extractTailAnsiOsc(line) {
    const m = line.match(TAIL_ANSI_OSC_RE);
    return m ? m[0] : "";
}

export function applyBackgroundToLine(line, width, bgFn) {
    // Calculate padding needed
    const visibleLen = visibleWidth(line);
    const paddingNeeded = Math.max(0, width - visibleLen);
    if (paddingNeeded <= 0)
        return bgFn(line);
    const padding = " ".repeat(paddingNeeded);
    // Apply background to content + padding（teyvat: 尾部不可见序列留在空格之后）
    const tailSeq = extractTailAnsiOsc(line);
    const body = tailSeq ? line.slice(0, line.length - tailSeq.length) : line;
    return bgFn(body + padding + (tailSeq || ""));
}
/**
 * Truncate text to fit within a maximum visible width, adding ellipsis if needed.
 * Optionally pad with spaces to reach exactly maxWidth.
 * Properly handles ANSI escape codes (they don't count toward width).
 *
 * @param text - Text to truncate (may contain ANSI codes)
 * @param maxWidth - Maximum visible width
 * @param ellipsis - Ellipsis string to append when truncating (default: "...")
 * @param pad - If true, pad result with spaces to exactly maxWidth (default: false)
 * @returns Truncated text, optionally padded to exactly maxWidth
 */
export function truncateToWidth(text, maxWidth, ellipsis = "...", pad = false) {
    if (maxWidth <= 0) {
        return "";
    }
    if (text.length === 0) {
        return pad ? " ".repeat(maxWidth) : "";
    }
    const ellipsisWidth = visibleWidth(ellipsis);
    if (ellipsisWidth >= maxWidth) {
        const textWidth = visibleWidth(text);
        if (textWidth <= maxWidth) {
            return pad ? text + " ".repeat(maxWidth - textWidth) : text;
        }
        const clippedEllipsis = truncateFragmentToWidth(ellipsis, maxWidth);
        if (clippedEllipsis.width === 0) {
            return pad ? " ".repeat(maxWidth) : "";
        }
        return finalizeTruncatedResult("", 0, clippedEllipsis.text, clippedEllipsis.width, maxWidth, pad);
    }
    if (isPrintableAscii(text)) {
        if (text.length <= maxWidth) {
            return pad ? text + " ".repeat(maxWidth - text.length) : text;
        }
        const targetWidth = maxWidth - ellipsisWidth;
        return finalizeTruncatedResult(text.slice(0, targetWidth), targetWidth, ellipsis, ellipsisWidth, maxWidth, pad);
    }
    const targetWidth = maxWidth - ellipsisWidth;
    let result = "";
    let pendingAnsi = "";
    let visibleSoFar = 0;
    let keptWidth = 0;
    let keepContiguousPrefix = true;
    let overflowed = false;
    let exhaustedInput = false;
    const hasAnsi = text.includes("\x1b");
    const hasTabs = text.includes("\t");
    if (!hasAnsi && !hasTabs) {
        for (const { segment } of graphemeSegmenter.segment(text)) {
            const width = graphemeWidth(segment);
            if (keepContiguousPrefix && keptWidth + width <= targetWidth) {
                result += segment;
                keptWidth += width;
            }
            else {
                keepContiguousPrefix = false;
            }
            visibleSoFar += width;
            if (visibleSoFar > maxWidth) {
                overflowed = true;
                break;
            }
        }
        exhaustedInput = !overflowed;
    }
    else {
        let i = 0;
        while (i < text.length) {
            const ansi = extractAnsiCode(text, i);
            if (ansi) {
                pendingAnsi += ansi.code;
                i += ansi.length;
                continue;
            }
            if (text[i] === "\t") {
                if (keepContiguousPrefix && keptWidth + 3 <= targetWidth) {
                    if (pendingAnsi) {
                        result += pendingAnsi;
                        pendingAnsi = "";
                    }
                    result += "\t";
                    keptWidth += 3;
                }
                else {
                    keepContiguousPrefix = false;
                    pendingAnsi = "";
                }
                visibleSoFar += 3;
                if (visibleSoFar > maxWidth) {
                    overflowed = true;
                    break;
                }
                i++;
                continue;
            }
            let end = i;
            while (end < text.length && text[end] !== "\t") {
                const nextAnsi = extractAnsiCode(text, end);
                if (nextAnsi) {
                    break;
                }
                end++;
            }
            for (const { segment } of graphemeSegmenter.segment(text.slice(i, end))) {
                const width = graphemeWidth(segment);
                if (keepContiguousPrefix && keptWidth + width <= targetWidth) {
                    if (pendingAnsi) {
                        result += pendingAnsi;
                        pendingAnsi = "";
                    }
                    result += segment;
                    keptWidth += width;
                }
                else {
                    keepContiguousPrefix = false;
                    pendingAnsi = "";
                }
                visibleSoFar += width;
                if (visibleSoFar > maxWidth) {
                    overflowed = true;
                    break;
                }
            }
            if (overflowed) {
                break;
            }
            i = end;
        }
        exhaustedInput = i >= text.length;
    }
    if (!overflowed && exhaustedInput) {
        return pad ? text + " ".repeat(Math.max(0, maxWidth - visibleSoFar)) : text;
    }
    return finalizeTruncatedResult(result, keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
}
/**
 * Extract a range of visible columns from a line. Handles ANSI codes and wide chars.
 * @param strict - If true, exclude wide chars at boundary that would extend past the range
 */
export function sliceByColumn(line, startCol, length, strict = false) {
    return sliceWithWidth(line, startCol, length, strict).text;
}
/** Like sliceByColumn but also returns the actual visible width of the result. */
export function sliceWithWidth(line, startCol, length, strict = false) {
    if (length <= 0)
        return { text: "", width: 0 };
    const endCol = startCol + length;
    let result = "", resultWidth = 0, currentCol = 0, i = 0, pendingAnsi = "";
    while (i < line.length) {
        const ansi = extractAnsiCode(line, i);
        if (ansi) {
            if (currentCol >= startCol && currentCol < endCol)
                result += ansi.code;
            else if (currentCol < startCol)
                pendingAnsi += ansi.code;
            i += ansi.length;
            continue;
        }
        let textEnd = i;
        while (textEnd < line.length && !extractAnsiCode(line, textEnd))
            textEnd++;
        for (const { segment } of graphemeSegmenter.segment(line.slice(i, textEnd))) {
            const w = graphemeWidth(segment);
            const inRange = currentCol >= startCol && currentCol < endCol;
            const fits = !strict || currentCol + w <= endCol;
            if (inRange && fits) {
                if (pendingAnsi) {
                    result += pendingAnsi;
                    pendingAnsi = "";
                }
                result += segment;
                resultWidth += w;
            }
            currentCol += w;
            if (currentCol >= endCol)
                break;
        }
        i = textEnd;
        if (currentCol >= endCol)
            break;
    }
    return { text: result, width: resultWidth };
}
// Pooled tracker instance for extractSegments (avoids allocation per call)
const pooledStyleTracker = new AnsiCodeTracker();
/**
 * Extract "before" and "after" segments from a line in a single pass.
 * Used for overlay compositing where we need content before and after the overlay region.
 * Preserves styling from before the overlay that should affect content after it.
 */
export function extractSegments(line, beforeEnd, afterStart, afterLen, strictAfter = false) {
    let before = "", beforeWidth = 0, after = "", afterWidth = 0;
    let currentCol = 0, i = 0;
    let pendingAnsiBefore = "";
    let afterStarted = false;
    const afterEnd = afterStart + afterLen;
    // Track styling state so "after" inherits styling from before the overlay
    pooledStyleTracker.clear();
    while (i < line.length) {
        const ansi = extractAnsiCode(line, i);
        if (ansi) {
            // Track all SGR codes to know styling state at afterStart
            pooledStyleTracker.process(ansi.code);
            // Include ANSI codes in their respective segments
            if (currentCol < beforeEnd) {
                pendingAnsiBefore += ansi.code;
            }
            else if (currentCol >= afterStart && currentCol < afterEnd && afterStarted) {
                // Only include after we've started "after" (styling already prepended)
                after += ansi.code;
            }
            i += ansi.length;
            continue;
        }
        let textEnd = i;
        while (textEnd < line.length && !extractAnsiCode(line, textEnd))
            textEnd++;
        for (const { segment } of graphemeSegmenter.segment(line.slice(i, textEnd))) {
            const w = graphemeWidth(segment);
            if (currentCol < beforeEnd && currentCol + w <= beforeEnd) {
                if (pendingAnsiBefore) {
                    before += pendingAnsiBefore;
                    pendingAnsiBefore = "";
                }
                before += segment;
                beforeWidth += w;
            }
            else if (currentCol >= afterStart && currentCol < afterEnd) {
                const fits = !strictAfter || currentCol + w <= afterEnd;
                if (fits) {
                    // On first "after" grapheme, prepend inherited styling from before overlay
                    if (!afterStarted) {
                        after += pooledStyleTracker.getActiveCodes();
                        afterStarted = true;
                    }
                    after += segment;
                    afterWidth += w;
                }
            }
            currentCol += w;
            // Early exit: done with "before" only, or done with both segments
            if (afterLen <= 0 ? currentCol >= beforeEnd : currentCol >= afterEnd)
                break;
        }
        i = textEnd;
        if (afterLen <= 0 ? currentCol >= beforeEnd : currentCol >= afterEnd)
            break;
    }
    return { before, beforeWidth, after, afterWidth };
}
//# sourceMappingURL=utils.js.map