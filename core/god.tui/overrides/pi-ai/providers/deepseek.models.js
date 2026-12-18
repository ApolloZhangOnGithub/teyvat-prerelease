// pi-ai built-in model catalog for deepseek provider（teyvat override）.
// 2026-12-17（用户「调一下目录」）：按 DeepSeek 官方最新目录（pi-models 0.87.1 data/deepseek.json）同步——
//   · deepseek-flash  = DeepSeek-V4.1-Flash-1214（原生视觉 input ["text","image"]，1M context / 384K maxTokens）
//   · deepseek-v4-pro = DeepSeek-V4-Pro-0813（纯文本）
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
        maxTokens: 384000,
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
        maxTokens: 384000,
        compat: { "supportsStore": false, "supportsDeveloperRole": false, "maxTokensField": "max_tokens", "requiresReasoningContentOnAssistantMessages": true, "thinkingFormat": "deepseek", "supportsStrictMode": true, "supportsMidConvoSystemMessages": true },
        thinkingLevelMap: { "minimal": null, "low": null, "medium": null, "high": "high", "max": "max" },
    },
};
