import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { KeyEntry } from "./types.js";
import { normalizePools, normalizeProxySettings, type ProxyPool, type ProxySettings } from "./proxy/config.js";

export type RoutingMode = "priority" | "round-robin";

export interface EngineConfig {
  id: string;
  enabled: boolean;
  searchEnabled?: boolean;
  fetchEnabled?: boolean;
  serpEnabled?: boolean;
  mapsEnabled?: boolean;
  aiEnabled?: boolean;
  emailEnabled?: boolean;
  browseEnabled?: boolean;
  /** Legacy comma-separated key string; auto-migrated into `keys` and kept in sync for backward compatibility. */
  apiKey?: string;
  /** Structured per-key pool with individual label, toggle, proxy, optional baseUrl, and cached balance. */
  keys?: KeyEntry[];
  extra?: Record<string, string>;
}

export interface Settings {
  port: number;
  token: string;
  routingMode?: RoutingMode;
  monthlyLimits: Record<string, number>;
  dailyLimits?: Record<string, number>;
  strictFreeMode?: boolean;
  requestTimeoutMs?: number;
  /** Per-capability total request timeouts in seconds (5..300). */
  searchTimeoutSec?: number;
  fetchTimeoutSec?: number;
  serpTimeoutSec?: number;
  /** Maps / AI answer / email verification total timeouts in seconds (5..300). AI answers take ~15-120s (default 200). */
  mapsTimeoutSec?: number;
  aiTimeoutSec?: number;
  emailTimeoutSec?: number;
  /** Browse (rendered page fetch via a cloud browser) total timeout in seconds (5..300, default 90). */
  browseTimeoutSec?: number;
  /** Per AI platform switch (chatgpt, copilot, gemini, ...); missing = enabled. */
  aiPlatforms?: Record<string, boolean>;
  defaultNumResults?: number | null;
}

export interface PolyConfig {
  version: 1;
  engines: EngineConfig[];
  fetchOrder: string[];
  serpOrder?: string[];
  mapsOrder?: string[];
  aiOrder?: string[];
  emailOrder?: string[];
  browseOrder?: string[];
  /** Optional per-platform AI engine order; a platform without an entry uses aiOrder. */
  aiPlatformOrder?: Record<string, string[]>;
  settings: Settings;
  /** Residential proxy pools for the lease API / relay (passwords stay server-side). */
  proxyPools?: ProxyPool[];
  /** Relay gateway + lease defaults. */
  proxy?: ProxySettings;
}

export function configDir(): string {
  const explicit = process.env.SEARCH2API_HOME || process.env.SEARCH_ROTATION_HOME;
  if (explicit) return explicit;
  const dir = path.join(os.homedir(), ".config", "search2api");
  // Installs created before the rename keep working: reuse the legacy directory until it is moved.
  const legacy = path.join(os.homedir(), ".config", "web-research-hub");
  if (!fs.existsSync(dir) && fs.existsSync(legacy)) return legacy;
  return dir;
}

export interface ConfigDefaults {
  knownIds: string[];
  searchOrder: string[];
  fetchOrder: string[];
  serpOrder?: string[];
  mapsOrder?: string[];
  aiOrder?: string[];
  emailOrder?: string[];
  browseOrder?: string[];
  defaultEnabled: Record<string, boolean>;
  defaultSearchEnabled?: Record<string, boolean>;
  defaultFetchEnabled?: Record<string, boolean>;
  defaultSerpEnabled?: Record<string, boolean>;
  defaultMapsEnabled?: Record<string, boolean>;
  defaultAiEnabled?: Record<string, boolean>;
  defaultEmailEnabled?: Record<string, boolean>;
  defaultBrowseEnabled?: Record<string, boolean>;
  requiredKeyIds?: string[];
}

export function makeKeyId(engineId: string, key: string): string {
  return "k_" + createHash("sha256").update(`${engineId}:${key}`).digest("hex").slice(0, 10);
}

function splitRawKeys(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function syncEngineKeys(engine: EngineConfig): EngineConfig {
  const seen = new Set<string>();
  const normalized: KeyEntry[] = [];

  if (Array.isArray(engine.keys) && engine.keys.length > 0) {
    for (const raw of engine.keys) {
      if (!raw || typeof raw.key !== "string" || !raw.key.trim()) continue;
      const key = raw.key.trim();
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push({
        id: typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : makeKeyId(engine.id, key),
        label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : undefined,
        key,
        enabled: raw.enabled !== false,
        proxyUrl: typeof raw.proxyUrl === "string" && raw.proxyUrl.trim() ? raw.proxyUrl.trim() : undefined,
        baseUrl: typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? raw.baseUrl.trim() : undefined,
        balance: raw.balance && typeof raw.balance === "object" ? raw.balance : undefined,
        ...(typeof raw.browserProxyUrl === "string" && raw.browserProxyUrl.trim() ? { browserProxyUrl: raw.browserProxyUrl.trim() } : {}),
        ...(raw.aiDailyLimit === null || (typeof raw.aiDailyLimit === "number" && Number.isInteger(raw.aiDailyLimit) && raw.aiDailyLimit >= 0)
          ? { aiDailyLimit: raw.aiDailyLimit }
          : {}),
      });
    }
  } else if (engine.apiKey) {
    const baseUrl = engine.extra?.baseUrl?.trim() || undefined;
    const rawList = splitRawKeys(engine.apiKey);
    rawList.forEach((key, idx) => {
      if (seen.has(key)) return;
      seen.add(key);
      normalized.push({
        id: makeKeyId(engine.id, key),
        label: rawList.length > 1 ? `Key #${idx + 1}` : baseUrl ? "主池" : "主 Key",
        key,
        enabled: true,
        baseUrl,
      });
    });
  }

  engine.keys = normalized;
  const activeKeys = normalized.filter((k) => k.enabled).map((k) => k.key);
  engine.apiKey = activeKeys.length > 0 ? activeKeys.join(",") : normalized.length > 0 ? normalized.map((k) => k.key).join(",") : undefined;
  return engine;
}

export function normalizeConfig(raw: unknown, d: ConfigDefaults): PolyConfig {
  const known = new Set(d.knownIds);
  const rawEngines: EngineConfig[] = Array.isArray((raw as any)?.engines)
    ? (raw as any).engines
        .filter((e: any) => e && typeof e.id === "string" && known.has(e.id))
        .map((e: any): EngineConfig => {
          const enabled = typeof e.enabled === "boolean" ? e.enabled : d.defaultEnabled[e.id] ?? true;
          const base: EngineConfig = {
            id: e.id as string,
            enabled,
            searchEnabled: typeof e.searchEnabled === "boolean" ? e.searchEnabled : enabled,
            fetchEnabled: typeof e.fetchEnabled === "boolean" ? e.fetchEnabled : enabled,
            serpEnabled: typeof e.serpEnabled === "boolean" ? e.serpEnabled : d.defaultSerpEnabled?.[e.id] ?? enabled,
            mapsEnabled: typeof e.mapsEnabled === "boolean" ? e.mapsEnabled : d.defaultMapsEnabled?.[e.id] ?? false,
            aiEnabled: typeof e.aiEnabled === "boolean" ? e.aiEnabled : d.defaultAiEnabled?.[e.id] ?? false,
            emailEnabled: typeof e.emailEnabled === "boolean" ? e.emailEnabled : d.defaultEmailEnabled?.[e.id] ?? false,
            browseEnabled: typeof e.browseEnabled === "boolean" ? e.browseEnabled : d.defaultBrowseEnabled?.[e.id] ?? false,
            apiKey: typeof e.apiKey === "string" && e.apiKey.trim() ? e.apiKey.trim() : undefined,
            keys: Array.isArray(e.keys) ? e.keys : undefined,
            extra:
              e.extra && typeof e.extra === "object" && !Array.isArray(e.extra)
                ? (Object.fromEntries(
                    Object.entries(e.extra).filter(([, v]) => typeof v === "string"),
                  ) as Record<string, string>)
                : undefined,
          };
          return syncEngineKeys(base);
        })
    : [];
  const have = new Set(rawEngines.map((e) => e.id));
  for (const id of d.knownIds) {
    if (!have.has(id)) {
      const enabled = d.defaultEnabled[id] ?? true;
      rawEngines.push(
        syncEngineKeys({
          id,
          enabled,
          searchEnabled: d.defaultSearchEnabled?.[id] ?? enabled,
          fetchEnabled: d.defaultFetchEnabled?.[id] ?? enabled,
          serpEnabled: d.defaultSerpEnabled?.[id] ?? false,
          mapsEnabled: d.defaultMapsEnabled?.[id] ?? false,
          aiEnabled: d.defaultAiEnabled?.[id] ?? false,
          emailEnabled: d.defaultEmailEnabled?.[id] ?? false,
          browseEnabled: d.defaultBrowseEnabled?.[id] ?? false,
        }),
      );
    }
  }

  const fetchSet = new Set(d.fetchOrder);
  const fo: string[] = Array.isArray((raw as any)?.fetchOrder)
    ? (raw as any).fetchOrder.filter((id: unknown) => typeof id === "string" && fetchSet.has(id as string))
    : [];
  for (const id of d.fetchOrder) {
    if (!fo.includes(id)) fo.push(id);
  }

  const defaultSerpOrder = d.serpOrder ?? [];
  const serpSet = new Set(defaultSerpOrder);
  const so: string[] = Array.isArray((raw as any)?.serpOrder)
    ? (raw as any).serpOrder.filter((id: unknown) => typeof id === "string" && serpSet.has(id as string))
    : [];
  for (const id of defaultSerpOrder) {
    if (!so.includes(id)) so.push(id);
  }

  const normalizeOrder = (rawOrder: unknown, defaults: string[]): string[] => {
    const allowed = new Set(defaults);
    const out: string[] = Array.isArray(rawOrder)
      ? rawOrder.filter((id: unknown): id is string => typeof id === "string" && allowed.has(id))
      : [];
    for (const id of defaults) if (!out.includes(id)) out.push(id);
    return [...new Set(out)];
  };
  const mapsOrder = normalizeOrder((raw as any)?.mapsOrder, d.mapsOrder ?? []);
  const aiOrder = normalizeOrder((raw as any)?.aiOrder, d.aiOrder ?? []);
  const emailOrder = normalizeOrder((raw as any)?.emailOrder, d.emailOrder ?? []);
  const browseOrder = normalizeOrder((raw as any)?.browseOrder, d.browseOrder ?? []);
  const rawPlatformOrder = (raw as any)?.aiPlatformOrder;
  const aiPlatformOrder: Record<string, string[]> = {};
  if (rawPlatformOrder && typeof rawPlatformOrder === "object" && !Array.isArray(rawPlatformOrder)) {
    const allowed = new Set(d.aiOrder ?? []);
    for (const [platform, list] of Object.entries(rawPlatformOrder)) {
      if (!/^[a-z0-9_-]{1,32}$/.test(platform) || !Array.isArray(list)) continue;
      const clean = [...new Set(list.filter((id: unknown): id is string => typeof id === "string" && allowed.has(id)))];
      if (clean.length) aiPlatformOrder[platform] = clean;
    }
  }

  const seen = new Set<string>();
  const engines = rawEngines.filter((e) => {
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
  for (const engine of engines) {
    const hasEnabledKey = (engine.keys ?? []).some((k) => k.enabled);
    if (d.requiredKeyIds?.includes(engine.id) && !hasEnabledKey) {
      engine.enabled = false;
    }
  }
  const s = (raw as any)?.settings ?? {};
  const rawLimits =
    s.monthlyLimits && typeof s.monthlyLimits === "object" && !Array.isArray(s.monthlyLimits)
      ? s.monthlyLimits
      : {};
  const monthlyLimits: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawLimits)) {
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) monthlyLimits[k] = v;
  }
  const proxyPools = normalizePools((raw as any)?.proxyPools);
  const proxy = normalizeProxySettings((raw as any)?.proxy);
  const routingMode: RoutingMode = s.routingMode === "round-robin" ? "round-robin" : "priority";
  const clampSec = (v: unknown, fallback: number): number => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 5 && n <= 300 ? n : fallback;
  };
  const legacyTimeoutMs =
    Number.isInteger(s.requestTimeoutMs) && s.requestTimeoutMs >= 1000 && s.requestTimeoutMs <= 300_000
      ? s.requestTimeoutMs
      : 45_000;
  return {
    version: 1,
    engines,
    fetchOrder: fo,
    serpOrder: so,
    mapsOrder,
    aiOrder,
    emailOrder,
    browseOrder,
    ...(Object.keys(aiPlatformOrder).length ? { aiPlatformOrder } : {}),
    ...(proxyPools.length ? { proxyPools } : {}),
    ...(proxy && Object.keys(proxy).length ? { proxy } : {}),
    settings: {
      port: Number.isInteger(s.port) && s.port >= 1024 && s.port <= 65535 ? s.port : 6277,
      token: typeof s.token === "string" ? s.token : "",
      routingMode,
      monthlyLimits,
      dailyLimits: Object.fromEntries(
        Object.entries(s.dailyLimits ?? {}).filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v >= 0),
      ) as Record<string, number>,
      strictFreeMode: s.strictFreeMode === true,
      defaultNumResults:
        s.defaultNumResults === null
          ? null
          : Number.isInteger(s.defaultNumResults) && s.defaultNumResults >= 1 && s.defaultNumResults <= 20
            ? s.defaultNumResults
            : 5,
      requestTimeoutMs: legacyTimeoutMs,
      searchTimeoutSec: clampSec(s.searchTimeoutSec, 20),
      fetchTimeoutSec: clampSec(s.fetchTimeoutSec, Math.round(legacyTimeoutMs / 1000)),
      serpTimeoutSec: clampSec(s.serpTimeoutSec, 90),
      mapsTimeoutSec: clampSec(s.mapsTimeoutSec, 30),
      aiTimeoutSec: clampSec(s.aiTimeoutSec, 200),
      emailTimeoutSec: clampSec(s.emailTimeoutSec, 60),
      browseTimeoutSec: clampSec(s.browseTimeoutSec, 90),
      aiPlatforms: Object.fromEntries(
        Object.entries(s.aiPlatforms && typeof s.aiPlatforms === "object" && !Array.isArray(s.aiPlatforms) ? s.aiPlatforms : {}).filter(
          ([k, v]) => /^[a-z0-9_-]{1,32}$/.test(k) && typeof v === "boolean",
        ),
      ) as Record<string, boolean>,
    },
  };
}

export class ConfigStore {
  readonly dir: string;
  readonly file: string;

  constructor(dir: string = configDir()) {
    this.dir = dir;
    this.file = path.join(dir, "config.json");
  }

  load(d: ConfigDefaults): PolyConfig {
    fs.mkdirSync(this.dir, { recursive: true });
    if (!fs.existsSync(this.file)) {
      const cfg = normalizeConfig(null, d);
      this.save(cfg);
      return cfg;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch (err) {
      throw new Error(`Invalid config JSON at ${this.file}: ${(err as Error).message}`);
    }
    return normalizeConfig(raw, d);
  }

  save(cfg: PolyConfig): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* chmod optional */
    }
  }
}
