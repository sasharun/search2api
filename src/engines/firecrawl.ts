import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, RemoteQuota, SearchInput, SearchOutcome } from "../types.js";
import { bearer, optionalCap as cap, HttpError, httpJson, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";

const DEFAULT_BASE = "https://api.firecrawl.dev/v2";

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  const usDate = (date: string) => `${date.slice(5, 7)}/${date.slice(8, 10)}/${date.slice(0, 4)}`;
  const tbs =
    input.startDate && input.endDate
      ? `cdr:1,cd_min:${usDate(input.startDate)},cd_max:${usDate(input.endDate)}`
      : undefined;
  const hasKeys = resolveActiveEntries("firecrawl", ctx).length > 0;
  const j = await runWithKeyEntries(
    "firecrawl",
    ctx,
    { retryStatuses: [401, 402, 403, 429], allowKeylessFallback: !hasKeys },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/search`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearer(slot.key) },
          body: JSON.stringify({ query: input.query, limit: cap(input.numResults), tbs }),
        },
        { signal: ctx.signal, timeoutMs: 35_000, proxyUrl: slot.proxyUrl },
      ),
  );
  if (j && j.success === false) throw new Error(`firecrawl: ${j.error ?? "未知错误"}`);
  const arr = j?.data?.web ?? (Array.isArray(j?.data) ? j.data : []);
  const items = arr.map((d: any) => ({
    title: d?.title || d?.url || "(无标题)",
    url: String(d?.url ?? ""),
    snippet:
      typeof d?.description === "string"
        ? d.description.slice(0, 500)
        : typeof d?.markdown === "string"
          ? d.markdown.slice(0, 300)
          : undefined,
  }));
  return { items };
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  const hasKeys = resolveActiveEntries("firecrawl", ctx).length > 0;
  const j = await runWithKeyEntries(
    "firecrawl",
    ctx,
    { retryStatuses: [401, 402, 403, 429], allowKeylessFallback: !hasKeys },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/scrape`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearer(slot.key) },
          body: JSON.stringify({ url: input.url, formats: ["markdown"], onlyMainContent: true }),
        },
        { signal: ctx.signal, timeoutMs: 35_000, proxyUrl: slot.proxyUrl },
      ),
  );
  if (j && j.success === false) throw new TargetFetchError(`firecrawl: ${j.error ?? "抓取失败"}`);
  const md = j?.data?.markdown;
  if (typeof md !== "string" || !md.trim()) throw new TargetFetchError("firecrawl: 未提取到正文");
  return md;
}

function pickNum(...vals: unknown[]): number | undefined {
  for (const v of vals) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    const j = await httpJson<any>(
      `${baseUrl(entry.baseUrl || ctx.extra?.baseUrl)}/team/credit-usage`,
      { headers: bearer(entry.key) },
      { signal: ctx.signal, timeoutMs: 10_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl },
    );
    const d = j?.data ?? {};
    const limit = pickNum(d.planCredits);
    const remaining = pickNum(d.remainingCredits);
    if (remaining !== undefined) {
      return {
        remaining,
        limit,
        used: limit !== undefined ? Math.max(0, limit - remaining) : undefined,
        unit: "credits",
        label: limit !== undefined ? `剩 ${remaining.toLocaleString()} / ${limit.toLocaleString()} credits` : `剩 ${remaining.toLocaleString()} credits`,
        checkedAt,
        ok: remaining > 0,
        ...(remaining <= 0 ? { error: "额度为 0" } : {}),
      };
    }
    return { unit: "status", label: "有效", checkedAt, ok: true };
  } catch (err) {
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `查询失败 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

async function remoteQuota(ctx: EngineContext): Promise<RemoteQuota> {
  const entries = resolveActiveEntries("firecrawl", ctx);
  if (!entries.length) return {};
  const b = await checkKeyBalance(entries[0], ctx);
  if (!b.ok && b.error) throw new Error(b.error);
  return { limit: b.limit, remaining: b.remaining, used: b.used };
}

export const FIRECRAWL: EngineAdapter = {
  meta: {
    id: "firecrawl",
    label: "Firecrawl",
    homepage: "https://www.firecrawl.dev",
    signupUrl: "https://www.firecrawl.dev/signin",
    keyless: "ip",
    capabilities: ["search", "fetch"],
    monthlyFree: 500,
    quota: { period: "month", unit: "credits", limit: 500, estimated: true, costs: { search: 2, fetch: 1 } },
    quotaEndpoint: true,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes: "支持 Search 与 Scrape Markdown，支持免费查询实时剩余 credits (/v2/team/credit-usage)。",
    defaultEnabled: false,
  },
  estimateCost: (kind, input) => (kind === "search" ? 2 * Math.ceil((cap((input as SearchInput).numResults) ?? 10) / 10) : 1),
  supportsSearchTime: (input) => Boolean(input.startDate && input.endDate),
  search,
  fetchUrl,
  remoteQuota,
  checkKeyBalance,
};
