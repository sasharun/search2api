import type { EngineAdapter, EngineContext, FetchInput, KeyBalance, KeyEntry, SearchInput, SearchItem, SearchOutcome } from "../types.js";
import { optionalCap as cap, HttpError, httpJson, resolveActiveEntries, runWithKeyEntries, TargetFetchError } from "./base.js";
import { withHostedMcp } from "./hosted-mcp.js";

const SIGNUP = "https://dashboard.exa.ai";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";

function mcpText(result: any): string {
  return (result?.content ?? [])
    .filter((c: any) => c?.type === "text" && typeof c.text === "string")
    .map((c: any) => c.text)
    .join("\n\n");
}

function parseExaMcpSearch(text: string): SearchItem[] {
  const items: SearchItem[] = [];
  for (const block of text.split(/(?:\n-{3,}\n|(?=^Title:\s*))/m)) {
    const url = block.match(/^URL:\s*(\S+)$/m)?.[1]?.trim();
    if (!url) continue;
    const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim() || url;
    const bodyMatch = block.match(/^(?:Highlights|Text|Summary):\s*([\s\S]+)$/m);
    const snippet = bodyMatch
      ? bodyMatch[1].replace(/\s+/g, " ").trim().slice(0, 500)
      : undefined;
    items.push({ title, url, snippet });
  }
  return items;
}

async function directSearch(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  const j = await runWithKeyEntries(
    "exa",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    (slot) =>
      httpJson<any>(
        "https://api.exa.ai/search",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": slot.key! },
          body: JSON.stringify({
            query: input.query,
            startPublishedDate: input.startDate ? `${input.startDate}T00:00:00.000Z` : undefined,
            endPublishedDate: input.endDate ? `${input.endDate}T23:59:59.999Z` : undefined,
            numResults: cap(input.numResults),
            type: "auto",
            contents: { text: { maxCharacters: 400 } },
          }),
        },
        { signal: ctx.signal, timeoutMs: 12_000, proxyUrl: slot.proxyUrl },
      ),
  );
  const items = (Array.isArray(j?.results) ? j.results : []).map((r: any) => ({
    title: r?.title || r?.url || "(无标题)",
    url: String(r?.url ?? ""),
    snippet: typeof r?.text === "string" ? r.text.slice(0, 500) : undefined,
    published: typeof r?.publishedDate === "string" ? r.publishedDate : undefined,
  }));
  return { items };
}

async function directFetch(input: FetchInput, ctx: EngineContext): Promise<string> {
  const j = await runWithKeyEntries(
    "exa",
    ctx,
    { retryStatuses: [401, 402, 403, 429] },
    (slot) =>
      httpJson<any>(
        "https://api.exa.ai/contents",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": slot.key! },
          body: JSON.stringify({ ids: [input.url], text: { maxCharacters: 50_000 } }),
        },
        { signal: ctx.signal, timeoutMs: 30_000, proxyUrl: slot.proxyUrl },
      ),
  );
  const text = j?.results?.[0]?.text;
  if (typeof text !== "string" || !text.trim()) throw new TargetFetchError("exa: 未提取到正文内容");
  return text;
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  if (!resolveActiveEntries("exa", ctx).length) {
    const text = await withHostedMcp(EXA_MCP_URL, ctx, 15_000, async (client, signal) => {
      const res: any = await client.callTool(
        { name: "web_search_exa", arguments: { query: input.query, numResults: cap(input.numResults) ?? 5 } },
        undefined,
        { timeout: 15_000, signal },
      );
      if (res?.isError) throw new Error(`exa-mcp: ${mcpText(res).slice(0, 200)}`);
      return mcpText(res);
    });
    const items = parseExaMcpSearch(text);
    if (items.length === 0) throw new Error("exa-mcp: 未返回结果");
    return { items };
  }
  return directSearch(input, ctx);
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  if (!resolveActiveEntries("exa", ctx).length) {
    const text = await withHostedMcp(EXA_MCP_URL, ctx, 30_000, async (client, signal) => {
      const res: any = await client.callTool(
        { name: "web_fetch_exa", arguments: { urls: [input.url], maxCharacters: 50_000 } },
        undefined,
        { timeout: 30_000, signal },
      );
      if (res?.isError) throw new Error(`exa-mcp: ${mcpText(res).slice(0, 200)}`);
      return mcpText(res);
    });
    if (!text.trim()) throw new TargetFetchError("exa-mcp: 未提取到正文内容");
    return text;
  }
  return directFetch(input, ctx);
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    await httpJson<any>(
      "https://api.exa.ai/search",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": entry.key },
        body: JSON.stringify({ query: "example", numResults: 1, type: "fast" }),
      },
      { signal: ctx.signal, timeoutMs: 10_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl },
    );
    return { unit: "status", label: "有效", checkedAt, ok: true };
  } catch (err) {
    const msg = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error).message;
    return { unit: "status", label: `异常 (${msg})`, checkedAt, ok: false, error: msg };
  }
}

export const EXA: EngineAdapter = {
  meta: {
    id: "exa",
    label: "Exa",
    homepage: "https://exa.ai",
    signupUrl: SIGNUP,
    keyless: "ip",
    capabilities: ["search", "fetch"],
    monthlyFree: 0,
    quota: { period: "month", unit: "requests", estimated: true },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选，免 Key 吃 429 时挂代理)" }],
    notes: "不填 Key 时自动走 Exa 免 Key MCP 入口；填入 Key 走官方直连 API。可单独挂出口代理。",
    defaultEnabled: true,
  },
  supportsSearchTime: (_input, ctx) => resolveActiveEntries("exa", ctx).length > 0,
  search,
  fetchUrl,
  checkKeyBalance,
};
