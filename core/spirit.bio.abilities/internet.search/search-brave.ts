// search-brave.ts — internet.search 供应商实现：Brave Search API
// 实现 SearchBackend 接口（search.ts）。轻量查询：快、免费、结构化结果列表。
// 057 教训：用 fetch 自动 gzip/代理；GFW 可能阻断（HTTP 000），失败时给出可诊断错误。

import type { SearchBackend, SearchResult, SearchResultItem } from "./search.ts";
import { serviceKey } from "#paths";
import { request as httpsRequest } from "node:https";

// 2026-12-17：本地 DNS 可能被污染（GFW 把 api.search.brave.com 指向假 IP → TLS 握手失败）。
// 正常 fetch 失败时，走 DoH（dns.google）拿真实 IP，再用自定义 lookup 直连（SNI/Host 仍是原域名）。
const BRAVE_HOST = "api.search.brave.com";
let _dohIp: string | null = null;
let _dohIpAt = 0;
const DOH_TTL_MS = 10 * 60 * 1000;

async function resolveViaDoH(host: string, timeoutMs: number): Promise<string | null> {
  const now = Date.now();
  if (_dohIp && now - _dohIpAt < DOH_TTL_MS) return _dohIp;
  try {
    const res = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(host)}&type=A`, {
      signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
    });
    if (!res.ok) return null;
    const j = (await res.json()) as { Answer?: Array<{ type: number; data: string }> };
    const a = (j.Answer ?? []).find((x) => x.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(x.data));
    if (a) { _dohIp = a.data; _dohIpAt = now; return a.data; }
  } catch { /* DoH 也失败 → 返回 null，走原错误路径 */ }
  return null;
}

function httpsGetViaIp(url: string, ip: string, headers: Record<string, string>, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = httpsRequest(
      {
        hostname: u.hostname,
        path: u.pathname + u.search,
        method: "GET",
        headers,
        timeout: timeoutMs,
        lookup: ((_hostname: string, options: any, cb: any) => {
          if (options && options.all) cb(null, [{ address: ip, family: 4 }]);
          else cb(null, ip, 4);
        }) as any,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { data += c; });
        res.on("end", () => resolve({ status: res.statusCode || 0, body: data }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

function parseBraveJson(body: string): { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } } {
  return JSON.parse(body) as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
}

export class BraveSearchBackend implements SearchBackend {
  private apiKey: string;
  constructor() {
    this.apiKey = serviceKey("brave", "apiKey") || "";
  }

  // ISSUE 119（2026-08-18，qwen-3-8-27b-infer-test-01）：支持 timeoutMs（旧版硬编码 10s 且调用方传不进）
  async search(query: string, options?: { count?: number; timeoutMs?: number }): Promise<SearchResult | { error: string }> {
    if (!this.apiKey) {
      return { error: "Brave API key 未配置（~/.teyvat/config/services.json 的 brave.apiKey）" };
    }
    const count = options?.count ?? 8;
    const timeoutMs = options?.timeoutMs ?? 10000;
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`;
    const headers = { "Accept": "application/json", "X-Subscription-Token": this.apiKey };
    const toResult = (j: { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } }): SearchResult => ({
      query,
      items: (j.web?.results ?? []).map((r) => ({
        title: r.title ?? "",
        url: r.url ?? "",
        description: r.description ?? "",
      })),
      provider: "brave",
    });
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        return { error: `Brave API HTTP ${res.status}: ${res.statusText}` };
      }
      return toResult(await res.json());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // DNS 污染兜底（2026-12-17）：本地 DNS 解析到假 IP → TLS 失败。走 DoH 拿真实 IP 直连再试一次。
      const ip = await resolveViaDoH(BRAVE_HOST, timeoutMs);
      if (ip) {
        try {
          const r = await httpsGetViaIp(url, ip, headers, timeoutMs);
          if (r.status < 400) return toResult(parseBraveJson(r.body));
          return { error: `Brave API HTTP ${r.status}` };
        } catch { /* DoH 直连也失败 → 走原错误路径 */ }
      }
      if (msg.includes("timeout") || msg.includes("abort")) {
        return { error: `Brave 搜索超时（${timeoutMs / 1000}s）: ${query}（若为 GFW 阻断，需配置代理）` };
      }
      return { error: `Brave 搜索失败: ${query} — ${msg}` };
    }
  }
}
