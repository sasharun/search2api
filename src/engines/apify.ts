import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, SearchInput, SearchOutcome, SerpInput, SerpOrganicItem, SerpOutcome } from "../types.js";
import { bearer, cap, HttpError, httpJson, NeedsKeyError, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";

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

async function serp(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  if (!resolveActiveEntries("apify", ctx).length) throw new NeedsKeyError("apify", SIGNUP);
  const num = cap(input.num, 10, 100);
  const gl = (input.gl || "us").toLowerCase();
  const hl = (input.hl || "en").toLowerCase();
  const useDefaultLocale = gl === "us" && hl === "en";

  return runWithKeyEntries(
    "apify",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    async (slot) => {
      // Fast path (~10-20s): Apify Standby RAG Web Browser when num <= 10 and default us/en locale.
      if (useDefaultLocale && num <= 10) {
        try {
          const rows = await callStandbyRag(input.query, Math.min(num, 8), slot.key!, ctx.signal, slot.proxyUrl);
          const organic: SerpOrganicItem[] = [];
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            const sr = r?.searchResult ?? {};
            const meta = r?.metadata ?? {};
            const url = String(sr.url || meta.url || r?.crawl?.loadedUrl || "").trim();
            if (!url) continue;
            organic.push({
              position: typeof sr.rank === "number" ? sr.rank : organic.length + 1,
              title: String(sr.title || meta.title || url),
              url,
              snippet: typeof sr.description === "string" && sr.description.trim()
                ? sr.description.trim()
                : typeof meta.description === "string" && meta.description.trim()
                  ? meta.description.trim()
                  : undefined,
            });
          }
          if (organic.length > 0) {
            return { organic: organic.slice(0, num), totalResults: null, pagesFetched: 1 };
          }
        } catch (err) {
          if (err instanceof HttpError && [401, 402, 403, 429].includes(err.status)) throw err;
        }
      }

      // Full Google Search Scraper actor: natively paginates up to 10 pages (~100 results) in one run.
      const maxPagesPerQuery = Math.min(10, Math.max(1, Math.ceil(num / 9)));
      const actorTimeout = Math.min(180, 75 + maxPagesPerQuery * 10);
      const items = await httpJson<any[]>(
        `${baseUrl(slot.baseUrl)}/acts/apify~google-search-scraper/run-sync-get-dataset-items?timeout=${actorTimeout}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearer(slot.key) },
          body: JSON.stringify({
            queries: input.query,
            maxPagesPerQuery,
            resultsPerPage: 10,
            countryCode: gl,
            languageCode: hl,
            mobileResults: false,
            saveHtml: false,
            saveHtmlToKeyValueStore: false,
          }),
        },
        { signal: ctx.signal, timeoutMs: (actorTimeout + 10) * 1000, proxyUrl: slot.proxyUrl },
      );

      const seen = new Set<string>();
      const organic: SerpOrganicItem[] = [];
      let totalResults: number | null = null;
      const pages = Array.isArray(items) ? items : [];
      for (const pageObj of pages) {
        if (totalResults === null && typeof pageObj?.searchQuery?.resultsTotal === "number") {
          totalResults = pageObj.searchQuery.resultsTotal;
        }
        const rawOrganic = Array.isArray(pageObj?.organicResults) ? pageObj.organicResults : [];
        for (const r of rawOrganic) {
          if (!r || typeof r.url !== "string" || !r.url.trim()) continue;
          const url = r.url.trim();
          if (seen.has(url)) continue;
          seen.add(url);
          organic.push({
            position: organic.length + 1,
            title: String(r.title || url),
            url,
            snippet: typeof r.description === "string" ? r.description.trim() : undefined,
            displayedUrl: typeof r.displayedUrl === "string" ? r.displayedUrl : undefined,
            date: typeof r.date === "string" ? r.date : undefined,
          });
          if (organic.length >= num) break;
        }
        if (organic.length >= num) break;
      }

      if (!organic.length) throw new Error("apify: Google Search Scraper 未返回排名结果");
      return {
        organic,
        totalResults,
        pagesFetched: pages.length || maxPagesPerQuery,
      };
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
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes: "默认优先走 Apify 常驻 Standby 极速通道 (~10s)，指定非美区 gl/hl 时自动走 Google Search Scraper Actor，支持实时查美元余额。",
    defaultEnabled: false,
  },
  serp,
  search,
  fetchUrl,
  checkKeyBalance,
};
