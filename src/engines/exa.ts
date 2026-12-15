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


// ---- Keyless egress pool (free hosted MCP is rate-limited per IP) ----
// Observed 2026-12-15 from one IP: ~2-3 req/s sustained; bursts >= 4 req/s get 429 (retry-after 1s);
// hammering ~10 req/s triggers a block until 00:00 UTC. So: per-egress gap + cooldown on 429.
const KEYLESS_GAP_MS = Number(process.env.S2A_EXA_KEYLESS_GAP_MS ?? 500);
// Measured 2026-12-15: 200 successful calls per IP per UTC day, then 429 until 00:00 UTC.
const KEYLESS_DAILY_CAP = Number(process.env.S2A_EXA_KEYLESS_DAILY_CAP ?? 200);
const utcDay = () => new Date().toISOString().slice(0, 10);
const nextUtcMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime(); };
interface EgressState { nextAt: number; cooledUntil: number; inFlight: number; lastPick: number; streak: number; day: string; used: number }
const egressState = new Map<string, EgressState>();
let egressSeq = 0;

function keylessEgresses(ctx: EngineContext): (string | undefined)[] {
  const raw = ctx.extra?.keylessProxies?.trim();
  if (!raw) return [ctx.extra?.proxyUrl || undefined];
  const list = raw.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean)
    .map((x) => (x.toLowerCase() === "direct" ? undefined : x));
  return list.length ? [...new Set(list)] : [ctx.extra?.proxyUrl || undefined];
}

function egressOf(id: string): EgressState {
  let st = egressState.get(id);
  if (!st) { st = { nextAt: 0, cooledUntil: 0, inFlight: 0, lastPick: 0, streak: 0, day: utcDay(), used: 0 }; egressState.set(id, st); }
  if (st.day !== utcDay()) { st.day = utcDay(); st.used = 0; st.streak = 0; st.cooledUntil = 0; }
  return st;
}

function is429(err: unknown): boolean {
  const e = err as any;
  return e?.status === 429 || /\b429\b|rate limit/i.test(String(e?.message ?? ""));
}

// Same 429 body for the 1-second limit and the until-00:00-UTC block, so back off by streak.
const COOL_STEPS_MS = [3_000, 30_000, 5 * 60_000, 30 * 60_000];

export function getExaKeylessStatus(ctx: EngineContext): { egress: string; cooledForSec: number; inFlight: number; usedToday: number }[] {
  const now = Date.now();
  return keylessEgresses(ctx).map((p) => {
    const st = egressOf(p ?? "direct");
    return { egress: p ?? "direct", cooledForSec: Math.max(0, Math.ceil((st.cooledUntil - now) / 1000)), inFlight: st.inFlight, usedToday: st.used };
  });
}

async function withKeylessPool<T>(ctx: EngineContext, fn: (c: EngineContext) => Promise<T>): Promise<T> {
  const now = Date.now();
  const all = keylessEgresses(ctx).map((p) => ({ p, id: p ?? "direct", st: egressOf(p ?? "direct") }));
  const usable = all.filter((x) => x.st.cooledUntil <= now)
    .sort((a, b) => Math.max(0, a.st.nextAt - now) - Math.max(0, b.st.nextAt - now) || a.st.inFlight - b.st.inFlight || a.st.lastPick - b.st.lastPick);
  if (!usable.length) {
    const soonest = Math.min(...all.map((x) => x.st.cooledUntil));
    throw new HttpError(429, `全部 ${all.length} 个免 Key 出口限流中（最早 ${Math.ceil((soonest - now) / 1000)}s 后恢复）`, EXA_MCP_URL);
  }
  const errors: string[] = [];
  for (const x of usable) {
    const wait = Math.max(0, x.st.nextAt - Date.now());
    x.st.nextAt = Math.max(Date.now(), x.st.nextAt) + KEYLESS_GAP_MS;
    x.st.lastPick = ++egressSeq;
    x.st.inFlight++;
    try {
      if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 3_000)));
      const out = await fn({ ...ctx, extra: { ...(ctx.extra ?? {}), proxyUrl: x.p ?? "" } });
      x.st.streak = 0;
      if (++x.st.used >= KEYLESS_DAILY_CAP) x.st.cooledUntil = nextUtcMidnight();
      return out;
    } catch (err) {
      if (!is429(err)) throw err;
      x.st.cooledUntil = Math.min(nextUtcMidnight(), Date.now() + COOL_STEPS_MS[Math.min(x.st.streak, COOL_STEPS_MS.length - 1)]);
      x.st.streak++;
      errors.push(`${x.id}: 429`);
    } finally {
      x.st.inFlight--;
    }
  }
  throw new HttpError(429, `免 Key 出口全部限流 (${errors.join(", ")})`, EXA_MCP_URL);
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
    const text = await withKeylessPool(ctx, (kctx) => withHostedMcp(EXA_MCP_URL, kctx, 15_000, async (client, signal) => {
      const res: any = await client.callTool(
        { name: "web_search_exa", arguments: { query: input.query, numResults: cap(input.numResults) ?? 5 } },
        undefined,
        { timeout: 15_000, signal },
      );
      if (res?.isError) throw new Error(`exa-mcp: ${mcpText(res).slice(0, 200)}`);
      return mcpText(res);
    }));
    const items = parseExaMcpSearch(text);
    if (items.length === 0) throw new Error("exa-mcp: 未返回结果");
    return { items };
  }
  return directSearch(input, ctx);
}

async function fetchUrl(input: FetchInput, ctx: EngineContext): Promise<string> {
  if (!resolveActiveEntries("exa", ctx).length) {
    const text = await withKeylessPool(ctx, (kctx) => withHostedMcp(EXA_MCP_URL, kctx, 30_000, async (client, signal) => {
      const res: any = await client.callTool(
        { name: "web_fetch_exa", arguments: { urls: [input.url], maxCharacters: 50_000 } },
        undefined,
        { timeout: 30_000, signal },
      );
      if (res?.isError) throw new Error(`exa-mcp: ${mcpText(res).slice(0, 200)}`);
      return mcpText(res);
    }));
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
    extraFields: [
      { key: "proxyUrl", label: "默认出口代理 (可选，免 Key 吃 429 时挂代理)" },
      { key: "keylessProxies", label: "免 Key 出口池 (逗号分隔，direct=直连；每个出口单独限流)" },
    ],
    notes: "不填 Key 时自动走 Exa 免 Key MCP 入口；填入 Key 走官方直连 API。可单独挂出口代理。",
    defaultEnabled: true,
  },
  supportsSearchTime: (_input, ctx) => resolveActiveEntries("exa", ctx).length > 0,
  search,
  fetchUrl,
  checkKeyBalance,
};
