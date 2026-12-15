import type { EngineAdapter, EngineContext, KeyBalance, KeyEntry, SearchInput, SearchItem, SearchOutcome } from "../types.js";
import { cap, httpJson, NeedsKeyError, resolveActiveEntries, runWithKeyEntries } from "./base.js";

const SIGNUP = "https://octen.ai/platform/api-keys";
const DEFAULT_BASE = "https://api.octen.ai";
const SNIPPET_MAX = 650;

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

class OctenBizError extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  if (!resolveActiveEntries("octen", ctx).length) throw new NeedsKeyError("octen", SIGNUP);
  const limit = cap(input.numResults, 5, 20);
  const data = await runWithKeyEntries(
    "octen",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    async (slot) => {
      const j = await httpJson<any>(
        `${baseUrl(slot.baseUrl)}/search`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": slot.key! },
          body: JSON.stringify({ query: input.query, count: limit, highlight: { enable: true, max_tokens: 200 } }),
        },
        { signal: ctx.signal, timeoutMs: 12_000, proxyUrl: slot.proxyUrl },
      );
      if (j && typeof j.code === "number" && j.code !== 0) {
        throw new OctenBizError(j.code, `octen: ${j.code} ${j.msg ?? ""}`.trim());
      }
      return j;
    },
  );
  const items: SearchItem[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(data?.data?.results) ? data.data.results : []) {
    const url = typeof r?.url === "string" ? r.url.trim() : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const title = typeof r.title === "string" ? r.title.replace(/\s+/g, " ").trim() : "";
    const snippet = typeof r.highlight === "string" ? r.highlight.replace(/\s+/g, " ").trim().slice(0, SNIPPET_MAX) : undefined;
    items.push({
      title: title || url,
      url,
      snippet: snippet || undefined,
      published: typeof r.time_published === "string" ? r.time_published : undefined,
    });
    if (items.length >= limit) break;
  }
  if (!items.length) throw new Error("octen: 未返回可用搜索结果");
  return { items };
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  void entry; void ctx;
  return { unit: "status", label: "已配置（余额请看控制台）", checkedAt: new Date().toISOString(), ok: true };
}

export const OCTEN: EngineAdapter = {
  meta: {
    id: "octen",
    label: "Octen",
    homepage: "https://octen.ai",
    signupUrl: SIGNUP,
    keyless: "no",
    capabilities: ["search"],
    monthlyFree: 0,
    quota: { period: "month", unit: "requests", estimated: true, costs: { search: 1 } },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes: "Web Search $1/1k（AA fast 82）；注册送 $5（约 5,000 次）；$20/月 Search Plan 不限量。",
    defaultEnabled: false,
  },
  search,
  checkKeyBalance,
};
