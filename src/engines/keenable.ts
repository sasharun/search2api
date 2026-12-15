import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, SearchInput, SearchItem, SearchOutcome } from "../types.js";
import { bearer, cap, HttpError, httpJson, NeedsKeyError, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";

const SIGNUP = "https://app.keenable.ai/console/api-keys";
const DEFAULT_BASE = "https://api.keenable.ai";
const SNIPPET_MAX = 650;
const TARGET_ERROR_CODES = new Set([
  "target_blocked",
  "private_url_not_allowed",
  "invalid_url",
  "no_content",
  "target_not_found",
  "target_timeout",
]);

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

function isTargetHttp403(err: unknown): boolean {
  if (!(err instanceof HttpError) || err.status !== 403) return false;
  const lower = err.body.toLowerCase();
  for (const code of TARGET_ERROR_CODES) {
    if (lower.includes(code)) return true;
  }
  return false;
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  if (!resolveActiveEntries("keenable", ctx).length) throw new NeedsKeyError("keenable", SIGNUP);
  const limit = cap(input.numResults, 5, 50);

  const data = await runWithKeyEntries(
    "keenable",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/v1/search`,
        {
          method: "POST",
          headers: { "content-type": "application/json", ...bearer(slot.key) },
          body: JSON.stringify({
            query: input.query,
            max_results: limit,
            snippet_max_length: SNIPPET_MAX,
          }),
        },
        { signal: ctx.signal, timeoutMs: 12_000, proxyUrl: slot.proxyUrl },
      ),
  );

  const rawItems = Array.isArray(data?.results) ? data.results : [];
  const items: SearchItem[] = [];
  const seen = new Set<string>();
  for (const r of rawItems) {
    if (!r || typeof r !== "object") continue;
    const url = typeof r.url === "string" ? r.url.trim() : "";
    if (!url || seen.has(url)) continue;
    const title = typeof r.title === "string" ? r.title.replace(/\s+/g, " ").trim() : "";
    const snippet =
      typeof r.snippet === "string"
        ? r.snippet.replace(/\s+/g, " ").trim().slice(0, SNIPPET_MAX)
        : undefined;
    if (!title && !snippet) continue;
    items.push({ title: title || url, url, snippet: snippet || undefined });
    seen.add(url);
    if (items.length >= limit) break;
  }
  if (!items.length) throw new Error("keenable: 未返回可用搜索结果");
  return { items };
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  if (!resolveActiveEntries("keenable", ctx).length) throw new NeedsKeyError("keenable", SIGNUP);

  const data = await runWithKeyEntries(
    "keenable",
    ctx,
    // Target-specific 403 is caught and converted to TargetFetchError first; non-target 403 rotates to next key.
    { retryStatuses: [401, 402, 403, 429] },
    async (slot) => {
      try {
        return await httpJson<any>(
          `${baseUrl(slot.baseUrl)}/v1/fetch`,
          {
            method: "POST",
            headers: { "content-type": "application/json", ...bearer(slot.key) },
            body: JSON.stringify({ urls: [input.url] }),
          },
          { signal: ctx.signal, timeoutMs: 18_000, proxyUrl: slot.proxyUrl },
        );
      } catch (err) {
        if (isTargetHttp403(err) || (err instanceof HttpError && err.status === 400)) {
          throw new TargetFetchError(`keenable 目标页受限: ${(err as Error).message}`);
        }
        throw err;
      }
    },
  );

  const item = Array.isArray(data?.results) ? data.results[0] : null;
  if (!item || typeof item !== "object") {
    throw new TargetFetchError("keenable: 返回空抓取结果");
  }
  if (item.error || (item.status && item.status !== "ok")) {
    const code = item.error?.code ?? item.status ?? "failed";
    const msg = item.error?.message ?? "";
    throw new TargetFetchError(`keenable 目标页错误 (${code}): ${msg}`.trim());
  }
  const content = typeof item.content === "string" ? item.content.trim() : "";
  if (!content) throw new TargetFetchError("keenable: 未提取到正文");
  const title = typeof item.title === "string" ? item.title.trim() : "";
  if (title && !content.startsWith("#")) {
    return `# ${title}\n\n${content}`;
  }
  return content;
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    const data = await httpJson<any>(
      `${baseUrl(entry.baseUrl || ctx.extra?.baseUrl)}/v1/billing`,
      { headers: bearer(entry.key) },
      { signal: ctx.signal, timeoutMs: 10_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl },
    );
    const avail = data?.account?.balance?.available?.amount;
    if (typeof avail === "number" && Number.isFinite(avail)) {
      const approxCalls = Math.floor(avail / 0.004);
      return {
        remaining: avail,
        unit: "USD",
        label: `$${avail.toFixed(2)} (约 ${approxCalls.toLocaleString()} 次)`,
        checkedAt,
        ok: true,
      };
    }
    return { unit: "status", label: "有效", checkedAt, ok: true };
  } catch (err) {
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `查询失败 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

export const KEENABLE: EngineAdapter = {
  meta: {
    id: "keenable",
    label: "Keenable",
    homepage: "https://keenable.ai",
    signupUrl: SIGNUP,
    keyless: "no",
    capabilities: ["search", "fetch"],
    monthlyFree: 100000,
    quota: { period: "month", unit: "credits", estimated: true, costs: { search: 1, fetch: 1 } },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选，如 http://user:pass@host:port)" }],
    notes: "支持 Search 与 Fetch，支持免费查询实时账户余额 (/v1/billing)。",
    defaultEnabled: true,
  },
  search,
  fetchUrl,
  checkKeyBalance,
};
