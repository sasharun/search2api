import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, SearchInput, SearchOutcome, SerpInput, SerpOrganicItem, SerpOutcome } from "../types.js";
import { bearer, cap, HttpError, httpJson, NeedsKeyError, normalizeUrlKey, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";

const SIGNUP = "https://console.apify.com/settings/integrations";
const DEFAULT_BASE = "https://api.apify.com/v2";
const STANDBY_RAG_URL = "https://rag-web-browser.apify.actor/search";

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

async function callStandbyRag(
  query: string,
  maxResults: number,
  key: string,
  signal?: AbortSignal,
  proxyUrl?: string,
): Promise<any[]> {
  const u = new URL(STANDBY_RAG_URL);
  u.searchParams.set("query", query);
  u.searchParams.set("maxResults", String(maxResults));
  u.searchParams.set("outputFormats", "markdown");
  const rows = await httpJson<any[]>(
    u.toString(),
    { headers: bearer(key) },
    { signal, timeoutMs: 35_000, proxyUrl },
  );
  return Array.isArray(rows) ? rows : [];
}

const SL_LIMITS = [10, 20, 30, 40, 50, 100];

// Apify Free plan allows 5 concurrent Actor runs per account (users/me/limits:
// maxConcurrentActorJobs); a 6th run-sync call fails with HTTP 402, which would put the key
// in cooldown. Queue SERP runs per key instead (extra.maxConcurrentRuns, default 5).
const runGates = new Map<string, { active: number; queue: (() => void)[] }>();
export async function withRunSlot<T>(key: string, limit: number, fn: () => Promise<T>): Promise<T> {
  let g = runGates.get(key);
  if (!g) runGates.set(key, (g = { active: 0, queue: [] }));
  const gate = g;
  if (gate.active >= limit) await new Promise<void>((resolve) => gate.queue.push(resolve));
  gate.active += 1;
  try {
    return await fn();
  } finally {
    gate.active -= 1;
    gate.queue.shift()?.();
  }
}

/** Parse scraperlink/google-search-results-serp-scraper dataset rows into ranked organic items. */
export function parseScraperlinkRows(rows: any[], num: number): SerpOrganicItem[] {
  const pages = (Array.isArray(rows) ? rows : [])
    .filter((p) => p && Array.isArray(p.results) && p.page_number !== "all")
    .sort((a, b) => Number(a.page_number) - Number(b.page_number));
  const seen = new Set<string>();
  const organic: SerpOrganicItem[] = [];
  for (const pageObj of pages) {
    for (const r of pageObj.results) {
      if (!r || typeof r.url !== "string" || !r.url.trim()) continue;
      const url = r.url.trim();
      const key = normalizeUrlKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      organic.push({
        position: organic.length + 1,
        title: String(r.title || url),
        url,
        snippet: typeof r.description === "string" ? r.description.trim() : undefined,
        date: typeof r.date === "string" ? r.date : undefined,
      });
      if (organic.length >= num) return organic;
    }
  }
  return organic;
}

/** Parse apify/google-search-scraper dataset rows (one row per SERP page). */
export function parseOfficialRows(rows: any[], num: number): SerpOrganicItem[] {
  const seen = new Set<string>();
  const organic: SerpOrganicItem[] = [];
  for (const pageObj of Array.isArray(rows) ? rows : []) {
    const rawOrganic = Array.isArray(pageObj?.organicResults) ? pageObj.organicResults : [];
    for (const r of rawOrganic) {
      if (!r || typeof r.url !== "string" || !r.url.trim()) continue;
      const url = r.url.trim();
      const key = normalizeUrlKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      organic.push({
        position: organic.length + 1,
        title: String(r.title || url),
        url,
        snippet: typeof r.description === "string" ? r.description.trim() : undefined,
        displayedUrl: typeof r.displayedUrl === "string" ? r.displayedUrl : undefined,
        date: typeof r.date === "string" ? r.date : undefined,
      });
      if (organic.length >= num) return organic;
    }
  }
  return organic;
}

async function serp(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  if (!resolveActiveEntries("apify", ctx).length) throw new NeedsKeyError("apify", SIGNUP);
  const num = cap(input.num, 10, 100);
  const gl = (input.gl || "us").toLowerCase();
  const hl = (input.hl || "en").toLowerCase();
  const page = Math.max(1, Math.round(Number(input.page) || 1));
  // extra.serpActor: "scraperlink" (default) | "official".
  // Measured 2026-12-15 on a Free-plan account: apify/google-search-scraper spends 47-72 s
  // waiting on a single Google page (CPU ~3%, independent of input; 4/5 runs timed out at 5
  // concurrent), $0.0045/page, 8-9 organic per page. scraperlink/google-search-results-serp-scraper
  // returned 2 pages in 8-11 s, 5/5 ok at 5 concurrent, 10 per page, $0.0005/page.
  const actor = String(ctx.extra?.serpActor || "scraperlink").toLowerCase() === "official" ? "official" : "scraperlink";

  return runWithKeyEntries(
    "apify",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    async (slot) => {
      if (actor === "scraperlink") {
        const limit = SL_LIMITS.find((n) => n >= num) ?? 100;
        const body: Record<string, unknown> = {
          keyword: input.query,
          limit: String(limit),
          gl: gl.toUpperCase(),
          country: gl.toUpperCase(),
          hl,
          include_merged: false,
        };
        // Verified 2026-12-15: `page` selects the SERP page (`start` is ignored).
        if (page > 1) body.page = (page - 1) * Math.ceil(limit / 10) + 1;
        const maxRuns = Math.max(1, Number(ctx.extra?.maxConcurrentRuns) || 5);
        const items = await withRunSlot(slot.key || "", maxRuns, () => httpJson<any[]>(
          `${baseUrl(slot.baseUrl)}/acts/scraperlink~google-search-results-serp-scraper/run-sync-get-dataset-items?timeout=60`,
          { method: "POST", headers: { "content-type": "application/json", ...bearer(slot.key) }, body: JSON.stringify(body) },
          { signal: ctx.signal, timeoutMs: 70_000, proxyUrl: slot.proxyUrl },
        ));
        const organic = parseScraperlinkRows(items, num);
        if (!organic.length) throw new Error("apify: scraperlink SERP 未返回排名结果");
        const pagesFetched = (Array.isArray(items) ? items : []).filter((p) => p?.page_number !== "all").length;
        return { organic, totalResults: null, pagesFetched: pagesFetched || Math.ceil(limit / 10) };
      }

      const maxPagesPerQuery = Math.min(10, Math.max(1, Math.ceil(num / 10)));
      const actorTimeout = Math.min(180, 75 + maxPagesPerQuery * 10);
      const maxRunsOfficial = Math.max(1, Number(ctx.extra?.maxConcurrentRuns) || 5);
      const items = await withRunSlot(slot.key || "", maxRunsOfficial, () => httpJson<any[]>(
        `${baseUrl(slot.baseUrl)}/acts/apify~google-search-scraper/run-sync-get-dataset-items?timeout=${actorTimeout}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearer(slot.key) },
          body: JSON.stringify({
            queries: input.query,
            maxPagesPerQuery,
            countryCode: gl,
            languageCode: hl,
            mobileResults: false,
            saveHtml: false,
            saveHtmlToKeyValueStore: false,
          }),
        },
        { signal: ctx.signal, timeoutMs: (actorTimeout + 10) * 1000, proxyUrl: slot.proxyUrl },
      ));
      const organic = parseOfficialRows(items, num);
      if (!organic.length) throw new Error("apify: Google Search Scraper 未返回排名结果");
      return { organic, totalResults: null, pagesFetched: (Array.isArray(items) && items.length) || maxPagesPerQuery };
    },
  );
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  if (!resolveActiveEntries("apify", ctx).length) throw new NeedsKeyError("apify", SIGNUP);
  const limit = cap(input.numResults, 5, 10);

  const rows = await runWithKeyEntries(
    "apify",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    (slot) => callStandbyRag(input.query, limit, slot.key!, ctx.signal, slot.proxyUrl),
  );

  const items = rows
    .filter((r: any) => r && typeof (r.searchResult?.url || r.metadata?.url || r.crawl?.loadedUrl || r.url) === "string")
    .slice(0, limit)
    .map((r: any) => {
      const url = String(r.searchResult?.url || r.metadata?.url || r.crawl?.loadedUrl || r.url).trim();
      const title = String(r.searchResult?.title || r.metadata?.title || r.title || url);
      const rawSnippet = r.searchResult?.description || r.metadata?.description || r.markdown || r.text || "";
      const snippet = typeof rawSnippet === "string" ? rawSnippet.replace(/\s+/g, " ").trim().slice(0, 500) : undefined;
      return { title, url, snippet: snippet || undefined };
    });

  if (!items.length) throw new Error("apify: RAG Web Browser 未返回结果");
  return { items };
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  if (!resolveActiveEntries("apify", ctx).length) throw new NeedsKeyError("apify", SIGNUP);

  const rows = await runWithKeyEntries(
    "apify",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    (slot) => callStandbyRag(input.url, 1, slot.key!, ctx.signal, slot.proxyUrl),
  );

  const first = Array.isArray(rows) ? rows[0] : null;
  const md = typeof first?.markdown === "string" ? first.markdown.trim() : typeof first?.text === "string" ? first.text.trim() : "";
  if (!md) throw new TargetFetchError("apify: 未提取到网页正文");
  const title = typeof first?.metadata?.title === "string" ? first.metadata.title.trim() : "";
  if (title && !md.startsWith("#")) return `# ${title}\n\n${md}`;
  return md;
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    const data = await httpJson<any>(
      `${baseUrl(entry.baseUrl || ctx.extra?.baseUrl)}/users/me/limits`,
      { headers: bearer(entry.key) },
      { signal: ctx.signal, timeoutMs: 10_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl },
    );
    const d = data?.data ?? data;
    const used = typeof d?.current?.monthlyUsageUsd === "number" ? d.current.monthlyUsageUsd : undefined;
    const limit = typeof d?.limits?.maxMonthlyUsageUsd === "number" ? d.limits.maxMonthlyUsageUsd : undefined;
    if (used !== undefined && limit !== undefined) {
      const remaining = Math.max(0, limit - used);
      return {
        used,
        limit,
        remaining,
        unit: "USD",
        label: `剩 $${remaining.toFixed(2)} / $${limit.toFixed(2)}`,
        checkedAt,
        ok: remaining > 0,
        ...(remaining <= 0 ? { error: "本月额度已用尽" } : {}),
      };
    }
    return { unit: "status", label: "有效", checkedAt, ok: true };
  } catch (err) {
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `查询失败 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

export const APIFY: EngineAdapter = {
  meta: {
    id: "apify",
    label: "Apify",
    homepage: "https://apify.com",
    signupUrl: SIGNUP,
    keyless: "no",
    capabilities: ["serp", "search", "fetch"],
    monthlyFree: 0,
    quota: { period: "month", unit: "credits", estimated: true, costs: { serp: 1, search: 1, fetch: 1 } },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }, { key: "serpActor", label: "SERP Actor: scraperlink(默认) / official" }],
    notes: "SERP 默认走 scraperlink Google SERP Actor（每页 10 条约 $0.0005，实测 8–11 秒）；extra.serpActor=official 可切回官方 Google Search Scraper（约 $0.0045/页，免费账户实测单页 47–72 秒）；search/fetch 走 RAG Web Browser（会抓整页，较贵）。支持实时查美元余额。",
    defaultEnabled: false,
  },
  serp,
  search,
  fetchUrl,
  checkKeyBalance,
};
