import type { EngineAdapter, EngineContext, KeyBalance, KeyEntry, SearchInput, SearchOutcome, SerpInput, SerpOrganicItem, SerpOutcome } from "../types.js";
import { cap, collectPaginatedSerp, HttpError, httpJson, NeedsKeyError, resolveActiveEntries, runWithKeyEntries } from "./base.js";

const SIGNUP = "https://serpapi.com/manage-api-key";
const DEFAULT_BASE = "https://serpapi.com";

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

async function fetchSerpApiPage(input: SerpInput, page: number, ctx: EngineContext): Promise<SerpOutcome> {
  const data = await runWithKeyEntries(
    "serpapi",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    (slot) => {
      const u = new URL(`${baseUrl(slot.baseUrl)}/search.json`);
      u.searchParams.set("engine", "google");
      u.searchParams.set("q", input.query);
      u.searchParams.set("gl", input.gl || "us");
      u.searchParams.set("hl", input.hl || "en");
      u.searchParams.set("num", "10");
      if (page > 1) u.searchParams.set("start", String((page - 1) * 10));
      u.searchParams.set("api_key", slot.key!);
      return httpJson<any>(u.toString(), {}, { signal: ctx.signal, timeoutMs: 20_000, proxyUrl: slot.proxyUrl });
    },
  );

  if (data?.error) throw new Error(`serpapi: ${data.error}`);
  const rawOrganic = Array.isArray(data?.organic_results) ? data.organic_results : [];
  const organic: SerpOrganicItem[] = rawOrganic
    .filter((r: any) => r && typeof r.link === "string" && r.link.trim())
    .map((r: any, idx: number) => ({
      position: typeof r.position === "number" ? r.position : idx + 1,
      title: String(r.title || r.link),
      url: String(r.link).trim(),
      snippet: typeof r.snippet === "string" ? r.snippet.trim() : undefined,
      displayedUrl: typeof r.displayed_link === "string" ? r.displayed_link : undefined,
      date: typeof r.date === "string" ? r.date : undefined,
    }));

  const rawTotal = data?.search_information?.total_results;
  const total = typeof rawTotal === "number" ? rawTotal : rawTotal != null ? Number(rawTotal) : null;
  return {
    organic,
    totalResults: total !== null && Number.isFinite(total) ? total : null,
  };
}

async function querySerpApi(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  if (!resolveActiveEntries("serpapi", ctx).length) throw new NeedsKeyError("serpapi", SIGNUP);
  const num = cap(input.num, 10, 100);
  const startPage = typeof input.page === "number" && Number.isFinite(input.page) && input.page >= 1 ? Math.round(input.page) : 1;
  return collectPaginatedSerp(num, startPage, (p) => fetchSerpApiPage(input, p, ctx), { perPage: 10, maxHardPages: 12 });
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  const res = await querySerpApi({ query: input.query, num: cap(input.numResults, 8, 20) }, ctx);
  if (!res.organic.length) throw new Error("serpapi: 未返回搜索结果");
  return {
    items: res.organic.map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.snippet,
      published: r.date,
    })),
  };
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    const u = new URL(`${baseUrl(entry.baseUrl || ctx.extra?.baseUrl)}/account.json`);
    u.searchParams.set("api_key", entry.key);
    const data = await httpJson<any>(u.toString(), {}, { signal: ctx.signal, timeoutMs: 10_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl });
    const left = typeof data?.total_searches_left === "number" ? data.total_searches_left : undefined;
    const total = typeof data?.searches_per_month === "number" ? data.searches_per_month : undefined;
    if (left !== undefined) {
      return {
        remaining: left,
        limit: total,
        used: total !== undefined ? Math.max(0, total - left) : undefined,
        unit: "searches",
        label: total !== undefined ? `剩 ${left.toLocaleString()} / ${total.toLocaleString()} 次` : `剩 ${left.toLocaleString()} 次`,
        checkedAt,
        ok: left > 0,
        ...(left <= 0 ? { error: "额度已用尽" } : {}),
      };
    }
    return { unit: "status", label: "有效", checkedAt, ok: true };
  } catch (err) {
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `查询失败 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

export const SERPAPI: EngineAdapter = {
  meta: {
    id: "serpapi",
    label: "SerpApi",
    homepage: "https://serpapi.com",
    signupUrl: SIGNUP,
    keyless: "no",
    capabilities: ["serp", "search"],
    monthlyFree: 100,
    quota: { period: "month", unit: "requests", limit: 100, estimated: true, costs: { serp: 1, search: 1 } },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes: "经典 Google SERP 备用通道，支持免费查询剩余搜索次数 (/account.json)。",
    defaultEnabled: false,
  },
  serp: querySerpApi,
  search,
  checkKeyBalance,
};
