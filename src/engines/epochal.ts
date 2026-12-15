import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, SearchInput, SearchItem, SearchOutcome } from "../types.js";
import { cap, HttpError, httpJson, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";

const SIGNUP = "https://console.epochal.com";
const DEFAULT_BASE = "https://api.epochal.com";
const SNIPPET_MAX = 650;

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

function authHeaders(key?: string): Record<string, string> {
  // Epochal accepts the reserved value "keyless" on /v1/search and /v1/fetch (IP rate-limited).
  return { "content-type": "application/json", "x-api-key": key?.trim() || "keyless" };
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  const hasKeys = resolveActiveEntries("epochal", ctx).length > 0;
  const limit = cap(input.numResults, 5, 20);
  const data = await runWithKeyEntries(
    "epochal",
    ctx,
    { retryStatuses: [401, 402, 403, 429], allowKeylessFallback: !hasKeys },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/v1/search`,
        {
          method: "POST",
          headers: authHeaders(slot.key),
          body: JSON.stringify({ query: input.query, num_results: limit }),
        },
        { signal: ctx.signal, timeoutMs: 15_000, proxyUrl: slot.proxyUrl },
      ),
  );
  const items: SearchItem[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(data?.results) ? data.results : []) {
    const url = typeof r?.url === "string" ? r.url.trim() : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof r.title === "string" ? r.title.replace(/\s+/g, " ").trim() : "";
    const snippet = typeof r.snippet === "string" ? r.snippet.replace(/\s+/g, " ").trim().slice(0, SNIPPET_MAX) : undefined;
    items.push({
      title: title || url,
      url,
      snippet: snippet || undefined,
      published: typeof r.published_at === "string" ? r.published_at : undefined,
    });
    if (items.length >= limit) break;
  }
  if (!items.length) throw new Error("epochal: 未返回可用搜索结果");
  return { items };
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  const hasKeys = resolveActiveEntries("epochal", ctx).length > 0;
  const data = await runWithKeyEntries(
    "epochal",
    ctx,
    { retryStatuses: [401, 402, 403, 429], allowKeylessFallback: !hasKeys },
    async (slot) => {
      try {
        return await httpJson<any>(
          `${baseUrl(slot.baseUrl)}/v1/fetch`,
          {
            method: "POST",
            headers: authHeaders(slot.key),
            body: JSON.stringify({ url: input.url, max_characters: 100000 }),
          },
          { signal: ctx.signal, timeoutMs: 25_000, proxyUrl: slot.proxyUrl },
        );
      } catch (err) {
        if (err instanceof HttpError && (err.status === 400 || (err.status === 403 && err.body.includes("url_not_allowed")))) {
          throw new TargetFetchError(`epochal 目标页受限: ${(err as Error).message}`);
        }
        throw err;
      }
    },
  );
  if (data?.status !== "success") {
    const pe = data?.page_error;
    throw new TargetFetchError(`epochal 目标页错误 (${pe?.http_status_code ?? "?"}): ${pe?.message ?? ""}`.trim());
  }
  const content = typeof data.content === "string" ? data.content.trim() : "";
  if (!content) throw new TargetFetchError("epochal: 未提取到正文");
  const title = typeof data.title === "string" ? data.title.trim() : "";
  return title && !content.startsWith("#") ? `# ${title}\n\n${content}` : content;
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  // No documented balance endpoint; validate the key with a cheap fetch-less probe is not possible,
  // so report status only (search costs $0.005, avoid spending on refresh).
  void entry; void ctx;
  return { unit: "status", label: "已配置（余额请看控制台）", checkedAt: new Date().toISOString(), ok: true };
}

export const EPOCHAL: EngineAdapter = {
  meta: {
    id: "epochal",
    label: "Epochal",
    homepage: "https://epochal.com",
    signupUrl: SIGNUP,
    keyless: "ip",
    keylessCapabilities: ["search", "fetch"],
    capabilities: ["search", "fetch"],
    monthlyFree: 2000,
    quota: { period: "month", unit: "requests", estimated: true, costs: { search: 1, fetch: 1 } },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes: "Live Search $5/1k、Live Fetch $1/1k；每月送 $10（约 2,000 次搜索）。无 Key 时用 keyless 公共额度（限速）。AA 指数 85。",
    defaultEnabled: false,
  },
  search,
  fetchUrl,
  checkKeyBalance,
};
