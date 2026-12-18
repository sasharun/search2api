import type { AiKeyQuota, EngineAdapter, EngineContext, KeyBalance, RemoteQuota } from "./types.js";
import type { PolyConfig } from "./config.js";
import type { EngineUsage, UsageStore } from "./usage.js";
import { quotaStatus, remainingPct, type QuotaStatus } from "./quota.js";
import { getKeyRuntime, splitKeys } from "./engines/base.js";
import { hasAvailableCredentials, isCapabilityEnabled } from "./router.js";
import { createHash } from "node:crypto";
import { abortable } from "./abort.js";

export interface PublicKeyRow {
  id: string;
  label: string;
  keyMasked: string;
  enabled: boolean;
  proxyUrlMasked: string;
  baseUrl: string;
  balance: KeyBalance | null;
  /** Configured AI answers per UTC day (Searlo); null = unlimited, undefined = engine default. */
  aiDailyLimit?: number | null;
  /** Local AI quota (Searlo): aiUsedToday / aiDailyLimit / resetAt. */
  aiQuota?: AiKeyQuota;
  /** Steel: per-key browser proxy (masked). */
  browserProxyUrlMasked?: string;
  cooledUntil: number;
  cooldownReason?: string;
  lastUsedAt?: number;
  lastOkAt?: number;
  failCount: number;
}

export interface StatusRow {
  id: string;
  label: string;
  homepage: string;
  signupUrl: string;
  capabilities: string[];
  supportedCapabilities?: string[];
  keylessCapabilities?: string[];
  keyless: "no" | "ip";
  notes?: string;
  extraFields: { key: string; label: string; required?: boolean }[];
  enabled: boolean;
  searchEnabled: boolean;
  fetchEnabled: boolean;
  serpEnabled: boolean;
  searchAvailable: boolean;
  fetchAvailable: boolean;
  serpAvailable: boolean;
  searchEligible: boolean;
  fetchEligible: boolean;
  serpEligible: boolean;
  searchPosition: number;
  fetchPosition: number;
  serpPosition: number;
  mapsEnabled: boolean;
  aiEnabled: boolean;
  emailEnabled: boolean;
  mapsAvailable: boolean;
  aiAvailable: boolean;
  emailAvailable: boolean;
  mapsEligible: boolean;
  aiEligible: boolean;
  emailEligible: boolean;
  mapsPosition: number;
  aiPosition: number;
  emailPosition: number;
  browseEnabled: boolean;
  browseAvailable: boolean;
  browseEligible: boolean;
  browsePosition: number;
  aiPlatforms: string[];
  hasKey: boolean;
  keyCount: number;
  enabledKeyCount: number;
  keyMasked: string;
  keys: PublicKeyRow[];
  canCheckBalance: boolean;
  extrasSet: Record<string, boolean>;
  extrasPreview: Record<string, string>;
  monthlyLimit: number;
  used: EngineUsage;
  remote: RemoteQuota | null;
  remoteError?: string;
  remainingPct: number | null;
  lastError?: string;
  quota: QuotaStatus;
}

interface CacheEntry {
  at: number;
  quota: RemoteQuota | null;
  error?: string;
}

const remoteCache = new Map<string, CacheEntry>();
const REMOTE_TTL_MS = 5 * 60 * 1000;
type QuotaResult = { quota: RemoteQuota | null; error?: string };
interface PendingQuota {
  controller: AbortController;
  waiters: number;
  consumed: number;
  settled: boolean;
  promise: Promise<QuotaResult>;
}
const pendingQuotas = new Map<string, PendingQuota>();
let cacheGeneration = 0;

export function maskSingleKey(key: string): string {
  if (!key) return "";
  if (key.length <= 10) return `${key.slice(0, 2)}…${key.slice(-2)}`;
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

export function maskKey(key?: string): string {
  const keys = splitKeys(key);
  if (keys.length === 0) return "";
  if (keys.length === 1) return maskSingleKey(keys[0]);
  return `${keys.length} 把 Key (${maskSingleKey(keys[0])} 等)`;
}

export function maskExtraValue(field: string, value?: string): string {
  if (!value) return "";
  if (field === "proxyUrl" || /proxyurl$/i.test(field)) {
    try {
      const u = new URL(value);
      if (u.password) u.password = "***";
      return u.toString();
    } catch {
      return "已配置代理";
    }
  }
  return value;
}

export function clearRemoteQuotaCache(): void {
  remoteCache.clear();
  cacheGeneration++;
  pendingQuotas.clear();
}

export async function fetchRemoteQuotaCached(
  adapter: EngineAdapter,
  ctx: EngineContext,
): Promise<{ quota: RemoteQuota | null; error?: string }> {
  if (!adapter.remoteQuota || !ctx.apiKey) return { quota: null };
  ctx.signal?.throwIfAborted();
  const key = cacheKey(adapter, ctx);
  const cached = remoteCache.get(key);
  if (cached && Date.now() - cached.at < REMOTE_TTL_MS) {
    return { quota: cached.quota, error: cached.error };
  }
  let pending = pendingQuotas.get(key);
  if (!pending) {
    const generation = cacheGeneration;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    const entry: PendingQuota = { controller, waiters: 0, consumed: 0, settled: false, promise: Promise.resolve({ quota: null }) };
    pendingQuotas.set(key, entry);
    entry.promise = (async (): Promise<QuotaResult> => {
      try {
        const snapshot = await abortable(Promise.resolve().then(() => {
          signal.throwIfAborted();
          return adapter.remoteQuota!({ ...ctx, signal });
        }), signal);
        const quota = addConsumption(snapshot, entry.consumed);
        if (cacheGeneration === generation && pendingQuotas.get(key) === entry) remoteCache.set(key, { at: Date.now(), quota });
        return { quota };
      } catch (err) {
        if (controller.signal.aborted) throw controller.signal.reason;
        const error = err instanceof Error ? err.message : String(err);
        if (cacheGeneration === generation && pendingQuotas.get(key) === entry) remoteCache.set(key, { at: Date.now(), quota: null, error });
        return { quota: null, error };
      } finally {
        entry.settled = true;
        if (pendingQuotas.get(key) === entry) pendingQuotas.delete(key);
      }
    })();
    pending = entry;
  }
  pending.waiters++;
  try {
    return await abortable(pending.promise, ctx.signal);
  } finally {
    pending.waiters--;
    if (pending.waiters === 0 && !pending.settled) {
      if (pendingQuotas.get(key) === pending) pendingQuotas.delete(key);
      pending.controller.abort(new Error("No waiting quota callers"));
    }
  }
}

export async function buildStatus(
  cfg: PolyConfig,
  usage: UsageStore,
  adapters: EngineAdapter[],
): Promise<StatusRow[]> {
  const searchPos = new Map(cfg.engines.map((e, i) => [e.id, i] as const));
  const fetchPos = new Map(cfg.fetchOrder.map((id, i) => [id, i] as const));
  const serpPos = new Map((cfg.serpOrder ?? []).map((id, i) => [id, i] as const));
  const extraPos = {
    maps: new Map((cfg.mapsOrder ?? []).map((id, i) => [id, i] as const)),
    ai: new Map((cfg.aiOrder ?? []).map((id, i) => [id, i] as const)),
    email: new Map((cfg.emailOrder ?? []).map((id, i) => [id, i] as const)),
    browse: new Map((cfg.browseOrder ?? []).map((id, i) => [id, i] as const)),
  };

  const rows = adapters.map(async (adapter): Promise<StatusRow> => {
    const meta = adapter.meta;
    const e = cfg.engines.find((x) => x.id === meta.id) ?? { id: meta.id, enabled: false, keys: [] };
    const used = usage.get(meta.id);
    const keyEntries = e.keys ?? [];
    const enabledKeys = keyEntries.filter((k) => k.enabled && k.key.trim());
    const hasKey = enabledKeys.length > 0;
    const monthlyLimit = !hasKey ? 0 : cfg.settings.monthlyLimits[meta.id] ?? meta.monthlyFree;

    const { quota, error } = await fetchRemoteQuotaCached(adapter, {
      apiKey: e.apiKey,
      keys: e.keys,
      extra: e.extra,
    });

    const publicKeys: PublicKeyRow[] = keyEntries.map((k, idx) => {
      const rt = getKeyRuntime(meta.id, k.key);
      let info: ReturnType<NonNullable<typeof adapter.keyInfo>> = {};
      try {
        info = adapter.keyInfo?.(k) ?? {};
      } catch {
        info = {};
      }
      return {
        id: k.id,
        label: k.label || `Key #${idx + 1}`,
        keyMasked: maskSingleKey(k.key),
        enabled: k.enabled,
        proxyUrlMasked: maskExtraValue("proxyUrl", k.proxyUrl),
        baseUrl: k.baseUrl || "",
        balance: info.balance ?? k.balance ?? null,
        ...(k.aiDailyLimit !== undefined ? { aiDailyLimit: k.aiDailyLimit } : {}),
        ...(k.browserProxyUrl ? { browserProxyUrlMasked: maskExtraValue("proxyUrl", k.browserProxyUrl) } : {}),
        ...(info.aiQuota ? { aiQuota: info.aiQuota } : {}),
        cooledUntil: rt.cooledUntil,
        cooldownReason: rt.reason,
        lastUsedAt: rt.lastUsedAt,
        lastOkAt: rt.lastOkAt,
        failCount: rt.failCount,
      };
    });

    const searchEnabled = isCapabilityEnabled(e, "search") && meta.capabilities.includes("search");
    const fetchEnabled = isCapabilityEnabled(e, "fetch") && meta.capabilities.includes("fetch");
    const serpEnabled = isCapabilityEnabled(e, "serp") && meta.capabilities.includes("serp");
    const searchAvailable = meta.capabilities.includes("search") && hasAvailableCredentials(adapter, e, "search");
    const fetchAvailable = meta.capabilities.includes("fetch") && hasAvailableCredentials(adapter, e, "fetch");
    const serpAvailable = meta.capabilities.includes("serp") && hasAvailableCredentials(adapter, e, "serp");
    const extra = Object.fromEntries(
      (["maps", "ai", "email", "browse"] as const).flatMap((k) => {
        const supported = meta.capabilities.includes(k);
        const en = supported && isCapabilityEnabled(e, k);
        const av = supported && hasAvailableCredentials(adapter, e, k);
        return [
          [`${k}Enabled`, en],
          [`${k}Available`, av],
          [`${k}Eligible`, en && av],
          [`${k}Position`, extraPos[k].has(meta.id) ? (extraPos[k].get(meta.id) as number) : -1],
        ];
      }),
    ) as Pick<StatusRow, "mapsEnabled" | "aiEnabled" | "emailEnabled" | "mapsAvailable" | "aiAvailable" | "emailAvailable" | "mapsEligible" | "aiEligible" | "emailEligible" | "mapsPosition" | "aiPosition" | "emailPosition" | "browseEnabled" | "browseAvailable" | "browseEligible" | "browsePosition">;

    return {
      id: meta.id,
      label: meta.label,
      homepage: meta.homepage,
      signupUrl: meta.signupUrl,
      capabilities: !hasKey && meta.keylessCapabilities ? meta.keylessCapabilities : meta.capabilities,
      supportedCapabilities: meta.capabilities,
      keylessCapabilities: meta.keyless === "ip" ? meta.keylessCapabilities ?? meta.capabilities : [],
      keyless: meta.keyless,
      notes: meta.notes,
      extraFields: meta.extraFields ?? [],
      enabled: e.enabled,
      searchEnabled,
      fetchEnabled,
      serpEnabled,
      searchAvailable,
      fetchAvailable,
      serpAvailable,
      searchEligible: searchEnabled && searchAvailable,
      fetchEligible: fetchEnabled && fetchAvailable,
      serpEligible: serpEnabled && serpAvailable,
      searchPosition: searchPos.get(meta.id) ?? -1,
      fetchPosition: fetchPos.has(meta.id) ? (fetchPos.get(meta.id) as number) : -1,
      serpPosition: serpPos.has(meta.id) ? (serpPos.get(meta.id) as number) : -1,
      ...extra,
      aiPlatforms: meta.aiPlatforms ?? [],
      hasKey,
      keyCount: keyEntries.length,
      enabledKeyCount: enabledKeys.length,
      keyMasked: maskKey(e.apiKey),
      keys: publicKeys,
      canCheckBalance: typeof adapter.checkKeyBalance === "function",
      extrasSet: Object.fromEntries(
        (meta.extraFields ?? []).map((f) => [f.key, Boolean(e.extra?.[f.key])]),
      ),
      extrasPreview: Object.fromEntries(
        (meta.extraFields ?? [])
          .filter((f) => Boolean(e.extra?.[f.key]))
          .map((f) => [f.key, maskExtraValue(f.key, e.extra?.[f.key])]),
      ),
      monthlyLimit,
      used,
      remote: quota,
      remoteError: error,
      remainingPct: remainingPct(quotaStatus(adapter, { apiKey: e.apiKey }, cfg, usage, quota)),
      quota: quotaStatus(adapter, { apiKey: e.apiKey }, cfg, usage, quota),
      lastError: used.lastError,
    };
  });

  return Promise.all(rows);
}

function cacheKey(adapter: EngineAdapter, ctx: EngineContext): string {
  return adapter.meta.id + ':' + createHash('sha256').update(JSON.stringify([ctx.apiKey, ctx.keys?.map((k) => [k.id, k.baseUrl, k.enabled]), ctx.extra])).digest('hex');
}

export function recordRemoteConsumption(adapter: EngineAdapter, ctx: EngineContext, units: number): void {
  if (!Number.isFinite(units) || units <= 0) return;
  const key = cacheKey(adapter, ctx);
  const pending = pendingQuotas.get(key);
  if (pending) pending.consumed += units;
  const entry = remoteCache.get(key);
  if (entry?.quota) entry.quota = addConsumption(entry.quota, units);
}

function addConsumption(q: RemoteQuota, units: number): RemoteQuota {
  if (!units || !q.limit || (q.used === undefined && q.remaining === undefined)) return q;
  const used = (q.used ?? q.limit - q.remaining!) + units;
  return { ...q, used, remaining: Math.max(0, q.limit - used), estimated: true };
}
