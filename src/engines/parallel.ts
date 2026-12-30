import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, SearchInput, SearchOutcome } from "../types.js";
import { optionalCap as cap, HttpError, httpJson, NeedsKeyError, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";
import { withHostedMcp } from "./hosted-mcp.js";

const SIGNUP = "https://platform.parallel.ai";
/** Same variable as the official SDKs, e.g. https://eu.parallel.ai for processing in the EU. */
const REGION_BASE = process.env.PARALLEL_BASE_URL?.trim();

function baseUrl(custom?: string): string {
  const base = custom?.trim() || REGION_BASE || "https://api.parallel.ai";
  return `${base.replace(/\/+$/, "").replace(/\/v1$/, "")}/v1`;
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  const hasKeys = resolveActiveEntries("parallel", ctx).length > 0;
  // The keyless MCP server runs only in the US; a configured region must not be bypassed silently.
  if (!hasKeys && REGION_BASE) throw new NeedsKeyError("parallel", SIGNUP);
  const j = !hasKeys
    ? await withHostedMcp("https://search.parallel.ai/mcp", ctx, 25_000, async (client, signal) => {
        const result = await client.callTool(
          { name: "web_search", arguments: { objective: input.query, search_queries: [input.query] } },
          undefined,
          { timeout: 25_000, signal },
        );
        if (result.isError)
          throw new Error(
            "parallel-mcp: " +
              (result.content as any[])
                .filter((c) => c.type === "text")
                .map((c) => c.text)
                .join("\n")
                .slice(0, 300),
          );
        const data = result.structuredContent as { results?: unknown[] } | undefined;
        if (!Array.isArray(data?.results)) throw new Error("parallel-mcp: 无效搜索响应");
        return data;
      })
    : await runWithKeyEntries(
        "parallel",
        ctx,
        { retryStatuses: [401, 402, 403, 429] },
        (slot) =>
          httpJson<any>(
            `${baseUrl(slot.baseUrl)}/search`,
            {
              method: "POST",
              headers: { "content-type": "application/json", "x-api-key": slot.key! },
              // /v1/search: max_results lives under advanced_settings and max_chars_per_result is gone
              // (top-level either returns 422). Results past 10 cost extra, so cap at 10.
              body: JSON.stringify({
                objective: input.query,
                search_queries: [input.query],
                mode: "fast",
                max_chars_total: 500 * Math.min(cap(input.numResults) ?? 10, 10),
                advanced_settings: { max_results: Math.min(cap(input.numResults) ?? 10, 10) },
              }),
            },
            { signal: ctx.signal, timeoutMs: 20_000, proxyUrl: slot.proxyUrl },
          ),
      );
  const items = (Array.isArray(j?.results) ? j.results : []).slice(0, cap(input.numResults)).map((r: any) => ({
    title: r?.title || r?.url || "(无标题)",
    url: String(r?.url ?? ""),
    snippet: Array.isArray(r?.excerpts) ? r.excerpts.join(" … ").slice(0, 600) : undefined,
    published: typeof r?.publish_date === "string" ? r.publish_date : undefined,
  }));
  return { items };
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  if (!resolveActiveEntries("parallel", ctx).length) throw new NeedsKeyError("parallel", SIGNUP);
  const j = await runWithKeyEntries(
    "parallel",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    (slot) =>
      httpJson<any>(
        `${baseUrl(slot.baseUrl)}/extract`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": slot.key! },
          body: JSON.stringify({ urls: [input.url], advanced_settings: { full_content: true } }),
        },
        { signal: ctx.signal, timeoutMs: 35_000, proxyUrl: slot.proxyUrl },
      ),
  );
  const r0 = j?.results?.[0];
  const md =
    typeof r0?.full_content === "string" && r0.full_content
      ? r0.full_content
      : Array.isArray(r0?.excerpts)
        ? r0.excerpts.join("\n\n")
        : "";
  if (!md.trim()) {
    const errs = Array.isArray(j?.errors) ? j.errors : [];
    const detail = errs
      .map((e: any) => `${e?.error_type ?? "error"}: ${e?.content ?? ""}`.trim())
      .filter(Boolean)
      .join("; ");
    throw new TargetFetchError("parallel: 未提取到正文" + (detail ? ` (${detail.slice(0, 200)})` : ""));
  }
  return md;
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    await httpJson<any>(
      `${baseUrl(entry.baseUrl || ctx.extra?.baseUrl)}/search`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": entry.key },
        body: JSON.stringify({ objective: "example", search_queries: ["example"], mode: "fast", advanced_settings: { max_results: 1 } }),
      },
      { signal: ctx.signal, timeoutMs: 12_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl },
    );
    return { unit: "status", label: "有效", checkedAt, ok: true };
  } catch (err) {
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `异常 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

export const PARALLEL: EngineAdapter = {
  meta: {
    id: "parallel",
    label: "Parallel",
    homepage: "https://parallel.ai",
    signupUrl: SIGNUP,
    keyless: REGION_BASE ? "no" : "ip",
    keylessCapabilities: REGION_BASE ? [] : ["search"],
    capabilities: ["search", "fetch"],
    monthlyFree: 5000,
    quota: { period: "month", unit: "requests", limit: 5000, estimated: true },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes: REGION_BASE ? `通过 ${REGION_BASE} 提供 Search 与 Fetch（需 Key）。` : "支持 Search（留空 Key 走免 Key MCP，填 Key 走直连 API）与 Fetch（需 Key），支持多 Key 轮换与代理。",
    defaultEnabled: false,
  },
  search,
  fetchUrl,
  checkKeyBalance,
};
