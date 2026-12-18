// check-imports.mjs — verify ESM import/export compatibility between override files
// Dynamically covers ALL overridden .js files under A.core/god.tui/{overrides,ui_elements}
// (expanded from the legacy 19-file hardcoded list).
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join, dirname, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PI_DIST = join(homedir(), ".local/lib/teyvat/runtime/node_modules/@earendil-works/pi-coding-agent/dist");
if (!existsSync(PI_DIST)) { console.error("  ERROR  runtime dist not found"); process.exit(1); }

const OVERRIDES = new Set([
  "main.js",
  "modes/interactive/interactive-mode.js",
  "modes/interactive/remote-session.js",
  "modes/interactive/components/footer.js",
  "modes/interactive/components/statebar.js",
  "modes/interactive/components/tool-execution.js",
  "modes/interactive/components/tool-renderers.js",
  "modes/interactive/components/blocks_nongod.js",
  "modes/interactive/components/blocks_god.js",
  "modes/interactive/components/env.js",
  "modes/interactive/components/custom-message.js",
  "modes/interactive/components/model-selector.js",
  "modes/interactive/components/assistant-message.js",
  "modes/rpc/rpc-mode.js",
  "core/agent-session.js",
  "core/model-registry.js",
  "core/system-prompt.js",
  "core/package-manager.js",
  "core/exec.js",
  "core/bash-executor.js",
  "core/slash-commands.js",
  "core/skills.js",
  "core/extensions/loader.js",
  "core/tools/execute.js",
  "core/tools/edit.js",
  "core/tools/read.js",
  "core/tools/write.js",
  "core/tools/ls.js",
  "core/tools/grep.js",
  "core/tools/find.js",
  "utils/changelog.js",
]);

function walkJs(baseDir, prefix = "") {
  if (!existsSync(baseDir)) return;
  for (const ent of readdirSync(baseDir, { withFileTypes: true })) {
    if (ent.name.startsWith(".")) continue;
    const abs = join(baseDir, ent.name);
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) walkJs(abs, rel);
    else if (ent.name.endsWith(".js")) OVERRIDES.add(rel);
  }
}

const CORE_OVERRIDES = resolve(__dirname, "../A.core/god.tui/overrides");
walkJs(join(CORE_OVERRIDES, "modes"), "modes");
walkJs(join(CORE_OVERRIDES, "pi-dist"), "");
walkJs(join(CORE_OVERRIDES, "core"), "core");
walkJs(join(CORE_OVERRIDES, "utils"), "utils");

let errors = 0;
let checked = 0;

for (const entry of OVERRIDES) {
  const fullPath = join(PI_DIST, entry);
  if (!existsSync(fullPath)) continue;
  checked++;
  const code = readFileSync(fullPath, "utf8");
  const importRe = /import\s*\{([^}]+)\}\s*from\s*["'](\.[^"']+)["']/g;
  let m;
  while ((m = importRe.exec(code)) !== null) {
    const names = m[1].split(",").map(s => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
    const specifier = m[2];
    const targetAbs = resolve(dirname(fullPath), specifier);
    const targetRel = relative(PI_DIST, targetAbs);
    if (!OVERRIDES.has(targetRel)) continue;
    if (!existsSync(targetAbs)) {
      console.error(`  ERROR  ${entry} imports from missing target ${specifier} (${targetRel})`);
      errors++;
      continue;
    }
    const targetCode = readFileSync(targetAbs, "utf8");
    for (const name of names) {
      const exportPatterns = [
        new RegExp(`export\\s+(async\\s+)?function\\s+${name}\\b`),
        new RegExp(`export\\s+(abstract\\s+)?class\\s+${name}\\b`),
        new RegExp(`export\\s+(const|let|var)\\s+${name}\\b`),
        new RegExp(`export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`),
        new RegExp(`export\\s+default\\s+.*\\b${name}\\b`),
      ];
      if (!exportPatterns.some(p => p.test(targetCode))) {
        console.error(`  ERROR  ${entry} imports '${name}' from ${specifier} — not exported`);
        errors++;
      }
    }
  }
}

if (errors > 0) {
  process.exit(1);
} else {
  console.log(`  OK  import/export check (${checked} override files)`);
}
