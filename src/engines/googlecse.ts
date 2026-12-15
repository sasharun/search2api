import type { EngineAdapter, EngineContext, SearchInput, SearchOutcome, SerpInput, SerpOutcome } from "../types.js";
import { optionalCap as cap, collectPaginatedSerp, httpJson, NeedsKeyError } from "./base.js";

const SIGNUP = "https://developers.google.com/custom-search/v1/overview";

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  if (!ctx.apiKey) throw new NeedsKeyError("google-cse", SIGNUP);
  const cx = ctx.extra?.cx;
  if (!cx) throw new Error("google-cse: CX (Search Engine ID) fehlt — im Dashboard unter Extras hinterlegen.");
  const url = new URL("https://www.googleapis.com/customsearch/v1");
  url.searchParams.set("key", ctx.apiKey);
  url.searchParams.set("cx", cx);
  url.searchParams.set("q", input.query);
  if (input.numResults !== undefined) url.searchParams.set("num", String(Math.min(cap(input.numResults)!, 10)));
  const j = await httpJson<any>(url.toString(), {}, { signal: ctx.signal });
  if (j?.error?.message) throw new Error(`google-cse: ${j.error.message}`);
  const items = (Array.isArray(j?.items) ? j.items : []).map((r: any) => ({
    title: r?.title || "(ohne Titel)",
    url: String(r?.link ?? ""),
    snippet: typeof r?.snippet === "string" ? r.snippet : undefined,
  }));
  return { items };
}

async function serp(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  if (!ctx.apiKey) throw new NeedsKeyError("google-cse", SIGNUP);
  const cx = ctx.extra?.cx;
  if (!cx) throw new Error("google-cse: 缺少必填 CX (Search Engine ID)");
  const num = Math.min(Math.max(Math.round(input.num ?? 10), 1), 100);
  const startPage = typeof input.page === "number" && Number.isFinite(input.page) && input.page >= 1 ? Math.round(input.page) : 1;
  return collectPaginatedSerp(
    num,
    startPage,
    async (page) => {
      const start = (page - 1) * 10 + 1;
      if (start > 91) return { organic: [], totalResults: null };
      const url = new URL("https://www.googleapis.com/customsearch/v1");
      url.searchParams.set("key", ctx.apiKey!);
      url.searchParams.set("cx", cx);
      url.searchParams.set("q", input.query);
      url.searchParams.set("num", "10");
      url.searchParams.set("start", String(start));
      if (input.gl) url.searchParams.set("gl", input.gl);
      if (input.hl) url.searchParams.set("hl", input.hl);
      const j = await httpJson<any>(url.toString(), {}, { signal: ctx.signal, proxyUrl: ctx.extra?.proxyUrl });
      if (j?.error?.message) throw new Error(`google-cse: ${j.error.message}`);
      const items = (Array.isArray(j?.items) ? j.items : []).map((r: any, idx: number) => ({
        position: idx + 1,
        title: String(r?.title || r?.link || "(无标题)"),
        url: String(r?.link ?? ""),
        snippet: typeof r?.snippet === "string" ? r.snippet : undefined,
      }));
      const total = Number(j?.searchInformation?.totalResults);
      return { organic: items, totalResults: Number.isFinite(total) ? total : null };
    },
    { perPage: 10, maxHardPages: 10 },
  );
}

export const GOOGLE_CSE: EngineAdapter = {
  meta: {
    id: "google-cse",
    label: "Google PSE",
    homepage: "https://www.google.com",
    signupUrl: SIGNUP,
    keyless: "no",
    capabilities: ["search", "serp"],
    monthlyFree: 3000,
    quota: { period: "day", unit: "requests", limit: 100, timeZone: "America/Los_Angeles", estimated: false },
    quotaEndpoint: false,
    notes: "Google Programmable Search Engine（需 API Key 与 CX），每日 100 次免费额度。",
    extraFields: [{ key: "cx", label: "Search Engine ID (CX)", required: true }],
    defaultEnabled: false,
  },
  search,
  serp,
};
