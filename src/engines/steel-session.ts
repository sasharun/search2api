import type { EngineContext, KeyEntry } from "../types.js";
import { HttpError, httpRaw, resolveActiveEntries, TargetFetchError, type ResolvedKeySlot } from "./base.js";

/**
 * Shared Steel plumbing: REST calls with Steel's error codes mapped onto search2api's key-pool
 * semantics, a per-key concurrency gate, and full browser sessions (create -> CDP -> always release).
 *
 * Launch (free) plan facts (docs + the user's field notes, 2026-12-18): one-time $30 credits,
 * $0.10 per browser hour billed per second, /scrape $5 per 1,000 calls on top, 10 concurrent sessions
 * (only 9 of 10 started in practice, so search2api caps itself at 8), sessions up to 15 minutes,
 * quick actions 20 per minute per client IP. Steel proxies (useProxy), CAPTCHA solving and the
 * Stealth browser need a one-time $10 deposit; without it Steel answers 403 deposit_required.
 * Your own proxyUrl on a session is free.
 */

export const STEEL_SIGNUP = "https://app.steel.dev/settings/api-keys";
export const STEEL_BASE = "https://api.steel.dev";
/** Launch-plan rates in USD, used only for local estimates (Steel's quick actions report no cost). */
export const STEEL_RATES = { browserHour: 0.1, scrapeCall: 0.005 } as const;
export const STEEL_DEFAULT_MAX_CONCURRENT = 8;

/**
 * A request Steel refuses for this request or this account's plan (deposit_required, stealth_browser_locked,
 * invalid_request, a bad proxyUrl, ...). Not retried on another key and never cools the key or the route:
 * the same request fails the same way everywhere, and other requests on the key still work.
 */
export class SteelRequestError extends TargetFetchError {
  constructor(
    message: string,
    public readonly details: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SteelRequestError";
  }
}

const REQUEST_CODES = new Set([
  "deposit_required",
  "stealth_browser_locked",
  "invalid_request",
  "invalid_proxy_config",
  "invalid_proxy_url",
  "plan_feature_unavailable",
  "session_timeout_exceeded",
]);

const CODE_HINT: Record<string, string> = {
  deposit_required:
    "Steel 免费 Launch 账户未验证：Steel 代理 (useProxy) / 验证码求解 / Stealth 需要一次性充值 $10 才能用。去掉 useProxy，或改用自己的 proxyUrl（免费）。",
  stealth_browser_locked: "Steel Stealth 浏览器需要已验证账户（一次性充值 $10）。",
  invalid_proxy_url: "proxyUrl 无效，格式应为 http(s)://user:pass@host:port 或 socks5://...",
  invalid_proxy_config: "代理配置无效。",
};

function parseSteelBody(body: string): { code?: string; message?: string; retryAfterSeconds?: number } {
  try {
    const j = JSON.parse(body);
    if (j && typeof j === "object") {
      return {
        code: typeof j.code === "string" ? j.code : undefined,
        message: typeof j.message === "string" ? j.message : undefined,
        retryAfterSeconds: typeof j.retryAfterSeconds === "number" ? j.retryAfterSeconds : undefined,
      };
    }
  } catch {
    /* not JSON */
  }
  return {};
}

/** Map a Steel HttpError onto search2api semantics; returns the error to throw. */
export function mapSteelError(err: unknown): unknown {
  if (!(err instanceof HttpError)) return err;
  const { code, message, retryAfterSeconds } = parseSteelBody(err.body);
  if ((code && REQUEST_CODES.has(code)) || err.status === 400 || err.status === 422) {
    const hint = (code && CODE_HINT[code]) || "";
    const text = `steel: ${code ?? `HTTP ${err.status}`} — ${hint || message || err.body.slice(0, 200)}`;
    return new SteelRequestError(text, { steelCode: code ?? null, status: err.status, retryable: false, ...(message ? { steelMessage: message.slice(0, 300) } : {}) });
  }
  if (err.status === 429) {
    // rate_limited carries retryAfterSeconds; concurrency_limit_reached usually not — cool briefly, not 3 min.
    const retryAfter = retryAfterSeconds !== undefined ? String(retryAfterSeconds) : err.retryAfter || (code === "concurrency_limit_reached" ? "15" : null);
    return new HttpError(err.status, err.body, err.url, retryAfter, err.headers);
  }
  return err;
}

export async function steelRequest<T = any>(
  slot: ResolvedKeySlot,
  method: "GET" | "POST",
  path: string,
  body: unknown,
  opts: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ data: T; ms: number }> {
  const base = (slot.baseUrl?.trim() || STEEL_BASE).replace(/\/+$/, "");
  const at = Date.now();
  try {
    const res = await httpRaw(
      `${base}${path}`,
      {
        method,
        headers: { accept: "application/json", "steel-api-key": slot.key ?? "", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 60_000, proxyUrl: slot.proxyUrl },
    );
    let data: T;
    try {
      data = (res.body ? JSON.parse(res.body) : {}) as T;
    } catch {
      throw new Error(`steel: 响应不是 JSON: ${res.body.slice(0, 120)}`);
    }
    return { data, ms: Date.now() - at };
  } catch (err) {
    throw mapSteelError(err);
  }
}

// ---- Per-key concurrency gate (Launch allows 10 sessions; quick actions count too) ----
const gates = new Map<string, { active: number; queue: (() => void)[] }>();

export async function withSteelSlot<T>(tag: string, limit: number, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  let g = gates.get(tag);
  if (!g) gates.set(tag, (g = { active: 0, queue: [] }));
  const gate = g;
  if (gate.active >= limit) {
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const i = gate.queue.indexOf(wake);
        if (i >= 0) gate.queue.splice(i, 1);
        reject(signal?.reason ?? new Error("aborted"));
      };
      gate.queue.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  gate.active += 1;
  try {
    return await fn();
  } finally {
    gate.active -= 1;
    gate.queue.shift()?.();
  }
}

export function steelGateLoad(tag: string): { active: number; queued: number } {
  const g = gates.get(tag);
  return { active: g?.active ?? 0, queued: g?.queue.length ?? 0 };
}

export function maxConcurrentOf(ctx: EngineContext): number {
  const n = Number(ctx.extra?.maxConcurrent);
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : STEEL_DEFAULT_MAX_CONCURRENT;
}

/** Per-key browser proxy (KeyEntry.browserProxyUrl), then the engine default (extra.browserProxyUrl). */
export function browserProxyFor(slot: ResolvedKeySlot, ctx: EngineContext): string | undefined {
  const entry: KeyEntry | undefined = resolveActiveEntries("steel", ctx).find((k) => k.key === slot.key);
  return entry?.browserProxyUrl?.trim() || ctx.extra?.browserProxyUrl?.trim() || undefined;
}

// ---- Full sessions over CDP ----
export interface SteelSessionOptions {
  proxyUrl?: string;
  region?: string;
  /** Session lifetime cap in ms (Steel bills at most this; Launch caps at 15 min). */
  timeoutMs: number;
  /** Block images and media at the browser level (default true). */
  blockHeavy?: boolean;
  /** Extra URL patterns Steel blocks (optimizeBandwidth.blockUrlPatterns). */
  blockUrlPatterns?: string[];
  /** Requests whose URL contains one of these are aborted in the page (e.g. Google sign-in script). */
  blockUrlSubstrings?: string[];
}

export interface SteelSessionResult<T> {
  value: T;
  sessionId: string;
  costUsd?: number;
  browserSeconds?: number;
}

/** Minimal surface of playwright-core used here (loaded lazily so the server starts without it). */
type PwBrowser = any;
type PwPage = any;

let pwLoader: Promise<any> | null = null;
export function loadPlaywright(): Promise<any> {
  pwLoader ??= import("playwright-core").catch((err) => {
    pwLoader = null;
    throw new Error(`steel: 会话模式需要 playwright-core（npm i playwright-core）: ${(err as Error).message}`);
  });
  return pwLoader;
}

/** For tests: swap the CDP connector. */
export const sessionHooks: { connect?: (wsUrl: string, timeoutMs: number) => Promise<PwBrowser> } = {};

const BLOCKED_TYPES = new Set(["image", "font", "media"]);

/**
 * Create a Steel session, connect over CDP, run fn on its page, and ALWAYS release the session
 * (an unreleased session keeps billing and holds one of the plan's concurrency slots).
 */
export async function runSteelSession<T>(
  slot: ResolvedKeySlot,
  opts: SteelSessionOptions,
  signal: AbortSignal | undefined,
  fn: (page: PwPage) => Promise<T>,
): Promise<SteelSessionResult<T>> {
  const blockHeavy = opts.blockHeavy !== false;
  const optimize: Record<string, unknown> = {};
  if (blockHeavy) Object.assign(optimize, { blockImages: true, blockMedia: true });
  if (opts.blockUrlPatterns?.length) optimize.blockUrlPatterns = opts.blockUrlPatterns;
  const { data: session } = await steelRequest<any>(
    slot,
    "POST",
    "/v1/sessions",
    {
      timeout: Math.min(900_000, Math.max(60_000, Math.round(opts.timeoutMs))),
      blockAds: true,
      ...(opts.proxyUrl ? { proxyUrl: opts.proxyUrl } : {}),
      ...(opts.region ? { region: opts.region } : {}),
      ...(Object.keys(optimize).length ? { optimizeBandwidth: optimize } : {}),
    },
    { signal, timeoutMs: 45_000 },
  );
  const sessionId = String(session?.id ?? "");
  const wsUrl = String(session?.websocketUrl ?? "");
  if (!sessionId || !wsUrl) throw new Error("steel: 创建会话未返回 id / websocketUrl");
  let browser: PwBrowser | undefined;
  let page: PwPage | undefined;
  try {
    signal?.throwIfAborted();
    const connectTimeout = 30_000;
    browser = sessionHooks.connect
      ? await sessionHooks.connect(wsUrl, connectTimeout)
      : await (await loadPlaywright()).chromium.connectOverCDP(wsUrl, { timeout: connectTimeout });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    page = context.pages()[0] ?? (await context.newPage());
    const blockUrls = opts.blockUrlSubstrings ?? [];
    if (blockHeavy || blockUrls.length) {
      await page.route("**/*", (route: any) => {
        const req = route.request();
        const url = String(req.url());
        const drop = (blockHeavy && BLOCKED_TYPES.has(req.resourceType())) || blockUrls.some((s) => url.includes(s));
        return drop ? route.abort() : route.continue();
      });
    }
    const value = await fn(page);
    return { value, sessionId };
  } finally {
    // Unroute first (ignoreErrors) so in-flight handlers do not throw TargetClosedError on close.
    try {
      await page?.unrouteAll?.({ behavior: "ignoreErrors" });
    } catch {
      /* ignore */
    }
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
    await releaseSteelSession(slot, sessionId);
  }
}

export async function releaseSteelSession(slot: ResolvedKeySlot, sessionId: string): Promise<void> {
  // Not tied to the caller's signal: a cancelled request must still release its session.
  for (let i = 0; i < 2; i++) {
    try {
      await steelRequest(slot, "POST", `/v1/sessions/${encodeURIComponent(sessionId)}/release`, {}, { timeoutMs: 15_000 });
      return;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return; // already ended
      if (i === 1) console.error(`[search2api] steel: 释放会话 ${sessionId} 失败: ${(err as Error).message}`);
    }
  }
}

/** Exact session cost in USD (GET /v1/sessions/{id}/cost); undefined when not available yet. */
export async function steelSessionCost(slot: ResolvedKeySlot, sessionId: string, retryDelayMs = 1500): Promise<{ costUsd?: number; browserSeconds?: number }> {
  // Right after release the cost is not always final yet: one short retry.
  const first = await readSessionCost(slot, sessionId);
  if (first.costUsd !== undefined || retryDelayMs <= 0) return first;
  await new Promise((r) => setTimeout(r, retryDelayMs));
  return readSessionCost(slot, sessionId);
}

async function readSessionCost(slot: ResolvedKeySlot, sessionId: string): Promise<{ costUsd?: number; browserSeconds?: number }> {
  try {
    const { data } = await steelRequest<any>(slot, "GET", `/v1/sessions/${encodeURIComponent(sessionId)}/cost`, undefined, { timeoutMs: 8_000 });
    const cost = typeof data?.totalCost === "number" ? data.totalCost : undefined;
    const b = data?.usage?.browser;
    const secs = b && typeof b.value === "number" ? (b.unit === "minute" ? b.value * 60 : b.value) : undefined;
    return { ...(cost !== undefined ? { costUsd: cost } : {}), ...(secs !== undefined ? { browserSeconds: secs } : {}) };
  } catch {
    return {};
  }
}

export function estimateBrowserCost(ms: number): number {
  return Math.round((Math.ceil(ms / 1000) / 3600) * STEEL_RATES.browserHour * 1e6) / 1e6;
}
