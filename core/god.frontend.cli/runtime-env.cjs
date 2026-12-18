"use strict";
// runtime-env.cjs — 统一构建 agent 运行时环境变量（launcher.sh 与 daemon.cjs 共用唯一真相源）
// 2026-12-18（PROPOSAL 044 Stage A）：避免 daemon 子进程缺失 env-keys.sh / DEEPSEEK_API_KEY / PAIMON_CURRENT_VERSION。
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

/**
 * 解析 ~/.teyvat/config/env-keys.sh（仅解析 export KEY=VALUE / KEY=VALUE，不执行任意 shell）。
 */
function parseEnvKeysFile(filePath) {
  const out = {};
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    if (e && e.code !== "ENOENT") {
      console.error("[runtime-env] read env-keys.sh failed: " + ((e && e.message) || e));
    }
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      const q = val[0];
      val = val.slice(1, -1);
      if (q === '"') {
        val = val.replace(/\\(["\\$nrt])/g, (_, ch) => {
          if (ch === "n") return "\n";
          if (ch === "r") return "\r";
          if (ch === "t") return "\t";
          return ch;
        });
      }
    } else {
      // 去掉未加引号的行尾注释
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    out[key] = val;
  }
  return out;
}

/**
 * 从 config/models.json 读取字面量 DeepSeek key（与 launcher.sh __sync_dsk 同一真相源）。
 */
function readDeepseekApiKey(configDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(configDir, "models.json"), "utf8"));
    const k = j && j.providers && j.providers.deepseek && j.providers.deepseek.apiKey;
    if (typeof k === "string" && !k.startsWith("$") && k.trim()) return k.trim();
  } catch (e) {
    if (e && e.code !== "ENOENT") {
      console.error("[runtime-env] read models.json failed: " + ((e && e.message) || e));
    }
  }
  return "";
}

/**
 * 从 agent/version.json 读取当前部署版本号。
 */
function readCurrentVersion(paimonHome) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(paimonHome, "agent", "version.json"), "utf8"));
    if (j && typeof j.genshin === "string" && j.genshin.trim()) return j.genshin.trim();
  } catch (e) {
    if (e && e.code !== "ENOENT") {
      console.error("[runtime-env] read version.json failed: " + ((e && e.message) || e));
    }
  }
  return "";
}

/**
 * 构建带齐 env-keys.sh / DEEPSEEK_API_KEY / PAIMON_CURRENT_VERSION 的环境对象。
 */
function buildRuntimeEnv(baseEnv, paimonHome) {
  const home = paimonHome || (baseEnv && baseEnv.PAIMON_HOME) || path.join(os.homedir(), ".teyvat");
  const configDir = (baseEnv && baseEnv.PAIMON_CONFIG) || path.join(home, "config");
  const env = Object.assign({}, baseEnv || process.env);
  const fromKeys = parseEnvKeysFile(path.join(configDir, "env-keys.sh"));
  for (const [k, v] of Object.entries(fromKeys)) {
    env[k] = v;
  }
  const dsk = readDeepseekApiKey(configDir);
  if (dsk) env.DEEPSEEK_API_KEY = dsk;
  const ver = readCurrentVersion(home);
  if (ver) env.PAIMON_CURRENT_VERSION = ver;
  env.PAIMON_HOME = home;
  env.PAIMON_CONFIG = configDir;
  return env;
}

module.exports = {
  parseEnvKeysFile,
  readDeepseekApiKey,
  readCurrentVersion,
  buildRuntimeEnv,
};
