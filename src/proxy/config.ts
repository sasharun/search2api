/** Proxy pool + relay settings stored in config.json (`proxyPools`, `proxy`). Passwords never leave the server unmasked. */
import { detectVendor, getVendor, parseBaseUser, parseProxyLine, poolIdFor, poolTypeFor, POOL_TYPES, type PoolDefaults, type PoolType, type UpstreamProtocol } from "./vendors.js";

export interface PoolQuota {
  /** Remaining traffic (GB) the user read from the vendor dashboard at baselineAt. */
  baselineRemainingGB: number;
  baselineAt: string;
  /** Pool byte counter (relay + checks) at the moment the baseline was set. */
  baselineBytes?: number;
  /** True when the baseline is the user's estimate rather than an exact reading. */
  estimate?: boolean;
  /** Warn below this share of the baseline (default 0.1). */
  warnRatio?: number;
  source?: "manual" | "vendor-api";
}

export interface ProxyPool {
  id: string;
  label?: string;
  vendor: string;
  /** residential (default) | mobile | datacenter | isp; leases default to residential only. */
  type: PoolType;
  host: string;
  port: number;
  protocol: UpstreamProtocol;
  baseUser: string;
  password: string;
  defaults?: PoolDefaults;
  /** Overrides the vendor's username template (see vendors.ts placeholders). */
  userTemplate?: string;
  /** Overrides the vendor's password template (targeting in the password, e.g. Kookeey). */
  passTemplate?: string;
  sidStyle?: "alnum" | "digits";
  sticky?: boolean;
  rotating?: boolean;
  maxStickyMinutes?: number;
  enabled: boolean;
  /**
   * Lease order: leases walk the pools by ascending priority (1 = tried first) and fall through
   * to the next pool only when the current one fails. A pool without a priority ranks by its
   * position in config. New pools get max+1 (appended at the end).
   */
  priority?: number;
  /** 0 = never used for leases; any other value is ignored (order comes from priority). */
  weight: number;
  countries?: string[];
  quota?: PoolQuota;
  /** Vendor API key for the balance hook (masked in every response). */
  vendorApiKey?: string;
  addedAt?: string;
}

export interface ProxySettings {
  /** Start the relay gateway (default true when at least one pool exists). */
  relayEnabled?: boolean;
  relayHost?: string;
  relayPort?: number;
  /** Host/IP returned in proxy URLs (the server's public IP). */
  publicHost?: string;
  checkAttempts?: number;
  sessionRetries?: number;
  badIpTtlHours?: number;
  maxConnsPerLease?: number;
  quotaWarnRatio?: number;
  /** Lease expiry grace (seconds) during which the relay still accepts the lease. */
  graceSec?: number;
}

export const PROXY_DEFAULTS = {
  relayHost: "0.0.0.0",
  relayPort: 7900,
  /** Total self-check attempts per lease across all pools (the walk stops earlier when every pool was tried). */
  checkAttempts: 12,
  /** Fresh sessions tried on one pool for IP-level failures (bad-listed / excluded / datacenter IP, target probe) before moving on. */
  sessionRetries: 2,
  badIpTtlHours: 24,
  maxConnsPerLease: 64,
  quotaWarnRatio: 0.1,
  graceSec: 60,
};

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function normalizePool(raw: any): ProxyPool | null {
  if (!raw || typeof raw !== "object") return null;
  const host = str(raw.host);
  const port = Number(raw.port);
  const baseUser = str(raw.baseUser);
  const password = typeof raw.password === "string" ? raw.password : "";
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !baseUser || !password) return null;
  const vendor = getVendor(str(raw.vendor) ?? detectVendor(host, baseUser).id);
  const q = raw.quota;
  const quota: PoolQuota | undefined =
    q && typeof q === "object" && Number.isFinite(Number(q.baselineRemainingGB)) && str(q.baselineAt)
      ? {
          baselineRemainingGB: Number(q.baselineRemainingGB),
          baselineAt: String(q.baselineAt),
          ...(Number.isFinite(Number(q.baselineBytes)) ? { baselineBytes: Number(q.baselineBytes) } : {}),
          ...(q.estimate === true ? { estimate: true } : {}),
          ...(Number(q.warnRatio) > 0 && Number(q.warnRatio) < 1 ? { warnRatio: Number(q.warnRatio) } : {}),
          ...(q.source === "vendor-api" ? { source: "vendor-api" as const } : { source: "manual" as const }),
        }
      : undefined;
  return {
    id: str(raw.id) ?? poolIdFor(host, port, baseUser, password),
    ...(str(raw.label) ? { label: str(raw.label) } : {}),
    vendor: vendor.id,
    type: POOL_TYPES.includes(raw.type) ? raw.type : poolTypeFor(vendor.id, host),
    host,
    port,
    protocol: raw.protocol === "socks5" ? "socks5" : "http",
    baseUser,
    password,
    ...(raw.defaults && typeof raw.defaults === "object"
      ? {
          defaults: {
            ...(str(raw.defaults.quality) ? { quality: str(raw.defaults.quality) } : {}),
            ...(raw.defaults.strict === true ? { strict: true } : {}),
          },
        }
      : {}),
    ...(str(raw.userTemplate) ? { userTemplate: str(raw.userTemplate) } : {}),
    ...(str(raw.passTemplate) ? { passTemplate: str(raw.passTemplate) } : {}),
    ...(raw.sidStyle === "digits" || raw.sidStyle === "alnum" ? { sidStyle: raw.sidStyle } : {}),
    ...(typeof raw.sticky === "boolean" ? { sticky: raw.sticky } : {}),
    ...(typeof raw.rotating === "boolean" ? { rotating: raw.rotating } : {}),
    ...(Number.isInteger(raw.maxStickyMinutes) && raw.maxStickyMinutes >= 0 ? { maxStickyMinutes: raw.maxStickyMinutes } : {}),
    enabled: raw.enabled !== false,
    ...(Number.isFinite(Number(raw.priority)) && raw.priority !== null && raw.priority !== "" ? { priority: Number(raw.priority) } : {}),
    weight: Number.isFinite(Number(raw.weight)) && Number(raw.weight) >= 0 ? Number(raw.weight) : 1,
    ...(Array.isArray(raw.countries) && raw.countries.length
      ? { countries: raw.countries.filter((c: unknown) => typeof c === "string" && /^[a-z]{2}$/i.test(c)).map((c: string) => c.toLowerCase()) }
      : {}),
    ...(quota ? { quota } : {}),
    ...(str(raw.vendorApiKey) ? { vendorApiKey: str(raw.vendorApiKey) } : {}),
    ...(str(raw.addedAt) ? { addedAt: str(raw.addedAt) } : {}),
  };
}

export function normalizePools(raw: unknown): ProxyPool[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProxyPool[] = [];
  for (const r of raw) {
    const p = normalizePool(r);
    if (!p || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

export function normalizeProxySettings(raw: any): ProxySettings | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const int = (v: unknown, min: number, max: number) => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : undefined);
  const out: ProxySettings = {
    ...(typeof raw.relayEnabled === "boolean" ? { relayEnabled: raw.relayEnabled } : {}),
    ...(str(raw.relayHost) ? { relayHost: str(raw.relayHost) } : {}),
    ...(int(raw.relayPort, 1024, 65535) ? { relayPort: raw.relayPort } : {}),
    ...(str(raw.publicHost) ? { publicHost: str(raw.publicHost) } : {}),
    ...(int(raw.checkAttempts, 1, 30) ? { checkAttempts: raw.checkAttempts } : {}),
    ...(int(raw.sessionRetries, 1, 5) ? { sessionRetries: raw.sessionRetries } : {}),
    ...(typeof raw.badIpTtlHours === "number" && raw.badIpTtlHours > 0 && raw.badIpTtlHours <= 24 * 30 ? { badIpTtlHours: raw.badIpTtlHours } : {}),
    ...(int(raw.maxConnsPerLease, 1, 1024) ? { maxConnsPerLease: raw.maxConnsPerLease } : {}),
    ...(typeof raw.quotaWarnRatio === "number" && raw.quotaWarnRatio > 0 && raw.quotaWarnRatio < 1 ? { quotaWarnRatio: raw.quotaWarnRatio } : {}),
    ...(int(raw.graceSec, 0, 3600) !== undefined ? { graceSec: raw.graceSec } : {}),
  };
  return out;
}

/** Pools in lease order: ascending priority; a pool without one ranks by its config position (1-based), ties keep config order. */
export function orderPools(pools: ProxyPool[]): ProxyPool[] {
  return pools
    .map((p, i) => ({ p, i, k: p.priority ?? i + 1 }))
    .sort((a, b) => a.k - b.k || a.i - b.i)
    .map((x) => x.p);
}

/** Rewrite priorities as 1..n in the given order (ids not listed keep their relative order after the listed ones). */
export function reorderPools(pools: ProxyPool[], ids: string[]): ProxyPool[] {
  const cur = orderPools(pools);
  const listed = ids.map((id) => cur.find((p) => p.id === id || p.label === id)).filter((p): p is ProxyPool => Boolean(p));
  const seen = new Set(listed.map((p) => p.id));
  const out = [...listed, ...cur.filter((p) => !seen.has(p.id))];
  out.forEach((p, i) => (p.priority = i + 1));
  return out;
}

/** Next priority for a newly added pool (appended at the end). */
export function nextPriority(pools: ProxyPool[]): number {
  return pools.reduce((m, p, i) => Math.max(m, p.priority ?? i + 1), 0) + 1;
}

export interface PoolCaps {
  sticky: boolean;
  rotating: boolean;
  country: boolean;
  maxStickyMinutes: number;
}

export function poolCaps(p: ProxyPool): PoolCaps {
  const v = getVendor(p.vendor);
  return {
    sticky: p.sticky ?? v.supportsSticky,
    rotating: p.rotating ?? v.supportsRotating,
    country: v.supportsCountry || /\{cc\}|\{CC\}/.test(`${p.userTemplate ?? ""}${p.passTemplate ?? ""}`),
    maxStickyMinutes: p.maxStickyMinutes ?? (v.maxStickyMinutes || (p.sticky ? 30 : 0)),
  };
}

/** Turn pasted lines into pools (vendor auto-detected by host unless forced). Invalid lines are reported by number. */
export function poolsFromLines(
  text: string,
  opts: { vendor?: string; label?: string; protocol?: UpstreamProtocol; userTemplate?: string; passTemplate?: string } = {},
): { pools: ProxyPool[]; errors: string[] } {
  const pools: ProxyPool[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim() || line.trim().startsWith("#")) return;
    const parsed = parseProxyLine(line);
    if (!parsed) {
      errors.push(`line ${i + 1}: expected host:port:user:pass`);
      return;
    }
    const vendor = opts.vendor ? getVendor(opts.vendor) : detectVendor(parsed.host, parsed.user);
    const { base, defaults } = vendor.id === "generic" && !opts.userTemplate && !opts.passTemplate ? { base: parsed.user, defaults: {} } : parseBaseUser(parsed.user);
    const pool = normalizePool({
      vendor: vendor.id,
      host: parsed.host,
      port: parsed.port,
      protocol: opts.protocol ?? "http",
      baseUser: base,
      password: vendor.parsePass ? vendor.parsePass(parsed.pass) : parsed.pass,
      defaults,
      ...(opts.userTemplate ? { userTemplate: opts.userTemplate } : {}),
      ...(opts.passTemplate ? { passTemplate: opts.passTemplate } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      addedAt: new Date().toISOString(),
    });
    if (pool) pools.push(pool);
    else errors.push(`line ${i + 1}: invalid`);
  });
  return { pools, errors };
}

export function maskSecret(s: string | undefined): string | undefined {
  if (!s) return undefined;
  return s.length <= 4 ? "****" : `${s.slice(0, 2)}****${s.slice(-2)}`;
}
