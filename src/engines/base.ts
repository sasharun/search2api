import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import type { EngineContext, KeyEntry } from "../types.js";
import { VERSION } from "../version.js";

export const USER_AGENT = `search2api/${VERSION}`;

export class NeedsKeyError extends Error {
  constructor(engineId: string, signupUrl: string) {
    super(`${engineId}: 未配置可用 API Key — 获取地址: ${signupUrl}`);
    this.name = "NeedsKeyError";
  }
}

/** URL-specific extraction failure (e.g., target blocked / empty page): failover without cooling the whole engine. */
export class TargetFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetFetchError";
  }
}

/** Raised when all keys in a pool are cooled or failed with retryable auth/quota/rate-limit errors. */
export class KeyPoolExhaustedError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
    public readonly retryAt?: number,
    /** Extra machine-readable fields surfaced in router errors (e.g. quotaExhausted, resetAt). */
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "KeyPoolExhaustedError";
  }
}

/**
 * A provider's local quota is used up (e.g. Searlo's 20 AI answers per UTC day). Nothing was sent
 * upstream; the router falls through to the next engine but does not cool this one, so the next
 * request gets the same precise error (with resetAt) instead of a generic "cooling" message.
 */
export class QuotaExhaustedError extends KeyPoolExhaustedError {
  constructor(message: string, retryAt: number, details?: Record<string, unknown>) {
    super(message, 429, retryAt, { quotaExhausted: true, resetAt: new Date(retryAt).toISOString(), ...details });
    this.name = "QuotaExhaustedError";
  }
}

/**
 * The request may already have been accepted and billed upstream (client-side timeout / cancel on a
 * long-running paid call): the router must not retry it or fail over to another engine.
 */
export class NoFailoverError extends Error {
  readonly noFailover = true;
  constructor(
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "NoFailoverError";
  }
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
    public readonly url: string,
    public readonly retryAfter?: string | null,
    public readonly headers?: Headers,
  ) {
    let host = url;
    try {
      host = new URL(url).host;
    } catch {
      /* keep raw url */
    }
    super(`HTTP ${status} from ${host}: ${body.slice(0, 200)}`);
    this.name = "HttpError";
  }
}

export interface HttpOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  proxyUrl?: string;
}

const MAX_PROXY_AGENTS = 64;
const proxyAgents = new Map<string, ProxyAgent>();

export function parseRetryAfterMs(retryAfter?: string | null, now = Date.now()): number | undefined {
  const raw = retryAfter?.trim();
  if (!raw) return undefined;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000;
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - now);
  return undefined;
}

export function validateProxyUrl(proxyUrl?: string): string | undefined {
  const clean = proxyUrl?.trim();
  if (!clean) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error(`无效的代理地址: ${clean}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`暂仅支持 http:// 或 https:// 代理协议，收到: ${parsed.protocol}`);
  }
  return clean;
}

export const proxiedFetch = (url: string | URL, init: any): Promise<Response> =>
  undiciFetch(url, init) as unknown as Promise<Response>;

export function getProxyDispatcher(proxyUrl?: string): ProxyAgent | undefined {
  const clean = validateProxyUrl(proxyUrl);
  if (!clean) return undefined;
  let agent = proxyAgents.get(clean);
  if (agent) {
    proxyAgents.delete(clean);
    proxyAgents.set(clean, agent);
    return agent;
  }
  if (proxyAgents.size >= MAX_PROXY_AGENTS) {
    const oldestKey = proxyAgents.keys().next().value;
    if (oldestKey) {
      const oldest = proxyAgents.get(oldestKey);
      proxyAgents.delete(oldestKey);
      oldest?.close().catch(() => {});
    }
  }
  agent = new ProxyAgent(clean);
  proxyAgents.set(clean, agent);
  return agent;
}

export async function httpText(url: string, init: RequestInit = {}, opts: HttpOptions = {}): Promise<string> {
  return (await httpRaw(url, init, opts)).body;
}

/** Like httpText but also returns the response headers and status (e.g. credit headers). */
export async function httpRaw(url: string, init: RequestInit = {}, opts: HttpOptions = {}): Promise<{ body: string; headers: Headers; status: number }> {
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 20_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const headers: Record<string, string> = {
    "user-agent": USER_AGENT,
    ...Object.fromEntries(new Headers(init.headers ?? undefined)),
  };
  const dispatcher = getProxyDispatcher(opts.proxyUrl);
  const fetchInit: RequestInit & { dispatcher?: unknown } = { ...init, signal, headers };
  if (dispatcher) fetchInit.dispatcher = dispatcher;
  // Node's bundled fetch rejects dispatchers from the npm undici package ("invalid onRequestStart method"),
  // so proxied requests must go through undici's own fetch.
  const res = dispatcher ? ((await undiciFetch(url, fetchInit as any)) as unknown as Response) : await fetch(url, fetchInit);
  const body = await res.text();
  if (!res.ok) throw new HttpError(res.status, body, url, res.headers.get("retry-after"), res.headers);
  return { body, headers: res.headers, status: res.status };
}

export async function httpJson<T = unknown>(url: string, init: RequestInit = {}, opts: HttpOptions = {}): Promise<T> {
  return (await httpJsonWithMeta<T>(url, init, opts)).data;
}

/** JSON request that also returns the response headers (credit / cache / engine headers). */
export async function httpJsonWithMeta<T = unknown>(url: string, init: RequestInit = {}, opts: HttpOptions = {}): Promise<{ data: T; headers: Headers }> {
  const { body: text, headers } = await httpRaw(
    url,
    { ...init, headers: { accept: "application/json", ...Object.fromEntries(new Headers(init.headers ?? undefined)) } },
    opts,
  );
  try {
    return { data: JSON.parse(text) as T, headers };
  } catch {
    throw new Error(`Invalid response from ${safeHost(url)} (not JSON): ${text.slice(0, 120)}`);
  }
}

export function bearer(key?: string): Record<string, string> {
  return key ? { authorization: `Bearer ${key}` } : {};
}

export function splitKeys(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface KeyRuntimeState {
  cooledUntil: number;
  reason?: string;
  lastUsedAt?: number;
  lastOkAt?: number;
  failCount: number;
}

const keyRuntime = new Map<string, KeyRuntimeState>();

function keyTag(engineId: string, key: string): string {
  return `${engineId}:${createHash("sha256").update(key).digest("hex").slice(0, 10)}`;
}


// ---- Per-key load balancing (token bucket + least in-flight + LRU) ----
// Default per-key request rate (requests/second) from each platform's published limits.
// Override with env S2A_KEY_RPS_<ENGINE> (e.g. S2A_KEY_RPS_KEENABLE=8). Unknown engines: no bucket, still balanced.
const DEFAULT_KEY_RPS: Record<string, number> = {
  keenable: 10, // 10 RPS per organization
  serper: 5, // 5 QPS per key (account rate limit)
  parallel: 10, // 600 req/min
  octen: 10, // free tier 10 QPS
  exa: 10, // 10 QPS
  jina: 100 / 60, // s.jina.ai 100 RPM per free key (r.jina.ai is 500 RPM; use the stricter one)
  tavily: 100 / 60, // 100 RPM
  firecrawl: 10 / 60, // free 10 RPM
};

function keyRpsFor(engineId: string): number | undefined {
  const env = process.env[`S2A_KEY_RPS_${engineId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`];
  if (env !== undefined && env.trim() !== "") {
    const v = Number(env);
    if (Number.isFinite(v) && v > 0) return v;
    return undefined; // 0 / invalid -> disable bucket
  }
  return DEFAULT_KEY_RPS[engineId];
}

interface KeyBucket { tokens: number; at: number; inFlight: number; }
const keyBuckets = new Map<string, KeyBucket>();
let rrSeq = 0;
const keyLastPick = new Map<string, number>();

function bucketOf(tag: string, rps: number | undefined): KeyBucket {
  let b = keyBuckets.get(tag);
  const now = Date.now();
  const capacity = rps ? Math.max(1, rps) : Infinity;
  if (!b) {
    b = { tokens: capacity, at: now, inFlight: 0 };
    keyBuckets.set(tag, b);
  } else if (rps) {
    b.tokens = Math.min(capacity, b.tokens + ((now - b.at) / 1000) * rps);
    b.at = now;
  }
  return b;
}

/** ms until this key has a token (0 = available now). */
function msUntilToken(tag: string, rps: number | undefined): number {
  if (!rps) return 0;
  const b = bucketOf(tag, rps);
  return b.tokens >= 1 ? 0 : Math.ceil(((1 - b.tokens) / rps) * 1000);
}

/** Order keys: available token first, then fewest in-flight, then least recently picked (round-robin). */
function orderForBalance(engineId: string, tags: (string | null)[]): number[] {
  const rps = keyRpsFor(engineId);
  return tags
    .map((tag, i) => ({
      i,
      wait: tag ? msUntilToken(tag, rps) : Number.MAX_SAFE_INTEGER,
      inFlight: tag ? bucketOf(tag, rps).inFlight : Number.MAX_SAFE_INTEGER,
      last: tag ? keyLastPick.get(tag) ?? 0 : Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => a.wait - b.wait || a.inFlight - b.inFlight || a.last - b.last || a.i - b.i)
    .map((x) => x.i);
}

const MAX_TOKEN_WAIT_MS = Number(process.env.S2A_KEY_MAX_WAIT_MS ?? 3000);

/** Reserve a token + in-flight slot synchronously (so concurrent callers see it), return ms to wait. */
function reserveKey(engineId: string, tag: string): number {
  const rps = keyRpsFor(engineId);
  const wait = msUntilToken(tag, rps);
  const b = bucketOf(tag, rps);
  if (rps) b.tokens = Math.max(b.tokens - 1, -rps); // allow slight debt
  b.inFlight += 1;
  keyLastPick.set(tag, ++rrSeq);
  return wait > 0 && wait <= MAX_TOKEN_WAIT_MS ? wait : 0;
}

function releaseKey(tag: string): void {
  const b = keyBuckets.get(tag);
  if (b) b.inFlight = Math.max(0, b.inFlight - 1);
}

export function getKeyLoad(engineId: string, key: string): { inFlight: number; tokens: number | null; rps: number | null } {
  const tag = keyTag(engineId, key);
  const rps = keyRpsFor(engineId);
  const b = bucketOf(tag, rps);
  return { inFlight: b.inFlight, tokens: rps ? Math.round(b.tokens * 100) / 100 : null, rps: rps ?? null };
}


// ---- Sticky key scope: one logical request (e.g. paginated SERP num=100) stays on one key/egress ----
const stickyScope = new AsyncLocalStorage<Map<string, string>>();

/** Run fn so every runWithKeyEntries call inside it reuses the same key per engine (falls over only on failure). */
export function withStickyKey<T>(fn: () => Promise<T>): Promise<T> {
  if (stickyScope.getStore()) return fn();
  return stickyScope.run(new Map(), fn);
}

export function getKeyRuntime(engineId: string, key: string): KeyRuntimeState {
  const tag = keyTag(engineId, key);
  const st = keyRuntime.get(tag);
  if (!st) return { cooledUntil: 0, failCount: 0 };
  if (st.cooledUntil <= Date.now()) {
    return { ...st, cooledUntil: 0 };
  }
  return st;
}

export function clearKeyCooldown(engineId: string, key: string): void {
  keyRuntime.delete(keyTag(engineId, key));
}

function keyCooldownMs(status: number, retryAfter?: string | null): number {
  if (status === 429) {
    return parseRetryAfterMs(retryAfter) ?? 180_000;
  }
  if ([401, 402, 403, 432, 433].includes(status)) return 1_800_000;
  return 60_000;
}

export interface ResolvedKeySlot {
  label: string;
  key?: string;
  proxyUrl?: string;
  baseUrl?: string;
  tag: string | null;
}

export interface KeyPoolOptions {
  retryStatuses?: number[];
  allowKeylessFallback?: boolean;
  shouldRetryError?: (err: unknown) => boolean;
}

export function resolveActiveEntries(engineId: string, ctx: EngineContext): KeyEntry[] {
  if (Array.isArray(ctx.keys) && ctx.keys.length > 0) {
    return ctx.keys.filter((k) => k.enabled && k.key.trim());
  }
  return splitKeys(ctx.apiKey).map((key, idx) => ({
    id: `k_${idx + 1}`,
    label: `Key #${idx + 1}`,
    key,
    enabled: true,
    proxyUrl: ctx.extra?.proxyUrl,
    baseUrl: ctx.extra?.baseUrl,
  }));
}

/**
 * Balance across enabled KeyEntry pool (per-key token bucket from platform rate limits,
 * then fewest in-flight, then round-robin), strictly skipping cooled keys until expiry.
 * When all keys are cooled, falls back to keyless if allowed, otherwise throws KeyPoolExhaustedError.
 */
export async function runWithKeyEntries<T>(
  engineId: string,
  ctx: EngineContext,
  opts: KeyPoolOptions,
  fn: (slot: ResolvedKeySlot) => Promise<T>,
): Promise<T> {
  const entries = resolveActiveEntries(engineId, ctx);
  const now = Date.now();
  const retryStatuses = opts.retryStatuses ?? [401, 402, 403, 429, 432, 433];

  const mapped = entries.map((entry, idx) => {
    const tag = keyTag(engineId, entry.key);
    const st = keyRuntime.get(tag);
    return {
      slot: {
        label: entry.label || `Key #${idx + 1}`,
        key: entry.key,
        proxyUrl: entry.proxyUrl || ctx.extra?.proxyUrl,
        baseUrl: entry.baseUrl || ctx.extra?.baseUrl,
        tag,
      } as ResolvedKeySlot,
      until: st?.cooledUntil ?? 0,
      reason: st?.reason,
    };
  });

  const active = mapped.filter((m) => m.until <= now);
  const cooled = mapped.filter((m) => m.until > now).sort((a, b) => a.until - b.until);
  const balanced = orderForBalance(engineId, active.map((m) => m.slot.tag));
  const ordered = balanced.map((i) => active[i].slot);
  const sticky = stickyScope.getStore();
  const pinned = sticky?.get(engineId);
  if (pinned) {
    const at = ordered.findIndex((sl) => sl.tag === pinned);
    if (at > 0) ordered.unshift(...ordered.splice(at, 1));
  }

  if (opts.allowKeylessFallback) {
    ordered.push({
      label: "免 Key",
      key: undefined,
      proxyUrl: ctx.extra?.proxyUrl,
      baseUrl: ctx.extra?.baseUrl,
      tag: null,
    });
  }

  if (ordered.length === 0) {
    if (cooled.length > 0) {
      const earliest = cooled[0].until;
      const waitSec = Math.max(1, Math.ceil((earliest - now) / 1000));
      throw new KeyPoolExhaustedError(
        `${engineId}: 全部 ${cooled.length} 把 Key 冷却中（最早 ${waitSec}s 后恢复）`,
        429,
        earliest,
      );
    }
    return fn({
      label: "免 Key",
      key: undefined,
      proxyUrl: ctx.extra?.proxyUrl,
      baseUrl: ctx.extra?.baseUrl,
      tag: null,
    });
  }

  const failures: string[] = [];
  let lastStatus: number | undefined;
  let earliestRetryAt: number | undefined = cooled[0]?.until;

  for (const slot of ordered) {
    const prev = slot.tag ? keyRuntime.get(slot.tag) : undefined;
    if (slot.tag) {
      keyRuntime.set(slot.tag, {
        cooledUntil: prev?.cooledUntil ?? 0,
        reason: prev?.reason,
        lastUsedAt: Date.now(),
        lastOkAt: prev?.lastOkAt,
        failCount: prev?.failCount ?? 0,
      });
    }
    if (slot.tag) {
      const w = reserveKey(engineId, slot.tag);
      if (w > 0) await new Promise((r) => setTimeout(r, w));
    }
    try {
      const res = await fn(slot);
      if (slot.tag) {
        const cur = keyRuntime.get(slot.tag);
        keyRuntime.set(slot.tag, {
          cooledUntil: 0,
          reason: undefined,
          lastUsedAt: cur?.lastUsedAt ?? Date.now(),
          lastOkAt: Date.now(),
          failCount: 0,
        });
      }
      if (slot.tag) releaseKey(slot.tag);
      if (sticky && slot.tag) sticky.set(engineId, slot.tag);
      return res;
    } catch (err) {
      if (slot.tag) releaseKey(slot.tag);
      if (err instanceof TargetFetchError) throw err;
      const isRetryableHttp = err instanceof HttpError && retryStatuses.includes(err.status);
      const customRetry = opts.shouldRetryError ? opts.shouldRetryError(err) : false;
      if (slot.key !== undefined && (isRetryableHttp || customRetry)) {
        if (slot.tag && err instanceof HttpError) {
          const until = Date.now() + keyCooldownMs(err.status, err.retryAfter);
          lastStatus = err.status;
          if (!earliestRetryAt || until < earliestRetryAt) earliestRetryAt = until;
          const cur = keyRuntime.get(slot.tag);
          keyRuntime.set(slot.tag, {
            cooledUntil: until,
            reason: `HTTP ${err.status}`,
            lastUsedAt: cur?.lastUsedAt ?? Date.now(),
            lastOkAt: cur?.lastOkAt,
            failCount: (cur?.failCount ?? 0) + 1,
          });
        }
        failures.push(`${slot.label}: ${err instanceof HttpError ? `HTTP ${err.status}` : String(err)}`);
        continue;
      }
      throw err;
    }
  }
  throw new KeyPoolExhaustedError(
    `${engineId}: 所有可用 Key 均失败 (${failures.join("; ")})`,
    lastStatus,
    earliestRetryAt,
  );
}

export async function runWithKeyPool<T>(
  engineId: string,
  rawKeys: string | undefined,
  opts: KeyPoolOptions,
  fn: (key: string | undefined) => Promise<T>,
): Promise<T> {
  return runWithKeyEntries(engineId, { apiKey: rawKeys }, opts, (slot) => fn(slot.key));
}

export function cap(n: number | undefined, fallback = 8, max = 20): number {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.round(n) : fallback;
  return Math.min(Math.max(v, 1), Math.max(Math.round(max), 1));
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function optionalCap(n: number | undefined): number | undefined {
  return n === undefined ? undefined : cap(n);
}

/**
 * Dedupe key for a URL (not the URL returned to callers). Inspired by
 * wigolo canonical-url / yoits9090/alexandria: ignores fragment, tracking params
 * (utm_*, fbclid, gclid, ...), `www.`, default ports, http-vs-https, trailing slash and
 * query-param order. Other params are kept since they may identify different pages.
 */
export function normalizeUrlKey(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return raw;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const port = u.port && u.port !== "80" && u.port !== "443" ? ":" + u.port : "";
  const tracking = /^(utm_.*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref_src|_hsenc|_hsmi|yclid|srsltid)$/i;
  const params = [...u.searchParams.entries()].filter(([k]) => !tracking.test(k));
  params.sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1));
  const q = params.length ? "?" + params.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&") : "";
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
  return host + port + path + q;
}

/**
 * Collect up to `targetNum` (1..100) SERP organic items across multiple pages,
 * deduplicating by URL and re-indexing global `position` starting from 1.
 * For `targetNum <= 10`, fetches strictly 1 page to avoid extra credit spend;
 * for `targetNum > 10`, paginates up to `maxPages` until `targetNum` items are collected
 * or a page returns no new unique URLs. If a later page fails after page 1 succeeded,
 * returns the already-collected results gracefully instead of discarding paid work.
 */
export async function collectPaginatedSerp(
  targetNum: number,
  startPage: number,
  fetchPage: (page: number) => Promise<{ organic: { position?: number; title: string; url: string; snippet?: string; displayedUrl?: string; date?: string }[]; totalResults?: number | null }>,
  opts: { perPage?: number; maxHardPages?: number } = {},
): Promise<{ organic: { position: number; title: string; url: string; snippet?: string; displayedUrl?: string; date?: string }[]; totalResults: number | null; pagesFetched: number }> {
  if (!stickyScope.getStore()) return withStickyKey(() => collectPaginatedSerp(targetNum, startPage, fetchPage, opts));
  const wanted = Math.min(Math.max(Math.round(targetNum || 10), 1), 100);
  const perPage = opts.perPage ?? 10;
  const maxHardPages = opts.maxHardPages ?? 12;
  const maxPages =
    wanted <= perPage
      ? 1
      : Math.min(maxHardPages, Math.ceil(wanted / Math.max(1, perPage - 2)));

  const seen = new Set<string>();
  const combined: { position: number; title: string; url: string; snippet?: string; displayedUrl?: string; date?: string }[] = [];
  let totalResults: number | null = null;
  let pagesFetched = 0;

  for (let offset = 0; offset < maxPages; offset++) {
    const page = startPage + offset;
    let res: { organic: { position?: number; title: string; url: string; snippet?: string; displayedUrl?: string; date?: string }[]; totalResults?: number | null };
    try {
      res = await fetchPage(page);
    } catch (err) {
      if (combined.length > 0) break;
      throw err;
    }
    pagesFetched++;
    if (totalResults === null && typeof res.totalResults === "number" && Number.isFinite(res.totalResults)) {
      totalResults = res.totalResults;
    }
    let added = 0;
    for (const item of res.organic || []) {
      const url = (item.url || "").trim();
      if (!url) continue;
      const key = normalizeUrlKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({
        position: combined.length + 1,
        title: item.title || url,
        url,
        snippet: item.snippet,
        displayedUrl: item.displayedUrl,
        date: item.date,
      });
      added++;
      if (combined.length >= wanted) break;
    }
    if (combined.length >= wanted || added === 0) break;
  }

  return { organic: combined, totalResults, pagesFetched };
}
