import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, SearchInput, SearchItem, SearchOutcome, SerpInput, SerpOutcome } from "../types.js";
import { bearer, cap, collectPaginatedSerp, HttpError, httpJson, httpText, NeedsKeyError, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";

const SIGNUP = "https://jina.ai/reader";

async function fetchJinaSearchPage(
  query: string,
  page: number,
  gl: string | undefined,
  hl: string | undefined,
  ctx: EngineContext,
  opts: { num?: number; provider?: "google" | "bing"; noCache?: boolean } = {},
): Promise<{ title: string; url: string; snippet?: string }[]> {
  if (!resolveActiveEntries("jina", ctx).length) throw new NeedsKeyError("jina", SIGNUP);
  const u = new URL("https://s.jina.ai/");
  u.searchParams.set("q", query);
  if (page > 1) u.searchParams.set("page", String(page));
  if (gl) u.searchParams.set("gl", gl);
  if (hl) u.searchParams.set("hl", hl);
  // s.jina.ai accepts num 0..20 (openapi.json); without it Jina returns its own default count.
  if (opts.num) u.searchParams.set("num", String(Math.min(Math.max(Math.round(opts.num), 1), 20)));
  if (opts.provider) u.searchParams.set("provider", opts.provider);

  const data = await runWithKeyEntries(
    "jina",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    (slot) =>
      httpJson<any>(
        u.toString(),
        {
          headers: {
            ...bearer(slot.key),
            accept: "application/json",
            "x-respond-with": "no-content",
            // Jina caches search results (~1 h) unless told not to; SERP needs live rankings.
            ...(opts.noCache ? { "x-no-cache": "true" } : {}),
          },
        },
        { signal: ctx.signal, timeoutMs: 12_000, proxyUrl: slot.proxyUrl },
      ),
  );

  const rawItems = Array.isArray(data?.data) ? data.data : [];
  const items: SearchItem[] = [];
  for (const r of rawItems) {
    const url = typeof r?.url === "string" ? r.url.trim() : "";
    if (!url) continue;
    const title = typeof r?.title === "string" ? r.title.trim() : "";
    const snippet =
      typeof r?.description === "string"
        ? r.description.trim()
        : typeof r?.content === "string"
          ? r.content.trim().slice(0, 500)
          : undefined;
    items.push({ title: title || url, url, snippet: snippet || undefined });
  }
  return items;
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  const limit = cap(input.numResults, 8, 20);
  const items = (await fetchJinaSearchPage(input.query, 1, undefined, undefined, ctx, { num: limit })).slice(0, limit);
  if (!items.length) throw new Error("jina: 未返回搜索结果");
  return { items };
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  const text = await runWithKeyEntries(
    "jina",
    ctx,
    { retryStatuses: [401, 402, 403, 429], allowKeylessFallback: true },
    (slot) => {
      const headers: Record<string, string> = { accept: "text/plain" };
      if (slot.key) headers.authorization = `Bearer ${slot.key}`;
      return httpText(`https://r.jina.ai/${input.url}`, { headers }, {
        signal: ctx.signal,
        timeoutMs: 25_000,
        proxyUrl: slot.proxyUrl,
      });
    },
  );
  if (!text.trim()) throw new TargetFetchError("jina: 返回空内容");
  if (text.slice(0, 600).includes("Warning: Target URL returned error")) {
    const line = text.slice(0, 600).split("Warning: ")[1]?.split("\n")[0] ?? "Target URL returned error";
    throw new TargetFetchError(`jina: ${line}`);
  }
  return text;
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    await httpText(
      "https://r.jina.ai/https://example.com",
      { headers: { accept: "text/plain", ...bearer(entry.key) } },
      { signal: ctx.signal, timeoutMs: 12_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl },
    );
    return { unit: "status", label: "可用 (500 RPM)", checkedAt, ok: true };
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status === 402) return { remaining: 0, unit: "tokens", label: "额度耗尽 (402)", checkedAt, ok: false, error: "HTTP 402" };
      if (err.status === 401 || err.status === 403) return { unit: "status", label: `Key 无效 (${err.status})`, checkedAt, ok: false, error: `HTTP ${err.status}` };
      return { unit: "status", label: `异常 (HTTP ${err.status})`, checkedAt, ok: false, error: `HTTP ${err.status}` };
    }
    const msg = (err as Error).message;
    return { unit: "status", label: `探测失败 (${msg.slice(0, 40)})`, checkedAt, ok: false, error: msg };
  }
}

async function serp(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  const num = cap(input.num, 10, 100);
  const startPage = typeof input.page === "number" && Number.isFinite(input.page) && input.page >= 1 ? Math.round(input.page) : 1;
  const res = await collectPaginatedSerp(
    num,
    startPage,
    async (page) => {
      const items = await fetchJinaSearchPage(input.query, page, input.gl, input.hl, ctx, { num: 10, provider: "google", noCache: true });
      return {
        organic: items.map((it, idx) => ({ position: idx + 1, title: it.title, url: it.url, snippet: it.snippet })),
        totalResults: null,
      };
    },
    { perPage: 10, maxHardPages: 12 },
  );
  if (!res.organic.length) throw new Error("jina: 未返回 SERP 结果");
  return res;
}

export const JINA: EngineAdapter = {
  meta: {
    id: "jina",
    label: "Jina",
    homepage: "https://jina.ai/reader",
    signupUrl: SIGNUP,
    keyless: "ip",
    keylessCapabilities: ["fetch"],
    capabilities: ["search", "fetch", "serp"],
    monthlyFree: 0,
    quota: { period: "ip", unit: "requests", estimated: true },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes: "支持 Search/SERP (s.jina.ai) 与 Fetch (r.jina.ai，多 Key 500 RPM 轮换 + 免 Key 20 RPM 兜底)。",
    defaultEnabled: true,
  },
  search,
  fetchUrl,
  serp,
  checkKeyBalance,
};
