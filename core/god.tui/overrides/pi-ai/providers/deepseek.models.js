// pi-ai built-in model catalog for deepseek provider（teyvat override）.
// 2026-12-17（用户「调一下目录」）：按 DeepSeek 官方最新目录（pi-models 0.87.1 data/deepseek.json）同步——
//   · deepseek-flash  = DeepSeek-V4.1-Flash-1214（原生视觉 input ["text","image"]，1M context / 64K maxTokens）
//   · deepseek-v4-pro = DeepSeek-V4-Pro-0813（纯文本）
// 2026-12-18（ISSUE 287）：maxTokens 384000 → 64000。pi 发请求时把 messages + maxTokens 原样相加，
//   1M 窗口下 384K 的 output 预算会让 74% 的 messages（777k）直接 400 overflow（777k+384k>1M）
//   且 compact-and-retry 死锁。64K 足够 agent 输出（与 debug-01 的 models.json modelOverrides 对齐）。
//   旧 id deepseek-v4-flash / deepseek-v4-flash-vision-exp 已退役（官方仍接受、路由到 V4.1-Flash-1214 按 Flash 计费）；
//   teyvat 的默认模型 + per-agent 配置已一并迁到 deepseek-flash。
// 注：本文件是 pi 官方 deepseek.models.js 的 teyvat 定制版，发布走 install.sh 的 pi-ai override。
export const DEEPSEEK_MODELS = {
    "deepseek-flash": {
        id: "deepseek-flash",
        name: "DeepSeek V4.1 Flash",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        provider: "deepseek",
        reasoning: true,
        thinkingLevelMap: { "minimal": null, "low": "low", "medium": null, "high": "high", "max": "max" },
        input: ["text", "image"],
        cost: {
            input: 0.3,
            output: 1.2,
            cacheRead: 0.006,
            cacheWrite: 0,
        },
        contextWindow: 1000000,
        maxTokens: 64000,
        compat: { "supportsStore": false, "supportsDeveloperRole": false, "maxTokensField": "max_tokens", "requiresReasoningContentOnAssistantMessages": true, "thinkingFormat": "deepseek", "supportsStrictMode": true },
        inputLimits: { "images": { "resize": { "maxWidth": 2000, "maxHeight": 2000, "maxBytes": 4718592, "jpegQuality": 80 } } },
    },
    "deepseek-v4-pro": {
        id: "deepseek-v4-pro",
        name: "DeepSeek V4 Pro",
        api: "openai-completions",
        baseUrl: "https://api.deepseek.com",
        provider: "deepseek",
        reasoning: true,
        input: ["text"],
        cost: {
            input: 1.32,
            output: 3.96,
            cacheRead: 0.044,
            cacheWrite: 0,
        },
        contextWindow: 1000000,
        maxTokens: 64000,
        compat: { "supportsStore": false, "supportsDeveloperRole": false, "maxTokensField": "max_tokens", "requiresReasoningContentOnAssistantMessages": true, "thinkingFormat": "deepseek", "supportsStrictMode": true, "supportsMidConvoSystemMessages": true },
        thinkingLevelMap: { "minimal": null, "low": null, "medium": null, "high": "high", "max": "max" },
    },
};
