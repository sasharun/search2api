import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, RemoteQuota, SearchInput, SearchOutcome } from "../types.js";
import { bearer, optionalCap as cap, HttpError, httpJson, NeedsKeyError, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";

const SIGNUP = "https://app.tavily.com";
const DEFAULT_BASE = "https://api.tavily.com";

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

function extractDepth(ctx: EngineContext): "advanced" | "basic" {
  return ctx.extra?.extractDepth?.trim().toLowerCase() === "basic" ? "basic" : "advanced";
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  const hasKeys = resolveActiveEntries("tavily", ctx).length > 0;

  const j = await runWithKeyEntries(
    "tavily",
    ctx,
    { retryStatuses: [401, 402, 403, 429, 432, 433], allowKeylessFallback: !hasKeys },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/search`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "X-Client-Name": "search2api",
            ...(slot.key ? bearer(slot.key) : { "X-Tavily-Access-Mode": "keyless" }),
          },
          body: JSON.stringify({
            query: input.query,
            start_date: input.startDate,
            end_date: input.endDate,
            max_results: cap(input.numResults),
            ...(slot.key ? { include_answer: true } : { chunks_per_source: 3 }),
            search_depth: "basic",
          }),
        },
        { signal: ctx.signal, timeoutMs: 15_000, proxyUrl: slot.proxyUrl },
      ),
  );
  const items = (Array.isArray(j?.results) ? j.results : []).map((r: any) => ({
    title: r?.title || r?.url || "(无标题)",
    url: String(r?.url ?? ""),
    snippet: typeof r?.content === "string" ? r.content.slice(0, 500) : undefined,
    published: typeof r?.published_date === "string" ? r.published_date : undefined,
  }));
  return { items, answer: typeof j?.answer === "string" && j.answer ? j.answer : undefined };
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  if (!resolveActiveEntries("tavily", ctx).length) throw new NeedsKeyError("tavily", SIGNUP);
  const depth = extractDepth(ctx);

  const j = await runWithKeyEntries(
    "tavily",
    ctx,
    { retryStatuses: [401, 402, 403, 429, 432, 433] },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/extract`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearer(slot.key) },
          body: JSON.stringify({ urls: [input.url], format: "markdown", extract_depth: depth }),
        },
        { signal: ctx.signal, timeoutMs: 25_000, proxyUrl: slot.proxyUrl },
      ),
  );
  const content = j?.results?.[0]?.raw_content || j?.results?.[0]?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new TargetFetchError("tavily: 未提取到正文内容");
  }
  return content;
}

function pickNumber(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  const base = baseUrl(entry.baseUrl || ctx.extra?.baseUrl);
  const proxyUrl = entry.proxyUrl || ctx.extra?.proxyUrl;

  // Custom Tavily proxy pools (e.g. tavilyproxymanager at tavily.gavinapp.cloud):
  // /usage only proxies one underlying upstream key; /api/stats returns the real pool total.
  if (base !== DEFAULT_BASE) {
    try {
      const stats = await httpJson<any>(
        `${base}/api/stats`,
        { headers: bearer(entry.key) },
        { signal: ctx.signal, timeoutMs: 8_000, proxyUrl },
      );
      const limit = pickNumber(stats?.total_quota);
      const used = pickNumber(stats?.total_used);
      const remaining = pickNumber(stats?.total_remaining) ?? (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);
      const active = pickNumber(stats?.active_key_count);
      const totalKeys = pickNumber(stats?.key_count);
      if (remaining !== undefined && limit !== undefined) {
        const poolNote = active !== undefined && totalKeys !== undefined ? ` (${active}/${totalKeys} 池Key)` : " (池汇总)";
        return {
          used,
          limit,
          remaining,
          unit: "credits",
          label: `剩 ${remaining.toLocaleString()} / ${limit.toLocaleString()} credits${poolNote}`,
          checkedAt,
          ok: remaining > 0,
          ...(remaining <= 0 ? { error: "池余额为 0" } : {}),
        };
      }
    } catch {
      /* fall through to /usage if this custom endpoint does not expose /api/stats */
    }
  }

  try {
    const j = await httpJson<any>(
      `${base}/usage`,
      { headers: bearer(entry.key) },
      { signal: ctx.signal, timeoutMs: 8_000, proxyUrl },
    );
    const ku = Array.isArray(j?.key_usage) ? j.key_usage[0] : j?.key_usage;
    const used = pickNumber(j?.key?.usage, ku?.usage, j?.account?.plan_usage, j?.usage);
    const limit = pickNumber(j?.key?.limit, ku?.limit, j?.account?.plan_limit, j?.limit);
    const remaining = used !== undefined && limit !== undefined ? Math.max(0, limit - used) : undefined;
    if (remaining !== undefined && limit !== undefined) {
      return {
        used,
        limit,
        remaining,
        unit: "credits",
        label: `剩 ${remaining.toLocaleString()} / ${limit.toLocaleString()} credits`,
        checkedAt,
        ok: remaining > 0,
      };
    }
    return { unit: "status", label: base !== DEFAULT_BASE ? "自定义池 · 已连通" : "有效", checkedAt, ok: true };
  } catch (err) {
    if (base !== DEFAULT_BASE && err instanceof HttpError && (err.status === 404 || err.status === 405)) {
      return { unit: "status", label: "自定义池 (无 /usage)", checkedAt, ok: true };
    }
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `查询失败 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

async function remoteQuota(ctx: EngineContext): Promise<RemoteQuota> {
  const entries = resolveActiveEntries("tavily", ctx);
  if (!entries.length) throw new NeedsKeyError("tavily", SIGNUP);
  const first = entries[0];
  const b = await checkKeyBalance(first, ctx);
  if (!b.ok && b.error) throw new Error(b.error);
  return { used: b.used, limit: b.limit, remaining: b.remaining };
}

export const TAVILY: EngineAdapter = {
  meta: {
    id: "tavily",
    label: "Tavily",
    homepage: "https://www.tavily.com",
    signupUrl: SIGNUP,
    keyless: "ip",
    keylessCapabilities: ["search"],
    capabilities: ["search", "fetch"],
    monthlyFree: 1000,
    quota: { period: "month", unit: "credits", limit: 1000, estimated: true, costs: { search: 1, fetch: 0.4 } },
    quotaEndpoint: true,
    extraFields: [
      { key: "extractDepth", label: "Extract 深度 (advanced 或 basic，默认 advanced)" },
      { key: "proxyUrl", label: "默认出口代理 (可选)" },
    ],
    notes: "支持官方 Key 查实时额度 (/usage)，也支持在单把 Key 的高级项填自定义地址（如 https://tavily.gavinapp.cloud）。",
    defaultEnabled: true,
  },
  supportsSearchTime: () => true,
  search,
  fetchUrl,
  remoteQuota,
  checkKeyBalance,
};
