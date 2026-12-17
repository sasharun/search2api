import type {
  AiCitation,
  AiInput,
  AiOutcome,
  AnyInput,
  Capability,
  EmailInput,
  EmailOutcome,
  EmailStatus,
  EngineAdapter,
  EngineContext,
  KeyBalance,
  KeyEntry,
  MapsInput,
  MapsOutcome,
  MapsPlace,
  SearchInput,
  SearchOutcome,
  SerpInput,
  SerpOrganicItem,
  SerpOutcome,
} from "../types.js";
import { cap, collectPaginatedSerp, HttpError, httpJson, KeyPoolExhaustedError, NeedsKeyError, resolveActiveEntries, runWithKeyEntries } from "./base.js";

const SIGNUP = "https://searlo.tech/dashboard/api-keys";
const DEFAULT_BASE = "https://api.searlo.tech/api/v1";
export const SEARLO_AI_PLATFORMS = ["chatgpt", "copilot", "gemini"];
/** Credits per AI answer (docs: Gemini 4, ChatGPT 8, Copilot 8). */
const AI_COST: Record<string, number> = { gemini: 4, chatgpt: 8, copilot: 8 };

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

function requireKey(ctx: EngineContext): void {
  if (!resolveActiveEntries("searlo", ctx).length) throw new NeedsKeyError("searlo", SIGNUP);
}

function qs(params: Record<string, string | number | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.set(k, String(v));
  return u.toString();
}

/** GET helper with key-pool failover. `retryStatuses` decides which errors rotate to the next key. */
function searloGet<T = any>(path: string, ctx: EngineContext, timeoutMs: number, retryStatuses = [401, 402, 403, 429]): Promise<T> {
  return runWithKeyEntries("searlo", ctx, { retryStatuses }, (slot) =>
    httpJson<T>(`${baseUrl(slot.baseUrl)}${path}`, { headers: { "x-api-key": slot.key! } }, { signal: ctx.signal, timeoutMs, proxyUrl: slot.proxyUrl }),
  );
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

// ---------- Search / SERP (GET /search/web, 1 credit per page of up to 10) ----------

const DATE_RESTRICT: Record<string, string> = { day: "d1", week: "w1", month: "m1", year: "y1" };

async function webPage(query: string, ctx: EngineContext, opts: { limit: number; page?: number; gl?: string; hl?: string; dateRestrict?: string }): Promise<SerpOutcome> {
  const data = await searloGet(
    `/search/web?${qs({ q: query, limit: opts.limit, page: opts.page && opts.page > 1 ? opts.page : undefined, gl: opts.gl, hl: opts.hl, dateRestrict: opts.dateRestrict })}`,
    ctx,
    20_000,
  );
  const raw = Array.isArray(data?.organic) ? data.organic : [];
  const organic: SerpOrganicItem[] = raw
    .filter((r: any) => r && typeof r.link === "string" && r.link.trim())
    .map((r: any, idx: number) => ({
      position: typeof r.position === "number" ? r.position : idx + 1,
      title: String(r.title || r.link),
      url: String(r.link).trim(),
      snippet: str(r.snippet) ?? str(r.description),
      displayedUrl: str(r.displayedLink) ?? str(r.domain),
      date: str(r.date),
    }));
  const total = num(data?.totalResults);
  return { organic, totalResults: total ?? null };
}

async function search(input: SearchInput, ctx: EngineContext): Promise<SearchOutcome> {
  requireKey(ctx);
  const res = await webPage(input.query, ctx, {
    limit: cap(input.numResults, 10, 10),
    dateRestrict: input.timeRange ? DATE_RESTRICT[input.timeRange] : undefined,
  });
  if (!res.organic.length) throw new Error("searlo: 未返回搜索结果");
  return { items: res.organic.map((r) => ({ title: r.title, url: r.url, snippet: r.snippet, published: r.date })) };
}

async function serp(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  requireKey(ctx);
  const wanted = cap(input.num, 10, 100);
  const startPage = typeof input.page === "number" && Number.isFinite(input.page) && input.page >= 1 ? Math.round(input.page) : 1;
  return collectPaginatedSerp(wanted, startPage, (p) => webPage(input.query, ctx, { limit: 10, page: p, gl: input.gl || "us", hl: input.hl || "en" }), {
    perPage: 10,
    maxHardPages: 11,
  });
}

// ---------- Maps (GET /search/maps, 1 credit) ----------

/** Query sent upstream: a free-text location is appended when no viewport is given (Searlo ignores `location` on /search/maps). */
export function mapsQuery(input: MapsInput): string {
  const q = input.query.trim();
  const loc = input.location?.trim();
  if (!loc || input.ll) return q;
  return q.toLowerCase().includes(loc.toLowerCase()) ? q : `${q} in ${loc}`;
}

export function normalizeSearloPlace(p: any, idx: number): MapsPlace | null {
  if (!p || typeof p !== "object") return null;
  const title = str(p.title) ?? str(p.name);
  if (!title) return null;
  return {
    position: typeof p.position === "number" ? p.position : idx + 1,
    title,
    address: str(p.address),
    lat: num(p.latitude) ?? num(p.lat) ?? num(p.gpsCoordinates?.latitude),
    lng: num(p.longitude) ?? num(p.lng) ?? num(p.gpsCoordinates?.longitude),
    rating: num(p.rating),
    reviews: num(p.reviews) ?? num(p.ratingCount),
    category: str(p.category) ?? str(p.type),
    phone: str(p.phone) ?? str(p.phoneNumber),
    website: str(p.website),
    placeId: str(p.placeId),
    cid: str(p.cid),
    price: str(p.price),
    hours: p.hours ?? p.openingHours ?? undefined,
    openNow: typeof p.openNow === "boolean" ? p.openNow : p.openNow === null ? null : undefined,
    openState: str(p.openState),
    businessStatus: str(p.businessStatus),
    thumbnailUrl: str(p.thumbnailUrl),
  };
}

async function maps(input: MapsInput, ctx: EngineContext): Promise<MapsOutcome> {
  requireKey(ctx);
  const data = await searloGet(
    `/search/maps?${qs({
      q: mapsQuery(input),
      ll: input.ll,
      gl: input.gl,
      hl: input.hl,
      limit: input.num !== undefined ? cap(input.num, 20, 20) : undefined,
      page: input.page && input.page > 1 ? Math.round(input.page) : undefined,
    })}`,
    ctx,
    30_000,
  );
  const raw = Array.isArray(data?.places) ? data.places : [];
  const places = raw.map(normalizeSearloPlace).filter((p: MapsPlace | null): p is MapsPlace => p !== null);
  const ll = str(data?.searchParameters?.ll);
  return { places, ...(ll ? { ll } : {}) };
}

// ---------- AI answers (GET /search/ai/{engine}, 4-8 credits, 15-60 s) ----------

async function aiAnswer(input: AiInput, ctx: EngineContext): Promise<AiOutcome> {
  requireKey(ctx);
  const platform = input.platform.toLowerCase();
  if (!SEARLO_AI_PLATFORMS.includes(platform)) throw new Error(`searlo: 不支持的 AI 平台 ${platform}`);
  // Only auth/credit problems rotate keys; 429 AT_CAPACITY / 503 belong to the AI engine, not the key.
  let data: any;
  try {
    data = await searloGet(
      `/search/ai/${encodeURIComponent(platform)}?${qs({ q: input.query, gl: input.gl, hl: input.hl })}`,
      ctx,
      115_000,
      [401, 402],
    );
  } catch (err) {
    // Accounts without a purchase get 20 AI answers per UTC day: cool this route until 00:00 UTC instead of retrying.
    if (err instanceof HttpError && err.status === 429 && /per day/i.test(err.body)) {
      const now = new Date();
      const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      throw new KeyPoolExhaustedError(`searlo ${platform}: AI 答案每日次数已用完（未充值账户 20 次/天），00:00 UTC 后恢复`, 429, midnight);
    }
    throw err;
  }
  const answer = str(data?.answer) ?? "";
  const answerMarkdown = str(data?.answerMarkdown) ?? answer;
  if (data?.success === false || (!answer && !answerMarkdown)) {
    throw new Error(`searlo ${platform}: ${str(data?.message) ?? str(data?.errorCode) ?? "未返回答案"}`);
  }
  const citations: AiCitation[] = [];
  const seen = new Set<string>();
  for (const c of Array.isArray(data?.citations) ? data.citations : []) {
    const url = str(c?.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    citations.push({ url, ...(str(c.title) ? { title: str(c.title) } : {}), ...(str(c.domain) ? { domain: str(c.domain) } : {}) });
  }
  return {
    answer: answer || answerMarkdown,
    answerMarkdown,
    citations,
    platform,
    model: str(data?.model) ?? "",
    ...(typeof data?.complete === "boolean" ? { complete: data.complete } : {}),
    ...(Array.isArray(data?.related) ? { related: data.related.filter((r: unknown) => typeof r === "string") } : {}),
  };
}

// ---------- Email verification (POST /email-verifier/verify, 5 credits, unknown free) ----------

export function mapEmailStatus(raw: unknown): EmailStatus {
  const s = typeof raw === "string" ? raw.toLowerCase() : "";
  if (s === "valid" || s === "deliverable") return "valid";
  if (s === "invalid" || s === "undeliverable") return "invalid";
  if (s === "accept_all" || s === "catch_all" || s === "catchall" || s === "risky") return "catch_all";
  if (s === "error") return "error";
  return "unknown";
}

async function verifyEmail(input: EmailInput, ctx: EngineContext): Promise<EmailOutcome> {
  requireKey(ctx);
  // 429 VERIFIER_BUSY is pacing on the verifier, not a bad key: do not rotate/cool the key for it.
  const body = await runWithKeyEntries("searlo", ctx, { retryStatuses: [401, 402] }, (slot) =>
    httpJson<any>(
      `${baseUrl(slot.baseUrl)}/email-verifier/verify`,
      { method: "POST", headers: { "content-type": "application/json", "x-api-key": slot.key! }, body: JSON.stringify({ email: input.email }) },
      { signal: ctx.signal, timeoutMs: 45_000, proxyUrl: slot.proxyUrl },
    ),
  );
  const d = body?.data ?? body;
  if (!d || typeof d !== "object" || !d.status) throw new Error(`searlo email: ${str(body?.message) ?? "返回格式异常"}`);
  const det = d.details && typeof d.details === "object" ? d.details : {};
  const status = mapEmailStatus(d.status);
  return {
    email: str(d.email) ?? input.email,
    status,
    rawStatus: String(d.status),
    score: num(d.score) ?? null,
    reason: str(d.reason) ?? str(d.message),
    disposable: bool(det.disposable ?? d.disposable),
    roleAccount: bool(det.roleAccount ?? d.roleAccount),
    catchAll: bool(det.catchAll ?? d.catchAll) ?? (status === "catch_all" ? true : null),
    freeProvider: bool(det.freeProvider ?? d.freeProvider),
    mxFound: bool(det.mxFound ?? d.mxFound),
    smtpCheck: bool(det.smtpCheck ?? d.smtpCheck),
    provider: str(det.mailProvider) ?? str(d.provider) ?? null,
    didYouMean: str(d.didYouMean) ?? null,
    ...(typeof d.retryable === "boolean" ? { retryable: d.retryable } : {}),
  };
}

// ---------- Balance (GET /credit/balance, free) ----------

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  const checkedAt = new Date().toISOString();
  try {
    const data = await httpJson<any>(
      `${baseUrl(entry.baseUrl || ctx.extra?.baseUrl)}/credit/balance`,
      { headers: { "x-api-key": entry.key } },
      { signal: ctx.signal, timeoutMs: 10_000, proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl },
    );
    const bal = num(data?.data?.balance) ?? num(data?.data?.available) ?? num(data?.credits?.available);
    if (bal !== undefined) {
      return {
        remaining: bal,
        unit: "credits",
        label: `剩 ${bal.toLocaleString()} credits${data?.data?.isLowBalance ? " (余额偏低)" : ""}`,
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

function estimateCost(kind: Capability, input: AnyInput): number {
  if (kind === "ai") return AI_COST[((input as AiInput).platform || "").toLowerCase()] ?? 8;
  if (kind === "email") return 5;
  if (kind === "serp") {
    const n = cap((input as SerpInput).num, 10, 100);
    return Math.ceil(n / 10);
  }
  return 1;
}

export const SEARLO: EngineAdapter = {
  meta: {
    id: "searlo",
    label: "Searlo",
    homepage: "https://searlo.tech",
    signupUrl: SIGNUP,
    keyless: "no",
    capabilities: ["maps", "ai", "email", "search", "serp"],
    monthlyFree: 3000,
    quota: { period: "month", unit: "credits", limit: 3000, estimated: true, costs: { search: 1, serp: 1, maps: 1, ai: 8, email: 5 } },
    quotaEndpoint: false,
    extraFields: [{ key: "proxyUrl", label: "默认出口代理 (可选)" }],
    notes:
      "Google Maps 本地商家（1 credit）、AI 答案 ChatGPT/Copilot（8 credits）/Gemini（4 credits，约 15-60s）、邮箱验证（5 credits，unknown 不计费），也可做 Search/SERP（/search/web 1 credit/页）。注册送 3000 credits，一次性充值，支持免费查余额。",
    defaultEnabled: true,
    aiPlatforms: SEARLO_AI_PLATFORMS,
  },
  supportsSearchTime: (input) => input.timeRange !== undefined,
  estimateCost,
  search,
  serp,
  maps,
  aiAnswer,
  verifyEmail,
  checkKeyBalance,
};
