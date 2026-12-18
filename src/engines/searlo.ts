import type {
  AiCitation,
  AiInput,
  AiKeyQuota,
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
  SerpAiOverview,
  SerpInput,
  SerpOrganicItem,
  SerpOutcome,
} from "../types.js";
import {
  cap,
  collectPaginatedSerp,
  HttpError,
  httpJson,
  httpJsonWithMeta,
  KeyPoolExhaustedError,
  NeedsKeyError,
  NoFailoverError,
  QuotaExhaustedError,
  resolveActiveEntries,
  runWithKeyEntries,
} from "./base.js";
import { aiLimitOf, DEFAULT_AI_DAILY_LIMIT, getSearloKeyState, nextUtcMidnight, recordHeaderBalance, updateSearloKeyState } from "./searlo-state.js";

const SIGNUP = "https://searlo.tech/dashboard/api-keys";
const DEFAULT_BASE = "https://api.searlo.tech/api/v1";
export const SEARLO_AI_PLATFORMS = ["chatgpt", "copilot", "gemini"];
/** Switched off on Searlo's production deployment: 403 FEATURE_NOT_AVAILABLE (not charged). Never offered. */
export const SEARLO_UNAVAILABLE_AI_PLATFORMS = ["perplexity", "aimode", "google_ai_mode", "grok"];
/** Credits per AI answer (docs: Gemini 4, ChatGPT 8, Copilot 8). */
const AI_COST: Record<string, number> = { gemini: 4, chatgpt: 8, copilot: 8 };
/** Default client timeout per AI engine (s). Live answers: ChatGPT 25-58 s, Copilot 20-56 s, Gemini up to ~120 s. */
export const SEARLO_AI_TIMEOUT_SEC: Record<string, number> = { chatgpt: 180, copilot: 180, gemini: 150 };

function baseUrl(custom?: string): string {
  return (custom?.trim() || DEFAULT_BASE).replace(/\/+$/, "");
}

function requireKey(ctx: EngineContext): void {
  if (!resolveActiveEntries("searlo", ctx).length) throw new NeedsKeyError("searlo", SIGNUP);
}

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.set(k, String(v));
  return u.toString();
}

/** GET helper with key-pool failover; records X-Credits-Remaining for the key used. */
async function searloGetMeta<T = any>(path: string, ctx: EngineContext, timeoutMs: number, retryStatuses = [401, 402, 403, 429]): Promise<{ data: T; headers: Headers }> {
  return runWithKeyEntries("searlo", ctx, { retryStatuses }, async (slot) => {
    const res = await httpJsonWithMeta<T>(`${baseUrl(slot.baseUrl)}${path}`, { headers: { "x-api-key": slot.key! } }, { signal: ctx.signal, timeoutMs, proxyUrl: slot.proxyUrl });
    if (slot.key) recordHeaderBalance(slot.key, res.headers);
    return res;
  });
}

async function searloGet<T = any>(path: string, ctx: EngineContext, timeoutMs: number, retryStatuses?: number[]): Promise<T> {
  return (await searloGetMeta<T>(path, ctx, timeoutMs, retryStatuses)).data;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
const headerNum = (h: Headers | undefined, name: string): number | undefined => num(h?.get?.(name) ?? undefined);

// ---------- Serper-compatible SERP input mapping ----------

let countryIndex: Map<string, string> | null = null;
const COUNTRY_ALIASES: Record<string, string> = {
  usa: "us", "u.s.": "us", "u.s.a.": "us", "united states of america": "us", america: "us",
  uk: "gb", "u.k.": "gb", "great britain": "gb", britain: "gb", england: "gb",
  uae: "ae", "south korea": "kr", korea: "kr", "north korea": "kp", russia: "ru", "czech republic": "cz",
  "hong kong": "hk", taiwan: "tw", vietnam: "vn", "viet nam": "vn", holland: "nl", turkey: "tr", "türkiye": "tr",
};

/** Country (by English name or ISO 3166 alpha-2 code) -> Google gl; null for cities, states and unknown places. */
export function resolveCountry(location: string | undefined): string | null {
  const raw = (location ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!raw) return null;
  if (!countryIndex) {
    countryIndex = new Map();
    try {
      const dn = new Intl.DisplayNames(["en"], { type: "region" });
      for (let a = 65; a <= 90; a++) {
        for (let b = 65; b <= 90; b++) {
          const code = String.fromCharCode(a, b);
          if (/^(Q[M-Z]|X[A-Z]|ZZ|EU|EZ|UN|AA|OO)$/.test(code)) continue;
          let name: string | undefined;
          try {
            name = dn.of(code);
          } catch {
            name = undefined;
          }
          if (!name || name === code) continue;
          countryIndex.set(code.toLowerCase(), code.toLowerCase());
          countryIndex.set(name.toLowerCase(), code.toLowerCase());
        }
      }
    } catch {
      /* Intl without region names: only aliases */
    }
    for (const [k, v] of Object.entries(COUNTRY_ALIASES)) countryIndex.set(k, v);
  }
  return countryIndex.get(raw) ?? null;
}

/** Why Searlo cannot serve this SERP request (it only localizes by country), or null. */
export function serpIneligible(input: SerpInput): string | null {
  const loc = input.location?.trim();
  if (loc && !resolveCountry(loc)) return `城市/州级 location "${loc}" Searlo 不支持（仅支持国家，会返回 CITY_LOCATION_UNAVAILABLE），已跳过`;
  return null;
}

/**
 * Serper-style tbs -> Searlo. Web search (/search/web) only takes dateRestrict (dN/wN/mN/yN);
 * the full SERP (/serp) takes qdr:h|d|w|m|y[N], li:1 and sbd:1 itself. Anything else is dropped with a warning.
 */
export function mapTbs(tbs: string | undefined, rich = false): { dateRestrict?: string; tbs?: string; warnings: string[] } {
  const warnings: string[] = [];
  const parts = (tbs ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  let dateRestrict: string | undefined;
  const keep: string[] = [];
  for (const part of parts) {
    const m = /^qdr:([hdwmy])(\d{0,4})$/i.exec(part);
    if (m) {
      if (dateRestrict || keep.some((k) => k.startsWith("qdr:"))) {
        warnings.push(`tbs "${part}": 只能有一个时间范围，已忽略`);
        continue;
      }
      const unit = m[1].toLowerCase();
      const n = m[2] ? Math.max(1, Number(m[2])) : 1;
      keep.push(`qdr:${unit}${m[2] ? n : ""}`);
      if (unit === "h") {
        dateRestrict = `d${Math.max(1, Math.ceil(n / 24))}`;
        if (!rich) warnings.push(`tbs "${part}": Searlo 网页搜索不支持按小时，已放宽为 dateRestrict=${dateRestrict}`);
      } else dateRestrict = `${unit}${n}`;
      continue;
    }
    if (rich && /^(li|sbd):1$/i.test(part)) {
      keep.push(part.toLowerCase());
      continue;
    }
    warnings.push(`tbs "${part}": Searlo 不支持，已丢弃`);
  }
  return rich ? { ...(keep.length ? { tbs: keep.join(",") } : {}), warnings } : { ...(dateRestrict ? { dateRestrict } : {}), warnings };
}

// ---------- Search / SERP (GET /search/web: 1 credit per call of up to 10, 10 credits for 11-100) ----------

const DATE_RESTRICT: Record<string, string> = { day: "d1", week: "w1", month: "m1", year: "y1" };

async function webPage(query: string, ctx: EngineContext, opts: { limit: number; page?: number; gl?: string; hl?: string; dateRestrict?: string }): Promise<SerpOutcome> {
  const { data, headers } = await searloGetMeta<any>(
    `/search/web?${qs({ q: query, limit: opts.limit, page: opts.page && opts.page > 1 ? opts.page : undefined, gl: opts.gl, hl: opts.hl, dateRestrict: opts.dateRestrict })}`,
    ctx,
    20_000,
  );
  const raw = Array.isArray(data?.organic) ? data.organic : [];
  const organic: SerpOrganicItem[] = raw
    .filter((r: any) => r && typeof (r.link ?? r.url) === "string" && String(r.link ?? r.url).trim())
    .map((r: any, idx: number) => ({
      position: typeof r.position === "number" ? r.position : idx + 1,
      title: String(r.title || r.link || r.url),
      url: String(r.link ?? r.url).trim(),
      snippet: str(r.snippet) ?? str(r.description),
      displayedUrl: str(r.displayedLink) ?? str(r.domain),
      date: str(r.date),
    }));
  const total = num(data?.totalResults);
  const deducted = headerNum(headers, "x-credits-deducted") ?? num(data?.credits);
  return { organic, totalResults: total ?? null, ...(deducted !== undefined ? { creditsDeducted: deducted } : {}) };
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

function serpCountry(input: SerpInput): { gl: string; hl: string } {
  return { gl: resolveCountry(input.location) ?? (input.gl || "us"), hl: input.hl || "en" };
}

async function serp(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  requireKey(ctx);
  const skip = serpIneligible(input);
  if (skip) throw new Error(`searlo: ${skip}`); // only reached with an explicit provider; nothing is sent upstream
  if (input.rich) return fullSerp(input, ctx);
  const { gl, hl } = serpCountry(input);
  const { dateRestrict, warnings } = mapTbs(input.tbs, false);
  const wanted = cap(input.num, 10, 100);
  const startPage = typeof input.page === "number" && Number.isFinite(input.page) && input.page >= 1 ? Math.round(input.page) : 1;
  let out: SerpOutcome;
  if (wanted <= 10 || wanted > 90) {
    // One call with limit=num: 1 credit up to 10 results, 10 credits for 11-100.
    const res = await webPage(input.query, ctx, { limit: wanted, page: startPage, gl, hl, dateRestrict });
    out = { ...res, organic: res.organic.slice(0, wanted), pagesFetched: 1 };
  } else {
    // 11-90 results: pages of 10 at 1 credit each are cheaper than one 10-credit call.
    out = await collectPaginatedSerp(wanted, startPage, (p) => webPage(input.query, ctx, { limit: 10, page: p, gl, hl, dateRestrict }), { perPage: 10, maxHardPages: 11 });
  }
  return warnings.length ? { ...out, warnings } : out;
}

// ---------- Full SERP (GET /serp: 3 credits per page, 8 when the AI Overview had to be rendered) ----------

function mapAiOverview(ao: any): SerpAiOverview | null {
  if (!ao || typeof ao !== "object") return null;
  const text = str(ao.text) ?? str(ao.markdown) ?? "";
  const refs = Array.isArray(ao.sources) ? ao.sources : Array.isArray(ao.references) ? ao.references : [];
  return {
    text,
    ...(str(ao.markdown) ? { markdown: str(ao.markdown) } : {}),
    references: refs
      .map((r: any, i: number) => {
        const url = str(r?.url) ?? str(r?.link);
        if (!url) return null;
        return {
          position: typeof r.position === "number" ? r.position : i + 1,
          ...(str(r.title) ? { title: str(r.title) } : {}),
          url,
          ...(str(r.domain) ? { domain: str(r.domain) } : {}),
          ...(str(r.label) ? { label: str(r.label) } : {}),
          ...(r.redirectUrl !== undefined ? { redirectUrl: str(r.redirectUrl) ?? null } : {}),
        };
      })
      .filter(Boolean),
    ...(typeof ao.complete === "boolean" ? { complete: ao.complete } : {}),
    ...(typeof ao.rendered === "boolean" ? { rendered: ao.rendered } : {}),
  };
}

export function mapFullSerp(data: any, wanted = 100): SerpOutcome {
  const organic: SerpOrganicItem[] = (Array.isArray(data?.organic) ? data.organic : [])
    .filter((r: any) => r && typeof (r.url ?? r.link) === "string" && String(r.url ?? r.link).trim())
    .slice(0, wanted)
    .map((r: any, idx: number) => ({
      position: idx + 1,
      title: String(r.title || r.url || r.link),
      url: String(r.url ?? r.link).trim(),
      snippet: str(r.snippet) ?? str(r.description),
      displayedUrl: str(r.displayedUrl) ?? str(r.displayedLink) ?? str(r.domain),
      date: str(r.date),
    }));
  const places = (Array.isArray(data?.localResults) ? data.localResults : Array.isArray(data?.places) ? data.places : [])
    .map(normalizeSearloPlace)
    .filter((p: MapsPlace | null): p is MapsPlace => p !== null);
  const paa = (Array.isArray(data?.peopleAlsoAsk) ? data.peopleAlsoAsk : [])
    .map((q: any) => {
      const question = typeof q === "string" ? q.trim() : str(q?.question) ?? str(q?.title);
      if (!question) return null;
      return { question, ...(str(q?.snippet) ? { snippet: str(q.snippet) } : {}), ...(str(q?.link) ?? str(q?.url) ? { link: str(q.link) ?? str(q.url) } : {}) };
    })
    .filter(Boolean) as { question: string; snippet?: string; link?: string }[];
  const related = (Array.isArray(data?.relatedSearches) ? data.relatedSearches : [])
    .map((r: any) => (typeof r === "string" ? r.trim() : str(r?.query) ?? str(r?.title)))
    .filter((q: string | undefined): q is string => Boolean(q))
    .map((query: string) => ({ query }));
  const kg = data?.knowledgeGraph && typeof data.knowledgeGraph === "object" ? data.knowledgeGraph : null;
  const ab = data?.answerBox && typeof data.answerBox === "object" ? data.answerBox : null;
  return {
    organic,
    totalResults: num(data?.totalResults) ?? null,
    pagesFetched: num(data?.pagesFetched) ?? 1,
    places,
    peopleAlsoAsk: paa,
    knowledgeGraph: kg,
    relatedSearches: related,
    aiOverview: mapAiOverview(data?.aioverview ?? data?.aiOverview),
    answerBox: ab,
  };
}

async function fullSerp(input: SerpInput, ctx: EngineContext): Promise<SerpOutcome> {
  const { gl, hl } = serpCountry(input);
  const { tbs, warnings } = mapTbs(input.tbs, true);
  const wanted = cap(input.num, 10, 100);
  const pages = Math.min(10, Math.ceil(wanted / 10));
  const page = typeof input.page === "number" && input.page > 1 ? Math.round(input.page) : undefined;
  const { data, headers } = await searloGetMeta<any>(
    `/serp?${qs({ q: input.query, gl, hl, page, pages: pages > 1 ? pages : undefined, num: Math.min(10, wanted), tbs, aioverview: input.aiOverview === false ? false : undefined })}`,
    ctx,
    60_000,
  );
  if (data?.success === false) throw new Error(`searlo serp: ${str(data?.message) ?? str(data?.code) ?? "失败"}`);
  const out = mapFullSerp(data, wanted);
  const deducted = headerNum(headers, "x-credits-deducted") ?? num(data?.credits);
  return { ...out, ...(deducted !== undefined ? { creditsDeducted: deducted } : {}), ...(warnings.length ? { warnings } : {}) };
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

// ---------- AI answers (GET /search/ai/{engine}, 4-8 credits, 15-60 s, sometimes ~120 s) ----------

/** Per-engine client timeout; engine extra "aiTimeoutSec" = "200" (all) or "chatgpt=200,copilot=200,gemini=150". */
export function searloAiTimeoutMs(platform: string, extra?: Record<string, string>): number {
  let sec = SEARLO_AI_TIMEOUT_SEC[platform] ?? 180;
  const raw = extra?.aiTimeoutSec?.trim();
  if (raw) {
    if (/^\d+$/.test(raw)) sec = Number(raw);
    else {
      for (const part of raw.split(/[,;\s]+/)) {
        const m = /^([a-z_]+)\s*[=:]\s*(\d+)$/i.exec(part);
        if (m && m[1].toLowerCase() === platform) sec = Number(m[2]);
      }
    }
  }
  return Math.max(10, Math.min(600, sec)) * 1000;
}

/** Local AI quota of one key (UTC day). */
export function searloAiQuota(entry: KeyEntry, now = Date.now()): AiKeyQuota {
  const s = getSearloKeyState(entry.key, now);
  return {
    engine: "searlo",
    keyId: entry.id,
    ...(entry.label ? { keyLabel: entry.label } : {}),
    usedToday: s.aiUsed ?? 0,
    dailyLimit: aiLimitOf(entry),
    resetAt: new Date(nextUtcMidnight(now)).toISOString(),
    ...(s.aiCoolUntil ? { cooledUntil: new Date(s.aiCoolUntil).toISOString() } : {}),
  };
}

function aiAvailable(entry: KeyEntry, now = Date.now()): boolean {
  const s = getSearloKeyState(entry.key, now);
  if (s.aiCoolUntil && s.aiCoolUntil > now) return false;
  const limit = aiLimitOf(entry);
  return limit === null || (s.aiUsed ?? 0) < limit;
}

function quotaExhausted(platform: string, entries: KeyEntry[], now = Date.now()): QuotaExhaustedError {
  const quotas = entries.map((e) => searloAiQuota(e, now));
  const resetAt = Math.min(...entries.map((e) => getSearloKeyState(e.key, now).aiCoolUntil ?? nextUtcMidnight(now)), nextUtcMidnight(now));
  const used = quotas.map((q) => `${q.keyLabel ?? q.keyId}: ${q.usedToday}/${q.dailyLimit ?? "∞"}`).join(", ");
  return new QuotaExhaustedError(
    `searlo ${platform}: AI 答案每日额度已用完（${used}），${new Date(resetAt).toISOString()}（00:00 UTC）后恢复`,
    resetAt,
    { quota: quotas },
  );
}

/** Rotates to the next key; never cools the key itself (SERP/maps on the same key keep working). */
class DailyCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DailyCapError";
  }
}

function parseJsonSafe(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseResetAt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string" && v.trim()) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
    if (/^\d+$/.test(v.trim())) return parseResetAt(Number(v));
  }
  return undefined;
}

/** Searlo's undocumented free-account cap: 429 whose body carries used/limit/resetAt (or says "per day"). */
function dailyCapInfo(err: HttpError): { used?: number; limit?: number; resetAt?: number } | null {
  if (err.status !== 429) return null;
  const body = parseJsonSafe(err.body);
  const d = body && typeof body === "object" ? { ...(body.data && typeof body.data === "object" ? body.data : {}), ...body } : {};
  const code = String(d.code ?? d.errorCode ?? "");
  if (/AT_CAPACITY/i.test(code)) return null;
  const hasFields = d.resetAt !== undefined || (d.used !== undefined && d.limit !== undefined);
  if (!hasFields && !/per day|daily|per utc day/i.test(String(d.message ?? err.body))) return null;
  return { used: num(d.used), limit: num(d.limit), resetAt: parseResetAt(d.resetAt) };
}

function isTimeoutLike(err: unknown): boolean {
  const name = (err as any)?.name;
  return name === "TimeoutError" || name === "AbortError" || /timeout|aborted/i.test(String((err as any)?.message ?? ""));
}

interface AiCall {
  data: any;
  headers: Headers;
  entry: KeyEntry;
}

async function callAi(platform: string, input: AiInput, ctx: EngineContext, fresh: boolean): Promise<AiCall> {
  const all = resolveActiveEntries("searlo", ctx);
  const now = Date.now();
  const eligible = all.filter((e) => aiAvailable(e, now));
  if (!eligible.length) throw quotaExhausted(platform, all, now);
  const byKey = new Map(eligible.map((e) => [e.key, e]));
  const timeoutMs = searloAiTimeoutMs(platform, ctx.extra);
  try {
    // Only auth/credit problems and the per-key daily cap rotate keys; 429 AT_CAPACITY / 503 belong to the AI engine.
    return await runWithKeyEntries("searlo", { ...ctx, keys: eligible }, { retryStatuses: [401, 402], shouldRetryError: (e) => e instanceof DailyCapError }, async (slot) => {
      const entry = byKey.get(slot.key!)!;
      // Reserve one answer before sending, so concurrent callers see it.
      const reserved = updateSearloKeyState(entry.key, (s) => {
        const limit = aiLimitOf(entry);
        if ((s.aiCoolUntil ?? 0) > Date.now() || (limit !== null && (s.aiUsed ?? 0) >= limit)) return false;
        s.aiUsed = (s.aiUsed ?? 0) + 1;
        return true;
      });
      if (!reserved) throw new DailyCapError(`${slot.label}: AI 每日额度已用完`);
      const refund = () => updateSearloKeyState(entry.key, (s) => void (s.aiUsed = Math.max(0, (s.aiUsed ?? 0) - 1)));
      const started = Date.now();
      try {
        const res = await httpJsonWithMeta<any>(
          `${baseUrl(slot.baseUrl)}/search/ai/${encodeURIComponent(platform)}?${qs({ q: input.query, gl: input.gl, hl: input.hl, cache: fresh ? "false" : undefined })}`,
          { headers: { "x-api-key": slot.key! } },
          { signal: ctx.signal, timeoutMs, proxyUrl: slot.proxyUrl },
        );
        recordHeaderBalance(entry.key, res.headers);
        return { data: res.data, headers: res.headers, entry };
      } catch (err) {
        if (err instanceof HttpError) {
          const dc = dailyCapInfo(err);
          if (dc) {
            // Not charged. Sync the counter to the cap and cool this key (AI only) until the reset.
            const resetAt = dc.resetAt && dc.resetAt > Date.now() ? dc.resetAt : nextUtcMidnight();
            updateSearloKeyState(entry.key, (s) => {
              s.aiUsed = dc.limit ?? dc.used ?? aiLimitOf(entry) ?? DEFAULT_AI_DAILY_LIMIT;
              s.aiCoolUntil = resetAt;
            });
            throw new DailyCapError(`${slot.label}: Searlo 每日 AI 次数已满 (${dc.used ?? "?"}/${dc.limit ?? "?"})，${new Date(resetAt).toISOString()} 重置`);
          }
          refund(); // failed calls are refunded upstream (400 / 403 / 429 AT_CAPACITY / 503 ...)
          if (err.status === 403 && /FEATURE_NOT_AVAILABLE/i.test(err.body)) {
            throw new Error(`searlo ${platform}: 403 FEATURE_NOT_AVAILABLE（Searlo 已关闭此 AI 引擎，不计费，不冷却 Key）`);
          }
          throw err;
        }
        const timedOut = Boolean(ctx.signal?.aborted) || isTimeoutLike(err);
        if (timedOut || Date.now() - started > 5_000) {
          // Searlo keeps generating after a client-side timeout and still bills the answer:
          // keep it counted, never retry or fail over (that would pay twice).
          const secs = Math.round((Date.now() - started) / 1000);
          throw new NoFailoverError(
            `searlo ${platform}: ${timedOut ? `客户端超时/取消（${secs}s）` : `连接中断（${secs}s）`}，Searlo 可能仍在生成并已计费，未重试也未切换引擎`,
            { maybeCharged: true, quota: searloAiQuota(entry) },
          );
        }
        refund();
        throw err;
      }
    });
  } catch (err) {
    if (err instanceof KeyPoolExhaustedError && !(err instanceof QuotaExhaustedError)) {
      const later = Date.now();
      if (all.every((e) => !aiAvailable(e, later))) throw quotaExhausted(platform, all, later);
    }
    throw err;
  }
}

const NUMBER_WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

/**
 * Conservative "answer was cut short" check. Returns a reason or null.
 * Searlo can report complete=true for a truncated ChatGPT answer (e.g. "five companies", two listed, ends with "Searching the web").
 */
export function detectTruncation(text: string, upstreamComplete?: unknown): string | null {
  if (upstreamComplete === false) return "Searlo 返回 complete=false（截止时仍在生成）";
  const t = (text ?? "").replace(/\s+$/, "");
  if (!t) return null;
  const lines = t.split("\n");
  const lastRaw = lines[lines.length - 1];
  const last = lastRaw.trim();
  if (/^searching(\s+the\s+web)?\s*(\.{3}|…)?$/i.test(last) || /searching the web\s*(\.{3}|…)?$/i.test(last)) return '答案以 "Searching the web" 结尾';
  const stated = /\b(?:here are|there are|these|the following|top)\s+(?:the\s+)?(?:top\s+)?(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d{1,2})\b/i.exec(t);
  if (stated) {
    const n = NUMBER_WORDS[stated[1].toLowerCase()] ?? Number(stated[1]);
    const items = lines.filter((l) => /^\s?(?:[-*+•]|\d{1,2}[.)])\s+\S/.test(l) || /^#{1,4}\s*\d{1,2}[.)]\s+\S/.test(l)).length;
    if (n >= 3 && n <= 20 && items >= 1 && items < n - 1) return `答案称有 ${n} 项，但只列出 ${items} 项`;
  }
  const structural = /^\s*(?:[-*+•]|\d{1,2}[.)])\s|^#{1,6}\s|^\||^```|^>/.test(lastRaw);
  if (!structural) {
    if (/[:,;]$/.test(last)) return `答案在句中结束（以 "${last.slice(-1)}" 结尾）`;
    if (/\p{L}$/u.test(last) && last.split(/\s+/).length >= 6 && !/https?:\/\/\S+$/.test(last)) return "答案在句中结束（无句末标点）";
  }
  return null;
}

function toAiOutcome(call: AiCall, platform: string): AiOutcome {
  const data = call.data;
  const answer = str(data?.answer) ?? "";
  const answerMarkdown = str(data?.answerMarkdown) ?? answer;
  if (data?.success === false || (!answer && !answerMarkdown)) {
    throw new Error(`searlo ${platform}: ${str(data?.message) ?? str(data?.errorCode) ?? "未返回答案"}`);
  }
  const citations: AiCitation[] = [];
  const seen = new Set<string>();
  for (const c of Array.isArray(data?.citations) ? data.citations : []) {
    const url = str(c?.url); // kept exactly as sent (utm_source etc. survive)
    if (!url || seen.has(url)) continue;
    seen.add(url);
    citations.push({
      url,
      ...(str(c.title) ? { title: str(c.title) } : {}),
      ...(str(c.domain) ? { domain: str(c.domain) } : {}),
      ...(str(c.snippet) ? { snippet: str(c.snippet) } : {}),
      ...(str(c.date) ? { date: str(c.date) } : {}),
    });
  }
  const reason = detectTruncation(answerMarkdown || answer, data?.complete);
  const xCache = call.headers?.get?.("x-cache");
  const coalesced = call.headers?.get?.("x-ai-coalesced");
  const deducted = headerNum(call.headers, "x-credits-deducted") ?? num(data?.credits);
  const complete = reason ? false : typeof data?.complete === "boolean" ? data.complete : undefined;
  return {
    answer: answer || answerMarkdown,
    answerMarkdown,
    citations,
    platform,
    model: str(data?.model) ?? "",
    ...(complete !== undefined ? { complete } : {}),
    ...(reason ? { truncated: true, truncatedReason: reason } : {}),
    ...(Array.isArray(data?.related) ? { related: data.related.filter((r: unknown) => typeof r === "string") } : {}),
    ...(Array.isArray(data?.sources) ? { sources: data.sources.filter((r: unknown) => typeof r === "string") } : {}),
    ...(typeof data?.cached === "boolean" ? { cached: data.cached } : xCache ? { cached: /hit/i.test(xCache) } : {}),
    ...(coalesced ? { upstreamCoalesced: /^(1|true|yes)$/i.test(coalesced.trim()) } : {}),
    ...(deducted !== undefined ? { creditsDeducted: deducted } : {}),
    ...(data?.threadUrl !== undefined ? { threadUrl: str(data.threadUrl) ?? null } : {}),
    ...(str(data?.fetchedAt) ? { fetchedAt: str(data.fetchedAt) } : {}),
    quota: searloAiQuota(call.entry),
  };
}

async function aiAnswer(input: AiInput, ctx: EngineContext): Promise<AiOutcome> {
  requireKey(ctx);
  const platform = input.platform.toLowerCase();
  if (SEARLO_UNAVAILABLE_AI_PLATFORMS.includes(platform)) {
    throw new Error(`searlo: 不支持的 AI 平台 ${platform}（Searlo 已关闭 perplexity / aimode / grok：403 FEATURE_NOT_AVAILABLE）`);
  }
  if (!SEARLO_AI_PLATFORMS.includes(platform)) throw new Error(`searlo: 不支持的 AI 平台 ${platform}`);
  const first = toAiOutcome(await callAi(platform, input, ctx, input.fresh === true), platform);
  if (!first.truncated || !input.retryIncomplete) return first;
  // Opt-in: one fresh retry (counts quota, billed again). Keep the first answer if the retry fails.
  let second: AiOutcome;
  try {
    second = toAiOutcome(await callAi(platform, input, ctx, true), platform);
  } catch (err) {
    return { ...first, retried: true, truncatedReason: `${first.truncatedReason}；重试失败: ${(err as Error).message}` };
  }
  if (!second.truncated) return { ...second, retried: true };
  const best = second.answerMarkdown.length >= first.answerMarkdown.length ? second : first;
  return { ...best, retried: true, quota: second.quota };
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

// ---------- Balance (X-Credits-Remaining from the latest call, else GET /credit/balance, free) ----------

const HEADER_BALANCE_MAX_AGE_MS = 24 * 3600_000;

function headerBalance(entry: KeyEntry, now = Date.now()): KeyBalance | undefined {
  const b = getSearloKeyState(entry.key, now).balance;
  if (!b) return undefined;
  return {
    remaining: b.remaining,
    unit: "credits",
    label: `剩 ${b.remaining.toLocaleString()} credits（响应头 X-Credits-Remaining${b.deducted !== undefined ? `，上次扣 ${b.deducted}` : ""}）`,
    checkedAt: new Date(b.at).toISOString(),
    ok: b.remaining > 0,
    ...(b.remaining <= 0 ? { error: "余额为 0" } : {}),
  };
}

async function checkKeyBalance(entry: KeyEntry, ctx: EngineContext): Promise<KeyBalance> {
  // /credit/balance lags (~24 credits seen); the headers of the latest paid call are exact.
  const fromHeaders = headerBalance(entry);
  if (fromHeaders && Date.now() - Date.parse(fromHeaders.checkedAt) < HEADER_BALANCE_MAX_AGE_MS) return fromHeaders;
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

function keyInfo(entry: KeyEntry): { balance?: KeyBalance; aiQuota?: AiKeyQuota } {
  const hb = headerBalance(entry);
  const newer = hb && (!entry.balance?.checkedAt || Date.parse(hb.checkedAt) > Date.parse(entry.balance.checkedAt));
  return { ...(newer ? { balance: hb } : {}), aiQuota: searloAiQuota(entry) };
}

function estimateCost(kind: Capability, input: AnyInput): number {
  if (kind === "ai") return AI_COST[((input as AiInput).platform || "").toLowerCase()] ?? 8;
  if (kind === "email") return 5;
  if (kind === "serp") {
    const s = input as SerpInput;
    const n = cap(s.num, 10, 100);
    if (s.rich) return 3 * Math.min(10, Math.ceil(n / 10));
    if (n <= 10) return 1;
    if (n > 90) return 10;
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
    extraFields: [
      { key: "proxyUrl", label: "默认出口代理 (可选)" },
      { key: "aiTimeoutSec", label: "AI 超时秒数 (可选，默认 chatgpt/copilot 180、gemini 150；可写 200 或 chatgpt=200,gemini=150)" },
    ],
    notes:
      "Google Maps 本地商家（1 credit）、AI 答案 ChatGPT/Copilot（8 credits）/Gemini（4 credits，约 15-120s；未充值账户每 UTC 日共 20 次，按 Key 本地计数，可在 Key 上设 aiDailyLimit，0=不限）、邮箱验证（5 credits，unknown 不计费），也可做 Search/SERP（/search/web 1 credit，11-100 条 10 credits；rich=true 走 /serp 完整结果页 3 credits/页）。location 只支持国家，城市级请求会跳过 Searlo。perplexity / aimode / grok 已被 Searlo 关闭。注册送 3000 credits，一次性充值，余额优先取响应头 X-Credits-Remaining。",
    defaultEnabled: true,
    aiPlatforms: SEARLO_AI_PLATFORMS,
  },
  supportsSearchTime: (input) => input.timeRange !== undefined,
  serpIneligible,
  keyInfo,
  estimateCost,
  search,
  serp,
  maps,
  aiAnswer,
  verifyEmail,
  checkKeyBalance,
};
