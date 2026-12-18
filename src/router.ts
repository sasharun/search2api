import type { AiInput, AiOutcome, AiResponse, AnyInput, Attempt, BrowseInput, BrowseOutcome, BrowseResponse, Capability, EmailInput, EmailOutcome, EmailResponse, EngineAdapter, EngineContext, FetchInput, FetchResponse, HistoryRecord, MapsInput, MapsOutcome, MapsResponse, SearchInput, SearchOutcome, SearchResponse, SerpInput, SerpOutcome, SerpResponse } from './types.js';
import { BROWSE_FORMATS } from './types.js';
import type { EngineConfig, PolyConfig } from './config.js';
import type { UsageStore } from './usage.js';
import { quotaStatus, remainingPct, requestCost } from './quota.js';
import { fetchRemoteQuotaCached, recordRemoteConsumption } from './status.js';
import { HttpError, KeyPoolExhaustedError, parseRetryAfterMs, QuotaExhaustedError, TargetFetchError } from './engines/base.js';
import { hasTimeFilter, normalizeSearchTime, describeSearchTime } from './search-time.js';
import { abortable } from './abort.js';

export type RouterErrorCode = 'INVALID_INPUT' | 'UNKNOWN_PROVIDER' | 'NO_AVAILABLE_ENGINE' | 'TIMEOUT' | 'UPSTREAM_FAILURE' | 'QUOTA_EXHAUSTED';

export class RouterError extends Error {
  constructor(
    message: string,
    public readonly attempts: Attempt[],
    public readonly code: RouterErrorCode = 'UPSTREAM_FAILURE',
    /** Machine-readable extras for API callers, e.g. { maybeCharged: true } or { quotaExhausted: true, resetAt }. */
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RouterError';
  }
}

interface Candidate { adapter: EngineAdapter; ctx: EngineContext; healthKey: string; }
interface Health { identity: string; failures: number; until: number; reserved: number; }
export interface RouterOptions {
  preferEngine?: string;
  signal?: AbortSignal;
  /** Explicit provider or test mode: no failover, including disabled engines. */
  onlyEngine?: string;
  /** Optional single-key override for per-key diagnostic testing. */
  onlyKeyId?: string;
}

export function isCapabilityEnabled(e: EngineConfig, kind: Capability): boolean {
  if (!e.enabled) return false;
  if (kind === 'search') return e.searchEnabled !== false;
  if (kind === 'fetch') return e.fetchEnabled !== false;
  // New route types are opt-in per engine (missing = off), unlike the legacy three.
  if (kind === 'maps') return e.mapsEnabled === true;
  if (kind === 'ai') return e.aiEnabled === true;
  if (kind === 'email') return e.emailEnabled === true;
  if (kind === 'browse') return e.browseEnabled === true;
  return e.serpEnabled !== false;
}

export const KIND_LABEL: Record<Capability, string> = { search: 'Search', fetch: 'Fetch', serp: 'SERP', maps: 'Maps', ai: 'AI', email: 'Email', browse: 'Browse' };

export function handlerFor(adapter: EngineAdapter | undefined, kind: Capability): unknown {
  if (!adapter) return undefined;
  switch (kind) {
    case 'search': return adapter.search;
    case 'fetch': return adapter.fetchUrl;
    case 'serp': return adapter.serp;
    case 'maps': return adapter.maps;
    case 'ai': return adapter.aiAnswer;
    case 'email': return adapter.verifyEmail;
    case 'browse': return adapter.browse;
  }
}

/** Engine order for a route (search uses the engines array order). */
export function routeOrder(cfg: PolyConfig, kind: Capability, platform?: string): string[] {
  switch (kind) {
    case 'search': return cfg.engines.map(e => e.id);
    case 'fetch': return cfg.fetchOrder;
    case 'serp': return cfg.serpOrder ?? [];
    case 'maps': return cfg.mapsOrder ?? [];
    case 'email': return cfg.emailOrder ?? [];
    case 'browse': return cfg.browseOrder ?? [];
    case 'ai': {
      const own = platform ? cfg.aiPlatformOrder?.[platform] : undefined;
      if (own?.length) return [...own, ...(cfg.aiOrder ?? []).filter(id => !own.includes(id))];
      return cfg.aiOrder ?? [];
    }
  }
}

export function timeoutSecFor(cfg: PolyConfig, kind: Capability): number {
  const s = cfg.settings;
  switch (kind) {
    case 'search': return s.searchTimeoutSec ?? 20;
    case 'fetch': return s.fetchTimeoutSec ?? 45;
    case 'serp': return s.serpTimeoutSec ?? 90;
    case 'maps': return s.mapsTimeoutSec ?? 30;
    case 'ai': return s.aiTimeoutSec ?? 200;
    case 'email': return s.emailTimeoutSec ?? 60;
    case 'browse': return s.browseTimeoutSec ?? 90;
  }
}

const EMAIL_RE = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]{2,}$/;
export const MAX_EMAIL_BATCH = 25;

export function hasAvailableCredentials(adapter: EngineAdapter, e: EngineConfig, kind: Capability): boolean {
  const hasEnabledKey = (e.keys ?? []).some((k) => k.enabled && k.key.trim());
  const hasKey = hasEnabledKey || Boolean(e.apiKey?.trim());
  if (hasKey) return true;
  if (adapter.meta.keyless === 'no') return false;
  if (adapter.meta.keylessCapabilities && !adapter.meta.keylessCapabilities.includes(kind)) return false;
  return true;
}

/** Identical concurrent requests share one upstream call (env S2A_COALESCE=0 turns it off). */
interface Inflight { promise: Promise<ExecResult>; waiters: number; controller: AbortController; }
type ExecValue = SearchOutcome | SerpOutcome | string | MapsOutcome | AiOutcome | EmailOutcome | BrowseOutcome;
type ExecResult = { value: ExecValue; engine: string; attempts: Attempt[] };

export class SearchRouter {
  private rr = new Map<string, number>();
  private health = new Map<string, Health>();
  private inflight = new Map<string, Inflight>();
  private searchCache = new Map<string, { at: number; res: ExecResult }>();
  constructor(private readonly opts: {
    getConfig(): PolyConfig; usage: UsageStore; adapters: EngineAdapter[];
    history?: { record(entry: HistoryRecord): void }; now?: () => number;
  }) {}

  private now(): number { return this.opts.now?.() ?? Date.now(); }
  private state(c: Candidate): Health {
    // Legacy routes share one health record per engine; maps/ai/email get their own
    // (AI per platform), so a slow ChatGPT answer never cools the engine's maps route.
    const id = c.healthKey;
    const identity = JSON.stringify([c.ctx.apiKey, c.ctx.keys?.map((k) => [k.id, k.enabled, k.proxyUrl, k.baseUrl, k.aiDailyLimit, k.browserProxyUrl]), c.ctx.extra]);
    let state = this.health.get(id);
    if (!state || state.identity !== identity) { state = { identity, failures: 0, until: 0, reserved: 0 }; this.health.set(id, state); }
    return state;
  }

  /** Engines currently cooling down after failures (observability; idea from SearchHub/websearch-ring circuit-breaker state). */
  cooldowns(): { engine: string; retryInMs: number; failures: number }[] {
    const t = this.now();
    const out: { engine: string; retryInMs: number; failures: number }[] = [];
    for (const [engine, h] of this.health) if (h.until > t) out.push({ engine, retryInMs: h.until - t, failures: h.failures });
    return out.sort((a, b) => a.engine.localeCompare(b.engine));
  }

  private failure(c: Candidate, err: unknown): void {
    // URL-specific target extraction failures should not penalize the whole engine.
    if (err instanceof TargetFetchError) return;
    const state = this.state(c); state.failures++;
    // A local quota that is used up is checked again on every request (no upstream call), so the
    // caller keeps getting the precise reason and resetAt instead of a generic "cooling" error.
    if (err instanceof QuotaExhaustedError) { state.failures = 0; return; }
    if (err instanceof KeyPoolExhaustedError) {
      if (err.retryAt && err.retryAt > this.now()) {
        state.until = err.retryAt;
        return;
      }
      state.until = this.now() + (err.status === 429 ? 180_000 : 60_000);
      return;
    }
    const status = err instanceof HttpError ? err.status : undefined;
    let delay = 0;
    if (status === 429) {
      delay = parseRetryAfterMs((err as HttpError).retryAfter, this.now()) ?? 30_000;
    } else if (status === 401 || status === 403) delay = 60_000;
    else if (state.failures >= 2) delay = Math.min(300_000, 30_000 * 2 ** Math.min(4, state.failures - 2));
    state.until = this.now() + delay;
  }

  private async chain(kind: Capability, signal: AbortSignal, opts: RouterOptions, searchInput?: SearchInput, aiPlatform?: string, serpInput?: SerpInput): Promise<{ candidates: Candidate[]; earliestRetryAt?: number; skipped: Attempt[] }> {
    signal.throwIfAborted();
    const cfg = this.opts.getConfig();
    const byId = new Map(this.opts.adapters.map(a => [a.meta.id, a]));
    const onlyEngine = opts.onlyEngine;
    const prefer = onlyEngine ?? opts.preferEngine;
    if (onlyEngine && !byId.has(onlyEngine)) {
      throw new RouterError(`未知的引擎 ID: ${onlyEngine}`, [], 'UNKNOWN_PROVIDER');
    }
    const order = onlyEngine ? [onlyEngine] : routeOrder(cfg, kind, aiPlatform);
    const entries: Candidate[] = [];
    const skipped: Attempt[] = [];
    let earliestRetryAt: number | undefined;

    for (const id of new Set(order)) {
      const adapter = byId.get(id); const e = cfg.engines.find(e => e.id === id);
      const hasHandler = handlerFor(adapter, kind);
      if (!adapter || !e || (!onlyEngine && !isCapabilityEnabled(e, kind)) || !hasHandler) continue;
      if (kind === 'ai' && aiPlatform && !(adapter.meta.aiPlatforms ?? []).includes(aiPlatform)) continue;
      if (!onlyEngine && !hasAvailableCredentials(adapter, e, kind)) continue;
      let keys = e.keys;
      if (opts.onlyKeyId && keys) {
        const picked = keys.find((k) => k.id === opts.onlyKeyId);
        if (!picked) throw new RouterError(`找不到指定的 Key (${opts.onlyKeyId})`, [], 'INVALID_INPUT');
        keys = [{ ...picked, enabled: true }];
      }
      const healthKey = kind === 'search' || kind === 'fetch' || kind === 'serp' ? id : kind === 'ai' ? `${id}:ai:${aiPlatform ?? ''}` : `${id}:${kind}`;
      const c: Candidate = { adapter, ctx: { apiKey: e.apiKey, keys, extra: e.extra, signal }, healthKey };
      if (searchInput && hasTimeFilter(searchInput) && !adapter.supportsSearchTime?.(searchInput, c.ctx)) continue;
      // SERP requests an engine cannot honour (e.g. a city-level location on a country-only engine) skip it
      // without a call or a charge; the skip is listed in attempts.
      const ineligible = serpInput && !onlyEngine ? adapter.serpIneligible?.(serpInput) : null;
      if (ineligible) { skipped.push({ engine: id, ok: false, ms: 0, error: ineligible }); continue; }
      const until = this.state(c).until;
      if (!onlyEngine && until > this.now()) {
        if (!earliestRetryAt || until < earliestRetryAt) earliestRetryAt = until;
        continue;
      }
      entries.push(c);
    }

    const mode = cfg.settings.routingMode ?? 'priority';
    if (mode === 'priority' || onlyEngine) {
      let ordered = entries;
      if (prefer) {
        ordered = [
          ...ordered.filter(c => c.adapter.meta.id === prefer),
          ...ordered.filter(c => c.adapter.meta.id !== prefer),
        ];
      }
      return { candidates: ordered, earliestRetryAt, skipped };
    }

    const rated = await abortable(Promise.all(entries.map(async c => {
      const remote = c.adapter.meta.quotaEndpoint ? (await fetchRemoteQuotaCached(c.adapter, c.ctx)).quota : null;
      const pct = remainingPct(quotaStatus(c.adapter, c.ctx, cfg, this.opts.usage, remote));
      return { c, pct };
    })), signal);
    const groups = [
      rated.filter(r => r.pct === null || r.pct > 0.1),
      rated.filter(r => r.pct !== null && r.pct > 0 && r.pct <= 0.1),
      cfg.settings.strictFreeMode ? [] : rated.filter(r => r.pct !== null && r.pct <= 0),
    ];
    const pool = JSON.stringify([kind, aiPlatform ?? null, Boolean(searchInput && hasTimeFilter(searchInput)), rated.map(r => r.c.adapter.meta.id).sort()]);
    const turn = prefer ? 0 : (this.rr.get(pool) ?? 0);
    if (!prefer) this.rr.set(pool, turn + 1);
    let ordered = groups.flatMap(group => {
      const start = group.length ? turn % group.length : 0;
      return [...group.slice(start), ...group.slice(0, start)];
    }).map(r => r.c);
    if (prefer) ordered = [...ordered.filter(c => c.adapter.meta.id === prefer), ...ordered.filter(c => c.adapter.meta.id !== prefer)];
    return { candidates: ordered, earliestRetryAt, skipped };
  }

  private recordUsage(c: Candidate, kind: Capability, input: AnyInput, error?: string): void {
    try { this.opts.usage.record(c.adapter.meta.id, kind, error, requestCost(c.adapter, kind, input), c.adapter.meta.quota?.timeZone); }
    catch { console.error('[search2api] Failed to save usage.'); }
  }

  /**
   * Request coalescing (singleflight), borrowed from websearch-ring: while an identical
   * search/fetch/SERP is already running, later callers wait for that call instead of
   * spending a second upstream request. Each caller keeps its own cancellation; the
   * shared call is only aborted once every waiter has gone. Diagnostics (onlyEngine /
   * onlyKeyId) are never shared.
   */
  private async executeShared(kind: Capability, input: AnyInput, opts: RouterOptions): Promise<ExecResult & { coalesced?: boolean; cached?: boolean }> {
    if (opts.onlyEngine || opts.onlyKeyId || process.env.S2A_COALESCE === '0') return this.execute(kind, input, opts);
    opts.signal?.throwIfAborted();
    const key = JSON.stringify([kind, input, opts.preferEngine ?? null]);
    // Opt-in short TTL cache for search only (env S2A_SEARCH_CACHE_TTL seconds, default off;
    // borrowed from searxng-gateway's LRU cache). SERP/fetch stay live.
    const ttlMs = kind === 'search' ? Math.max(0, Number(process.env.S2A_SEARCH_CACHE_TTL) || 0) * 1000 : 0;
    if (ttlMs > 0) {
      const hit = this.searchCache.get(key);
      if (hit && this.now() - hit.at < ttlMs) {
        this.searchCache.delete(key); this.searchCache.set(key, hit); // LRU touch
        return { ...hit.res, attempts: hit.res.attempts.map(a => ({ ...a })), cached: true } as ExecResult & { cached?: boolean; coalesced?: boolean };
      }
      this.searchCache.delete(key);
    }
    let entry = this.inflight.get(key);
    const joined = Boolean(entry);
    if (!entry) {
      const controller = new AbortController();
      const created: Inflight = { controller, waiters: 0, promise: undefined as unknown as Promise<ExecResult> };
      created.promise = this.execute(kind, input, { ...opts, signal: controller.signal })
        .finally(() => { if (this.inflight.get(key) === created) this.inflight.delete(key); });
      created.promise.catch(() => {});
      this.inflight.set(key, created);
      entry = created;
    }
    const shared = entry;
    shared.waiters++;
    let left = false;
    const leave = () => {
      if (left) return; left = true;
      shared.waiters--;
      if (shared.waiters <= 0 && opts.signal?.aborted) shared.controller.abort(opts.signal.reason);
    };
    try {
      const res = await abortable(shared.promise, opts.signal);
      if (ttlMs > 0) {
        this.searchCache.set(key, { at: this.now(), res });
        while (this.searchCache.size > 200) this.searchCache.delete(this.searchCache.keys().next().value as string);
      }
      return joined ? { ...res, attempts: res.attempts.map(a => ({ ...a })), coalesced: true } : res;
    } catch (err) {
      if (err instanceof RouterError || !opts.signal?.aborted) throw err;
      // This caller cancelled: keep the router's error shape. If it was the last waiter,
      // the shared call is now aborted too and reports its own attempts.
      leave();
      if (shared.waiters <= 0) {
        try { await shared.promise; } catch (inner) { if (inner instanceof RouterError) throw inner; }
      }
      throw new RouterError('请求已取消', [], 'TIMEOUT');
    } finally { leave(); }
  }

  private async execute(kind: Capability, input: AnyInput, opts: RouterOptions): Promise<ExecResult> {
    const start = Date.now();
    const cfg = this.opts.getConfig();
    const timeoutSec = timeoutSecFor(cfg, kind);
    const timeoutMs = timeoutSec * 1000;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`请求总超时（已超过 ${timeoutSec}s）`));
    }, timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    const attempts: Attempt[] = [];
    const rawInput =
      kind === 'search'
        ? [(input as SearchInput).query, hasTimeFilter(input as SearchInput) ? `[${describeSearchTime(input as SearchInput)}]` : ''].filter(Boolean).join(' ')
        : kind === 'serp'
          ? `${(input as SerpInput).query} [${(input as SerpInput).gl || 'us'}/${(input as SerpInput).hl || 'en'}${(input as SerpInput).location ? ` @ ${(input as SerpInput).location}` : ''}${(input as SerpInput).tbs ? ` ${(input as SerpInput).tbs}` : ''}]`
          : kind === 'maps'
            ? [(input as MapsInput).query, (input as MapsInput).location ? `@ ${(input as MapsInput).location}` : '', (input as MapsInput).ll ?? ''].filter(Boolean).join(' ')
            : kind === 'ai'
              ? `${(input as AiInput).query} [${(input as AiInput).platform}]`
              : kind === 'email'
                ? (input as EmailInput).email
                : kind === 'browse'
                  ? `${(input as BrowseInput).url} [${(input as BrowseInput).format ?? 'markdown'}${(input as BrowseInput).proxyUrl ? ' +proxyUrl' : ''}${(input as BrowseInput).useProxy ? ' +useProxy' : ''}]`
                  : (input as FetchInput).url;
    const aiPlatform = kind === 'ai' ? (input as AiInput).platform : undefined;
    try {
      const { candidates, earliestRetryAt, skipped } = await this.chain(kind, signal, opts, kind === 'search' ? input as SearchInput : undefined, aiPlatform, kind === 'serp' ? input as SerpInput : undefined);
      attempts.push(...skipped);
      let failedCount = 0;
      let quotaFailures = 0;
      let requestErrors = 0;
      let details: Record<string, unknown> | undefined;
      if (!candidates.length) {
        const retryHint = earliestRetryAt ? `（所有候选引擎冷却中，最早 ${Math.max(1, Math.ceil((earliestRetryAt - this.now()) / 1000))}s 后恢复）` : '';
        const label = KIND_LABEL[kind] + (aiPlatform ? ` (${aiPlatform})` : '');
        throw new RouterError(`当前没有可用的 ${label} 引擎${retryHint}，请检查链路开关或 Key 配置。`, attempts, 'NO_AVAILABLE_ENGINE');
      }
      let emptyFallback: { value: SearchOutcome; engine: string; ms: number } | undefined;
      for (const c of candidates) {
        signal.throwIfAborted();
        let reservation: Health | undefined;
        const cost = requestCost(c.adapter, kind, input);
        if (cfg.settings.strictFreeMode) {
          const remote = c.adapter.meta.quotaEndpoint ? (await fetchRemoteQuotaCached(c.adapter, c.ctx)).quota : null;
          const quota = quotaStatus(c.adapter, c.ctx, cfg, this.opts.usage, remote);
          const health = this.state(c);
          if (quota.limit !== null && quota.used !== null && quota.used + health.reserved + cost > quota.limit) continue;
          health.reserved += cost;
          reservation = health;
        }
        const at = Date.now();
        let value: ExecValue;
        try {
          value = await abortable<ExecValue>(this.invoke(c, kind, input), signal);
          signal.throwIfAborted();
        } catch (err) {
          const elapsed = Date.now() - at;
          if (signal.aborted) {
            const reasonMsg = timedOut ? `超时 (${timeoutSec}s)` : '请求已取消';
            attempts.push({ engine: c.adapter.meta.id, ok: false, ms: elapsed, error: reasonMsg });
            // A long AI answer keeps running (and is billed) upstream after we give up on it.
            const extra = kind === 'ai' ? { maybeCharged: true, ...((err as any)?.details ?? {}) } : (err as any)?.noFailover ? (err as any).details : undefined;
            throw new RouterError(reasonMsg, attempts, 'TIMEOUT', extra);
          }
          const error = err instanceof Error ? err.message : String(err);
          if ((err as any)?.noFailover === true) {
            // Possibly accepted and billed upstream (client-side timeout): no retry, no failover.
            this.recordUsage(c, kind, input, error);
            attempts.push({ engine: c.adapter.meta.id, ok: false, ms: elapsed, error });
            throw new RouterError(error, attempts, 'TIMEOUT', (err as any).details);
          }
          this.failure(c, err); this.recordUsage(c, kind, input, error);
          attempts.push({ engine: c.adapter.meta.id, ok: false, ms: elapsed, error });
          failedCount++;
          if (err instanceof QuotaExhaustedError) quotaFailures++;
          if ((err as any)?.details?.retryable === false && err instanceof TargetFetchError) requestErrors++;
          if ((err as any)?.details && typeof (err as any).details === 'object') details = { ...(details ?? {}), ...(err as any).details };
          continue;
        } finally {
          if (reservation) reservation.reserved -= cost;
        }
        const health = this.state(c); health.failures = 0; health.until = 0;
        this.recordUsage(c, kind, input);
        recordRemoteConsumption(c.adapter, c.ctx, requestCost(c.adapter, kind, input));
        // Opt-in (S2A_EMPTY_FAILOVER=1): a search that returns zero items falls through to the next engine
        // (inspired by sparelay empty-result failover). Not a failure: no cooldown. Costs extra quota, so default off.
        if (kind === 'search' && process.env.S2A_EMPTY_FAILOVER === '1' && typeof value !== 'string' && 'items' in value && value.items.length === 0 && c !== candidates[candidates.length - 1]) {
          attempts.push({ engine: c.adapter.meta.id, ok: false, ms: Date.now() - at, error: '空结果，转下一引擎' });
          emptyFallback ??= { value, engine: c.adapter.meta.id, ms: Date.now() - at };
          continue;
        }
        attempts.push({ engine: c.adapter.meta.id, ok: true, ms: Date.now() - at });
        const resultSummary = summarize(kind, value);
        this.opts.history?.record({ kind, input: rawInput, engine: c.adapter.meta.id, ok: true, ms: Date.now() - start, attempts, result: resultSummary });
        return { value, engine: c.adapter.meta.id, attempts };
      }
      if (emptyFallback) {
        attempts.push({ engine: emptyFallback.engine, ok: true, ms: emptyFallback.ms });
        this.opts.history?.record({ kind, input: rawInput, engine: emptyFallback.engine, ok: true, ms: Date.now() - start, attempts, result: { count: 0, items: [] } });
        return { value: emptyFallback.value, engine: emptyFallback.engine, attempts };
      }
      const label = KIND_LABEL[kind];
      if (quotaFailures > 0 && quotaFailures === failedCount && failedCount === candidates.length) {
        throw new RouterError(`${label}${aiPlatform ? ` (${aiPlatform})` : ''} 额度已用完：${attempts.filter(a => !a.ok).map(a => a.error).join('；')}`, attempts, 'QUOTA_EXHAUSTED', details);
      }
      const message = failedCount === candidates.length
        ? `全部 ${failedCount} 个 ${label} 引擎均失败。${kind === 'browse' ? attempts.filter(a => !a.ok).map(a => a.error).join('；') : ''}`
        : '可用免费额度已耗尽。';
      // Every engine refused the request itself (e.g. Steel deposit_required / invalid_request): the caller must change it.
      const requestRefused = failedCount > 0 && failedCount === candidates.length && requestErrors === failedCount;
      throw new RouterError(message, attempts, requestRefused ? 'INVALID_INPUT' : 'UPSTREAM_FAILURE', details);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.opts.history?.record({ kind, input: rawInput, engine: null, ok: false, ms: Date.now() - start, attempts, error: message });
      if (err instanceof RouterError) throw err;
      throw new RouterError(message, attempts, timedOut ? 'TIMEOUT' : 'UPSTREAM_FAILURE');
    } finally { clearTimeout(timer); }
  }

  private invoke(c: Candidate, kind: Capability, input: AnyInput): Promise<ExecValue> {
    switch (kind) {
      case 'search': return c.adapter.search!(input as SearchInput, c.ctx);
      case 'fetch': return c.adapter.fetchUrl!(input as FetchInput, c.ctx);
      case 'serp': return c.adapter.serp!(input as SerpInput, c.ctx);
      case 'maps': return c.adapter.maps!(input as MapsInput, c.ctx);
      case 'ai': return c.adapter.aiAnswer!(input as AiInput, c.ctx);
      case 'email': return c.adapter.verifyEmail!(input as EmailInput, c.ctx);
      case 'browse': return c.adapter.browse!(input as BrowseInput, c.ctx);
    }
  }

  async maps(input: MapsInput, opts: RouterOptions = {}): Promise<MapsResponse> {
    const query = (input.query || '').trim();
    if (!query) throw new RouterError('query 不能为空', [], 'INVALID_INPUT');
    const ll = input.ll?.trim();
    if (ll && !/^@-?\d{1,3}(\.\d+)?,-?\d{1,3}(\.\d+)?(,\d{1,2}(\.\d+)?z)?$/.test(ll)) {
      throw new RouterError(`ll 格式应为 "@纬度,经度,缩放z"，例如 @37.3382,-121.8863,13z，收到: ${ll}`, [], 'INVALID_INPUT');
    }
    const clean: MapsInput = {
      query,
      ...(ll ? { ll } : {}),
      ...(input.location?.trim() ? { location: input.location.trim() } : {}),
      gl: (input.gl || 'us').toLowerCase(),
      hl: (input.hl || 'en').toLowerCase(),
      ...(input.num !== undefined ? { num: Math.max(1, Math.min(20, Math.round(input.num))) } : {}),
      ...(input.page !== undefined && input.page > 1 ? { page: Math.min(100, Math.round(input.page)) } : {}),
    };
    const { value, engine, attempts, coalesced } = await this.executeShared('maps', clean, opts);
    return { ...(value as MapsOutcome), engine, attempts, ...(coalesced ? { coalesced } : {}) };
  }

  /** AI platforms some adapter serves, with their global enable switch. */
  aiPlatforms(): { id: string; enabled: boolean; engines: string[] }[] {
    const cfg = this.opts.getConfig();
    const ids = new Set<string>();
    for (const a of this.opts.adapters) for (const p of a.meta.aiPlatforms ?? []) ids.add(p);
    return [...ids].map(id => ({
      id,
      enabled: cfg.settings.aiPlatforms?.[id] !== false,
      engines: routeOrder(cfg, 'ai', id).filter(eid => this.opts.adapters.find(a => a.meta.id === eid)?.meta.aiPlatforms?.includes(id)),
    }));
  }

  async aiAnswer(input: AiInput, opts: RouterOptions = {}): Promise<AiResponse> {
    const query = (input.query || '').trim();
    if (!query) throw new RouterError('query 不能为空', [], 'INVALID_INPUT');
    const platform = (input.platform || 'chatgpt').trim().toLowerCase();
    const known = this.aiPlatforms();
    const p = known.find(k => k.id === platform);
    if (!p) throw new RouterError(`不支持的 AI 平台: ${platform}（可选: ${known.map(k => k.id).join(', ')}）`, [], 'INVALID_INPUT');
    if (!p.enabled) throw new RouterError(`AI 平台 ${platform} 已在配置中关闭`, [], 'NO_AVAILABLE_ENGINE');
    const clean: AiInput = {
      query, platform,
      ...(input.gl ? { gl: input.gl.toLowerCase() } : {}),
      ...(input.hl ? { hl: input.hl.toLowerCase() } : {}),
      ...(input.fresh === true ? { fresh: true } : {}),
      ...(input.retryIncomplete === true ? { retryIncomplete: true } : {}),
    };
    const { value, engine, attempts, coalesced } = await this.executeShared('ai', clean, opts);
    return { ...(value as AiOutcome), engine, attempts, ...(coalesced ? { coalesced } : {}) };
  }

  async verifyEmail(input: EmailInput, opts: RouterOptions = {}): Promise<EmailResponse> {
    const email = (input.email || '').trim();
    if (!email) throw new RouterError('email 不能为空', [], 'INVALID_INPUT');
    if (email.length > 254 || !EMAIL_RE.test(email)) throw new RouterError(`邮箱格式无效: ${email}`, [], 'INVALID_INPUT');
    const { value, engine, attempts, coalesced } = await this.executeShared('email', { email }, opts);
    return { ...(value as EmailOutcome), engine, attempts, ...(coalesced ? { coalesced } : {}) };
  }

  /** Batch verification (max MAX_EMAIL_BATCH, 2 at a time: verifiers pace and answer 429 when busy). */
  async verifyEmails(emails: string[], opts: RouterOptions = {}): Promise<({ ok: true } & EmailResponse | { ok: false; email: string; code: RouterErrorCode; error: string; attempts: Attempt[] })[]> {
    const list = [...new Set(emails.map(e => String(e ?? '').trim()).filter(Boolean))];
    if (!list.length) throw new RouterError('emails 不能为空', [], 'INVALID_INPUT');
    if (list.length > MAX_EMAIL_BATCH) throw new RouterError(`一次最多验证 ${MAX_EMAIL_BATCH} 个邮箱`, [], 'INVALID_INPUT');
    const out: Awaited<ReturnType<SearchRouter['verifyEmails']>> = new Array(list.length);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        try { out[i] = { ok: true, ...(await this.verifyEmail({ email: list[i] }, opts)) }; }
        catch (err) {
          out[i] = { ok: false, email: list[i], code: err instanceof RouterError ? err.code : 'UPSTREAM_FAILURE', error: err instanceof Error ? err.message : String(err), attempts: err instanceof RouterError ? err.attempts : [] };
        }
      }
    };
    await Promise.all([worker(), worker()]);
    return out;
  }

  /** Rendered page through a cloud browser (Steel quick actions, or a full session with your own proxyUrl). */
  async browse(input: BrowseInput, opts: RouterOptions = {}): Promise<BrowseResponse> {
    const raw = String(input.url ?? '').trim();
    if (!raw) throw new RouterError('url 不能为空', [], 'INVALID_INPUT');
    let parsed: URL;
    try { parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`); }
    catch { throw new RouterError(`无效的 URL: ${raw}`, [], 'INVALID_INPUT'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new RouterError(`仅支持 http:// 或 https:// 网址，收到: ${parsed.protocol}`, [], 'INVALID_INPUT');
    const format = (input.format ?? 'markdown') as BrowseInput['format'];
    if (!(BROWSE_FORMATS as readonly string[]).includes(String(format))) {
      throw new RouterError(`不支持的 format: ${String(format)}（可选: ${BROWSE_FORMATS.join(', ')}）`, [], 'INVALID_INPUT');
    }
    const num = (v: unknown, name: string, min: number, max: number): number | undefined => {
      if (v === undefined || v === null || v === '') return undefined;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min || n > max) throw new RouterError(`${name} 须为 ${min}-${max} 的数字`, [], 'INVALID_INPUT');
      return Math.round(n);
    };
    const delay = num(input.delay, 'delay', 0, 30_000);
    const timeout = num(input.timeout, 'timeout', 5, 300);
    const maxChars = num(input.maxChars, 'maxChars', 0, 5_000_000);
    const region = typeof input.region === 'string' && input.region.trim() ? input.region.trim().toLowerCase() : undefined;
    if (region && !/^[a-z0-9-]{2,32}$/.test(region)) throw new RouterError(`无效的 region: ${region}`, [], 'INVALID_INPUT');
    const proxyUrl = typeof input.proxyUrl === 'string' && input.proxyUrl.trim() ? input.proxyUrl.trim() : undefined;
    if (proxyUrl) {
      let p: URL;
      try { p = new URL(proxyUrl); } catch { throw new RouterError('proxyUrl 格式无效（应为 http://user:pass@host:port）', [], 'INVALID_INPUT'); }
      if (!['http:', 'https:', 'socks5:'].includes(p.protocol)) throw new RouterError(`proxyUrl 仅支持 http/https/socks5，收到: ${p.protocol}`, [], 'INVALID_INPUT');
      if (input.useProxy === true) throw new RouterError('proxyUrl 与 useProxy 不能同时使用', [], 'INVALID_INPUT');
      if (format === 'pdf') throw new RouterError('format=pdf 不支持 proxyUrl（会话模式只取页面内容和截图）', [], 'INVALID_INPUT');
    }
    const clean: BrowseInput = {
      url: parsed.toString(),
      format,
      ...(input.screenshot === true ? { screenshot: true } : {}),
      ...(input.pdf === true ? { pdf: true } : {}),
      ...(input.fullPage === true ? { fullPage: true } : {}),
      ...(input.useProxy === true ? { useProxy: true } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(delay !== undefined ? { delay } : {}),
      ...(region ? { region } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
      ...(input.includeLinks === true ? { includeLinks: true } : {}),
      ...(input.base64 === true ? { base64: true } : {}),
    };
    const { value, engine, attempts, coalesced } = await this.executeShared('browse', clean, opts);
    return { ...(value as BrowseOutcome), engine, attempts, ...(coalesced ? { coalesced } : {}) };
  }

  async search(input: SearchInput, opts: RouterOptions = {}): Promise<SearchResponse> {
    try {
      input = normalizeSearchTime(input, this.now());
    } catch (err) {
      throw new RouterError(err instanceof Error ? err.message : String(err), [], 'INVALID_INPUT');
    }
    const configured = this.opts.getConfig().settings.defaultNumResults;
    const numResults = input.numResults ?? (configured === null ? undefined : configured ?? 5);
    const { value, engine, attempts, coalesced, cached } = await this.executeShared('search', { ...input, numResults }, opts);
    return { ...(value as SearchOutcome), engine, attempts, ...(coalesced ? { coalesced } : {}), ...(cached ? { cached } : {}) };
  }

  async fetchUrl(input: FetchInput, opts: RouterOptions = {}): Promise<FetchResponse> {
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw new RouterError(`无效的 URL: ${input.url}`, [], 'INVALID_INPUT');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new RouterError(`仅支持 http:// 或 https:// 网址，收到: ${parsed.protocol}`, [], 'INVALID_INPUT');
    }
    const { value, engine, attempts, coalesced } = await this.executeShared('fetch', { url: input.url }, opts);
    return { markdown: value as string, engine, attempts, ...(coalesced ? { coalesced } : {}) };
  }

  async serp(input: SerpInput, opts: RouterOptions = {}): Promise<SerpResponse> {
    const query = (input.query || '').trim();
    if (!query) throw new RouterError('query 不能为空', [], 'INVALID_INPUT');
    const clean: SerpInput = { ...input, query };
    for (const k of ['tbs', 'location'] as const) {
      const v = typeof clean[k] === 'string' ? clean[k]!.trim() : '';
      if (v) clean[k] = v; else delete clean[k];
    }
    if (clean.rich !== true) { delete clean.rich; delete clean.aiOverview; }
    const { value, engine, attempts, coalesced } = await this.executeShared('serp', clean, opts);
    return { ...(value as SerpOutcome), engine, attempts, ...(coalesced ? { coalesced } : {}) };
  }
}

function summarize(kind: Capability, value: ExecValue): NonNullable<HistoryRecord['result']> {
  if (typeof value === 'string') return { chars: value.length, markdown: value };
  switch (kind) {
    case 'serp': return { count: (value as SerpOutcome).organic.length, organic: (value as SerpOutcome).organic };
    case 'maps': return { count: (value as MapsOutcome).places.length, places: (value as MapsOutcome).places.slice(0, 20) };
    case 'ai': {
      const v = value as AiOutcome;
      return { chars: v.answerMarkdown.length, count: v.citations.length, answer: v.answerMarkdown.slice(0, 3000), citations: v.citations.slice(0, 20) };
    }
    case 'email': return { count: 1, email: value as EmailOutcome };
    case 'browse': {
      const { content, links, screenshotBase64, ...rest } = value as BrowseOutcome;
      return { chars: content.length, count: (value as BrowseOutcome).linksCount, markdown: content.slice(0, 3000), browse: rest };
    }
    default: return { count: (value as SearchOutcome).items.length, items: (value as SearchOutcome).items };
  }
}
