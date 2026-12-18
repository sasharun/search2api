import type { EngineAdapter, EngineContext, KeyBalance, KeyEntry, MapsInput, MapsOutcome, MapsPlace, SearchInput, SearchOutcome, SerpInput, SerpOrganicItem, SerpOutcome } from "../types.js";
import { mapsQuery, normalizeSearloPlace } from "./searlo.js";
import { cap, collectPaginatedSerp, HttpError, httpJson, NeedsKeyError, resolveActiveEntries, runWithKeyEntries } from "./base.js";

const SIGNUP = "https://serper.dev/api-key";
const DEFAULT_BASE = "https://google.serper.dev";

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

async function fetchSerperPage(input: SerpInput, page: number, ctx: EngineContext): Promise<SerpOutcome> {
  const data = await runWithKeyEntries(
    "serper",
    ctx,
    { retryStatuses: [400, 401, 402, 403, 429] },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/search`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "X-API-KEY": slot.key! },
          body: JSON.stringify({
            q: input.query,
            gl: input.gl || "us",
            hl: input.hl || "en",
            num: 10,
            ...(page > 1 ? { page } : {}),
            // Serper takes tbs and city-level location natively (Serper-compatible input passes through).
            ...(input.tbs ? { tbs: input.tbs } : {}),
            ...(input.location ? { location: input.location } : {}),
          }),
        },
        { signal: ctx.signal, timeoutMs: 15_000, proxyUrl: slot.proxyUrl },
      ),
  );

  const rawOrganic = Array.isArray(data?.organic) ? data.organic : [];
  const organic: SerpOrganicItem[] = rawOrganic
    .filter((r: any) => r && typeof r.link === "string" && r.link.trim())
    .map((r: any, idx: number) => ({
      position: typeof r.position === "number" ? r.position : idx + 1,
      title: String(r.title || r.link),
      url: String(r.link).trim(),
      snippet: typeof r.snippet === "string" ? r.snippet.trim() : undefined,
      date: typeof r.date === "string" ? r.date : undefined,
    }));

  const rawTotal = data?.searchInformation?.totalResults;
  const parsedTotal = rawTotal == null ? null : Number(rawTotal);
  return {
    organic,
    totalResults: parsedTotal !== null && Number.isFinite(parsedTotal) ? parsedTotal : null,
  };
}

async function querySerper(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  if (!resolveActiveEntries("serper", ctx).length) throw new NeedsKeyError("serper", SIGNUP);
  const num = cap(input.num, 10, 100);
  const startPage = typeof input.page === "number" && Number.isFinite(input.page) && input.page >= 1 ? Math.round(input.page) : 1;
  return collectPaginatedSerp(num, startPage, (p) => fetchSerperPage(input, p, ctx), { perPage: 10, maxHardPages: 12 });
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  const res = await querySerper({ query: input.query, num: cap(input.numResults, 10, 20) }, ctx);
  if (!res.organic.length) throw new Error("serper: 未返回搜索结果");
  return {
    items: res.organic.map((r) => ({
      title: r.title,
      url: r.url,
      snippet: r.snippet,
      published: r.date,
    })),
  };
}

/** Google Maps via POST /maps (3 credits per call, ~20 places per page). */
async function maps(input: MapsInput, ctx: EngineContext): Promise<MapsOutcome> {
  if (!resolveActiveEntries("serper", ctx).length) throw new NeedsKeyError("serper", SIGNUP);
  const data = await runWithKeyEntries(
    "serper",
    ctx,
    { retryStatuses: [400, 401, 402, 403, 429] },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/maps`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "X-API-KEY": slot.key! },
          body: JSON.stringify({
            q: mapsQuery(input),
            ...(input.ll ? { ll: input.ll } : {}),
            gl: input.gl || "us",
            hl: input.hl || "en",
            ...(input.page && input.page > 1 ? { page: Math.round(input.page) } : {}),
          }),
        },
        { signal: ctx.signal, timeoutMs: 25_000, proxyUrl: slot.proxyUrl },
      ),
  );
  const raw = Array.isArray(data?.places) ? data.places : [];
  let places = raw.map(normalizeSearloPlace).filter((p: MapsPlace | null): p is MapsPlace => p !== null);
  if (input.num !== undefined) places = places.slice(0, cap(input.num, 20, 20));
  const ll = typeof data?.ll === "string" ? data.ll : undefined;
  return { places, ...(ll ? { ll } : {}) };
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    const data = await httpJson<any>(
      `${baseUrl(entry.baseUrl || ctx.extra?.baseUrl)}/account`,
      { headers: { "X-API-KEY": entry.key } },
      { signal: ctx.signal, timeoutMs: 8_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl },
    );
    const bal = typeof data?.balance === "number" ? data.balance : undefined;
    const rate = typeof data?.rateLimit === "number" ? data.rateLimit : undefined;
    if (bal !== undefined) {
      return {
        remaining: bal,
        unit: "credits",
        label: `剩 ${bal.toLocaleString()} credits${rate ? ` (${rate} QPS)` : ""}`,
        checkedAt,
        ok: bal > 0,
        ...(bal <= 0 ? { error: "余额为 0" } : {}),
      };
    }
    return { unit: "status", label: "有效", checkedAt, ok: true };
  } catch (err) {
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `查询失败 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

export const SERPER: EngineAdapter = {
  meta: {
    id: "serper",
    label: "Serper",
    homepage: "https://serper.dev",
    signupUrl: SIGNUP,
    keyless: "no",
    capabilities: ["serp", "search", "maps"],
    monthlyFree: 2500,
    quota: { period: "month", unit: "credits", limit: 2500, estimated: true, costs: { serp: 1, search: 1, maps: 3 } },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes: "Google SERP 主力（单页 10 条 / 1 credit，指定 num>10 自动翻页拼接至最多 100 条），Maps 本地商家（/maps，3 credits），支持免费查实时余额。",
    defaultEnabled: true,
  },
  serp: querySerper,
  search,
  maps,
  checkKeyBalance,
};
