/**
 * Proxy lease service: walks the pools strictly in the user's priority order, builds a per-lease
 * upstream username, self-checks the exit IP through the upstream (country, bad-IP list, hosting
 * flag, optional target probe), retries a fresh session on the same pool for IP-level failures and
 * falls through to the next pool when a pool fails (country, proxy error, quota), and hands out
 * relay credentials. Every lease starts again from the top of the list. Also: reports, release,
 * relay auth, connection accounting, stats and per-pool quota.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { PolyConfig } from "../config.js";
import { PROXY_DEFAULTS, maskSecret, orderPools, poolCaps, type ProxyPool, type ProxySettings } from "./config.js";
import type { CheckRecord, LeaseChecks, LeaseRecord, ProxyStore } from "./store.js";
import { getThrough, type MiniResponse, type UpstreamTarget } from "./upstream.js";
import { buildPass, buildUser, getVendor, normalizeCountry } from "./vendors.js";

export const GB = 1e9;

/** Every field is optional: `{}` (or no body) = US, sticky 30 min, pools in priority order. */
export const DEFAULT_LEASE_COUNTRY = "us";
export interface LeaseInput {
  /** 2-letter ISO code; omitted = "us"; "any" (or "*") = no country targeting. */
  country?: string;
  /** Optional filter by pool type (residential, mobile, datacenter, isp); default = every pool in order. */
  type?: string;
  sticky?: boolean;
  minutes?: number;
  protocol?: "http" | "socks5";
  pool?: string;
  vendor?: string;
  check?: boolean;
  target?: string;
  exclude?: string[];
  allowHosting?: boolean;
  maxAttempts?: number;
}

export class ProxyError extends Error {
  constructor(
    message: string,
    readonly code: "INVALID_INPUT" | "NO_POOL" | "CHECK_FAILED" | "NOT_FOUND",
    readonly attempts: LeaseAttempt[] = [],
  ) {
    super(message);
  }
}

export interface LeaseAttempt {
  poolId: string;
  poolLabel?: string;
  vendor: string;
  reason: string;
  exitIp?: string;
}

/** How a failed self-check is handled: `ip` = try a fresh session on the same pool; anything else = next pool. */
export type CheckFailKind = "ip" | "country" | "proxy" | "info";

export type Prober = (up: UpstreamTarget, url: string, opts?: { timeoutMs?: number; maxBytes?: number }) => Promise<MiniResponse>;

export interface ProxyServiceDeps {
  getConfig(): PolyConfig;
  saveConfig(cfg: PolyConfig): void;
  store: ProxyStore;
  probe?: Prober;
  now?: () => number;
}

interface IpInfo {
  ip: string;
  country?: string;
  city?: string;
  isp?: string;
  asn?: string;
  hosting: boolean | null;
  proxy: boolean | null;
}

const BLOCK_MARKERS = /(captcha|cf-chl|attention required|access denied|are you a robot|unusual traffic|request blocked|px-captcha|datadome)/i;

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function sessionId(style: "alnum" | "digits" | undefined): string {
  if (style === "digits") return String(randomInt(10_000_000, 99_999_999));
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 10; i++) s += abc[randomInt(abc.length)];
  return s;
}

function domainOf(target?: string): string | undefined {
  if (!target) return undefined;
  try {
    return new URL(/^https?:\/\//i.test(target) ? target : `https://${target}`).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

export class ProxyService {
  private readonly probe: Prober;
  private readonly now: () => number;
  /** Live relay connections per lease (concurrency cap). */
  readonly live = new Map<string, number>();

  constructor(private readonly deps: ProxyServiceDeps) {
    this.probe = deps.probe ?? getThrough;
    this.now = deps.now ?? Date.now;
  }

  get store(): ProxyStore {
    return this.deps.store;
  }

  settings(): Required<Omit<ProxySettings, "publicHost" | "relayEnabled">> & Pick<ProxySettings, "publicHost" | "relayEnabled"> {
    const s = this.deps.getConfig().proxy ?? {};
    return { ...PROXY_DEFAULTS, ...s } as never;
  }

  pools(): ProxyPool[] {
    return this.deps.getConfig().proxyPools ?? [];
  }

  upstreamFor(pool: ProxyPool, username: string, password?: string): UpstreamTarget {
    return { host: pool.host, port: pool.port, protocol: pool.protocol, username, password: password ?? pool.password };
  }

  /** Per-lease upstream credentials from the vendor / pool templates. */
  buildCredentials(pool: ProxyPool, input: { country?: string; sticky: boolean; minutes: number; sessionId: string }): { user: string; pass: string } {
    const vendor = getVendor(pool.vendor);
    const bi = { base: pool.baseUser, basePass: pool.password, country: input.country, sticky: input.sticky, minutes: input.minutes, sessionId: input.sessionId, defaults: pool.defaults };
    return { user: buildUser(vendor, bi, pool.userTemplate), pass: buildPass(vendor, bi, pool.passTemplate) };
  }

  /* ---------------- quota ---------------- */

  quotaView(pool: ProxyPool) {
    const q = pool.quota;
    if (!q) return null;
    const used = Math.max(0, this.store.poolBytes(pool.id) - (q.baselineBytes ?? 0));
    const remainingBytes = q.baselineRemainingGB * GB - used;
    const ratio = q.baselineRemainingGB > 0 ? remainingBytes / (q.baselineRemainingGB * GB) : 0;
    const warnRatio = q.warnRatio ?? this.settings().quotaWarnRatio;
    return {
      baselineRemainingGB: q.baselineRemainingGB,
      baselineAt: q.baselineAt,
      estimate: q.estimate === true,
      source: q.source ?? "manual",
      usedSinceBaselineBytes: used,
      remainingGB: Math.round((remainingBytes / GB) * 10000) / 10000,
      remainingRatio: Math.round(ratio * 1000) / 1000,
      warn: ratio < warnRatio,
      exhausted: remainingBytes <= 1_000_000,
    };
  }

  setQuota(poolId: string, quota: { baselineRemainingGB: number; baselineAt?: string; estimate?: boolean; warnRatio?: number } | null): ProxyPool {
    const cfg = this.deps.getConfig();
    const pool = (cfg.proxyPools ?? []).find((p) => p.id === poolId);
    if (!pool) throw new ProxyError("unknown pool", "NOT_FOUND");
    if (quota === null) delete pool.quota;
    else {
      if (!(Number.isFinite(quota.baselineRemainingGB) && quota.baselineRemainingGB >= 0)) throw new ProxyError("baselineRemainingGB must be a number >= 0", "INVALID_INPUT");
      pool.quota = {
        baselineRemainingGB: quota.baselineRemainingGB,
        baselineAt: quota.baselineAt && !Number.isNaN(Date.parse(quota.baselineAt)) ? new Date(quota.baselineAt).toISOString() : new Date(this.now()).toISOString(),
        baselineBytes: this.store.poolBytes(poolId),
        ...(quota.estimate ? { estimate: true } : {}),
        ...(quota.warnRatio && quota.warnRatio > 0 && quota.warnRatio < 1 ? { warnRatio: quota.warnRatio } : {}),
        source: "manual",
      };
    }
    this.deps.saveConfig(cfg);
    return pool;
  }

  /** Vendor balance hook: re-baseline from the vendor API when the pool has a key and the vendor implements it. */
  async refreshBalance(poolId: string, signal?: AbortSignal): Promise<{ ok: boolean; remainingGB?: number; error?: string }> {
    const cfg = this.deps.getConfig();
    const pool = (cfg.proxyPools ?? []).find((p) => p.id === poolId);
    if (!pool) throw new ProxyError("unknown pool", "NOT_FOUND");
    const vendor = getVendor(pool.vendor);
    if (!vendor.balance) return { ok: false, error: `balance API not implemented for vendor ${vendor.id}` };
    if (!pool.vendorApiKey) return { ok: false, error: "pool has no vendorApiKey" };
    const gb = await vendor.balance({ baseUser: pool.baseUser, vendorApiKey: pool.vendorApiKey }, signal);
    if (gb === null) return { ok: false, error: "vendor returned no balance" };
    pool.quota = { baselineRemainingGB: gb, baselineAt: new Date(this.now()).toISOString(), baselineBytes: this.store.poolBytes(pool.id), source: "vendor-api" };
    this.deps.saveConfig(cfg);
    return { ok: true, remainingGB: gb };
  }

  poolView(p: ProxyPool) {
    const caps = poolCaps(p);
    const c = this.store.counter(p.id);
    return {
      id: p.id,
      label: p.label ?? null,
      vendor: p.vendor,
      type: p.type,
      vendorLabel: getVendor(p.vendor).label,
      host: p.host,
      port: p.port,
      protocol: p.protocol,
      baseUser: maskSecret(p.baseUser),
      password: maskSecret(p.password),
      defaults: p.defaults ?? {},
      userTemplate: p.userTemplate ?? null,
      template: p.userTemplate ?? getVendor(p.vendor).template,
      passTemplate: p.passTemplate ?? getVendor(p.vendor).passTemplate ?? null,
      caps,
      enabled: p.enabled,
      priority: orderPools(this.pools()).findIndex((x) => x.id === p.id) + 1 || null,
      weight: p.weight,
      countries: p.countries ?? null,
      vendorApiKey: maskSecret(p.vendorApiKey) ?? null,
      quota: this.quotaView(p),
      traffic: { up: c.up, down: c.down, checkBytes: c.checkBytes, conns: c.conns, connErrors: c.connErrors },
      addedAt: p.addedAt ?? null,
    };
  }

  /* ---------------- lease ---------------- */

  /** Pools usable for this lease, in strict priority order (no shuffling, no scoring). */
  candidates(input: { country?: string; pool?: string; vendor?: string; type?: string }): { pools: ProxyPool[]; skipped: string[] } {
    const wantType = input.type && input.type !== "any" ? input.type : undefined;
    const skipped: string[] = [];
    const pools = orderPools(this.pools()).filter((p) => {
      const caps = poolCaps(p);
      const why = !p.enabled
        ? "disabled"
        : input.pool && p.id !== input.pool && p.label !== input.pool
          ? null
          : input.vendor && p.vendor !== input.vendor
            ? null
            : wantType && (p.type ?? "residential") !== wantType
              ? null
              : input.country && !caps.country
                ? "no country targeting"
                : input.country && p.countries && !p.countries.includes(input.country)
                  ? `country ${input.country} not in allowlist`
                  : this.quotaView(p)?.exhausted
                    ? "quota exhausted"
                    : p.weight <= 0
                      ? "weight 0"
                      : "";
      if (why === null) return false;
      if (why) skipped.push(`${p.label ?? p.id}: ${why}`);
      return why === "";
    });
    return { pools, skipped };
  }

  private parseIpApi(r: MiniResponse): IpInfo | null {
    try {
      const j = JSON.parse(r.body);
      if (j.status && j.status !== "success") return null;
      if (!j.query) return null;
      return { ip: j.query, country: j.countryCode?.toLowerCase(), city: j.city, isp: j.isp, asn: j.as, hosting: typeof j.hosting === "boolean" ? j.hosting : null, proxy: typeof j.proxy === "boolean" ? j.proxy : null };
    } catch {
      return null;
    }
  }

  private parseIpinfo(r: MiniResponse): IpInfo | null {
    try {
      const j = JSON.parse(r.body);
      if (!j.ip) return null;
      return { ip: j.ip, country: j.country?.toLowerCase(), city: j.city, isp: j.org, asn: typeof j.org === "string" ? j.org.split(" ")[0] : undefined, hosting: null, proxy: null };
    } catch {
      return null;
    }
  }

  /** One self-check through the upstream. Returns info + bytes or a failure reason. */
  async selfCheck(
    up: UpstreamTarget,
    opts: { country?: string; target?: string; exclude?: Set<string>; allowHosting?: boolean },
  ): Promise<{ ok: boolean; reason?: string; kind?: CheckFailKind; info?: IpInfo; checks: LeaseChecks; bytes: number; sessionDead?: boolean }> {
    let bytes = 0;
    const t0 = this.now();
    const checks: LeaseChecks = { countryMatch: null, hosting: null, proxyFlag: null, blacklisted: false, targetOk: null, latencyMs: 0 };
    let info: IpInfo | null = null;
    let lastErr = "";
    const sources: [string, (r: MiniResponse) => IpInfo | null][] = [
      ["http://ip-api.com/json?fields=status,countryCode,city,isp,as,proxy,hosting,query", (r) => this.parseIpApi(r)],
      ["https://ipinfo.io/json", (r) => this.parseIpinfo(r)],
    ];
    for (const [url, parse] of sources) {
      try {
        const r = await this.probe(up, url, { timeoutMs: 15_000, maxBytes: 16_384 });
        bytes += r.bytesUp + r.bytesDown;
        info = r.status === 200 ? parse(r) : null;
        if (info) {
          checks.latencyMs = r.ms;
          break;
        }
        lastErr = `ip info HTTP ${r.status}`;
      } catch (e) {
        const err = e as Error & { sessionDead?: boolean; code?: string };
        bytes += 0;
        lastErr = err.message;
        // Proxy-level failures (auth, connect) are not fixed by another IP-info source.
        if (err.code && err.code !== "probe" && err.code !== "bad_response") return { ok: false, reason: lastErr, kind: "proxy", checks, bytes, sessionDead: err.sessionDead };
      }
    }
    if (!info) return { ok: false, reason: lastErr || "ip info unavailable", kind: "info", checks, bytes };
    checks.hosting = info.hosting;
    checks.proxyFlag = info.proxy;
    if (opts.country) checks.countryMatch = info.country === opts.country;
    const scope = domainOf(opts.target);
    // Without a target, an IP reported bad for any domain is refused too, so "report, then lease again" never returns it.
    checks.blacklisted = scope ? this.store.isBad(info.ip, scope) : this.store.isBadAny(info.ip);
    if (opts.country && !checks.countryMatch) return { ok: false, reason: `country mismatch (${info.country ?? "?"})`, kind: "country", info, checks, bytes };
    if (checks.blacklisted) return { ok: false, reason: "exit IP on bad list", kind: "ip", info, checks, bytes };
    if (opts.exclude?.has(info.ip)) return { ok: false, reason: "exit IP excluded by caller", kind: "ip", info, checks, bytes };
    if (info.hosting === true && !opts.allowHosting) return { ok: false, reason: "datacenter/hosting IP", kind: "ip", info, checks, bytes };
    if (opts.target) {
      try {
        const url = /^https?:\/\//i.test(opts.target) ? opts.target : `https://${opts.target}`;
        const r = await this.probe(up, url, { timeoutMs: 20_000, maxBytes: 32_768 });
        bytes += r.bytesUp + r.bytesDown;
        checks.targetOk = r.status > 0 && r.status < 400 && !BLOCK_MARKERS.test(r.body.slice(0, 32_768));
        if (!checks.targetOk) return { ok: false, reason: `target probe ${r.status}${BLOCK_MARKERS.test(r.body) ? " (block page)" : ""}`, kind: "ip", info, checks, bytes };
      } catch (e) {
        checks.targetOk = false;
        return { ok: false, reason: `target probe failed: ${(e as Error).message}`, kind: "ip", info, checks, bytes };
      }
    }
    checks.latencyMs = checks.latencyMs || this.now() - t0;
    return { ok: true, info, checks, bytes };
  }

  async lease(input: LeaseInput, reqHost?: string): Promise<Record<string, unknown>> {
    const country = input.country === undefined || input.country === null || input.country === "" ? DEFAULT_LEASE_COUNTRY : normalizeCountry(input.country);
    if (input.country && input.country !== "any" && input.country !== "*" && !country) throw new ProxyError("country must be a 2-letter ISO code (or 'any')", "INVALID_INPUT");
    const sticky = input.sticky !== false;
    const minutes = Math.max(1, Math.min(1440, Math.round(Number(input.minutes ?? 30)) || 30));
    const protocol = input.protocol === "socks5" ? "socks5" : "http";
    const check = input.check !== false;
    const s = this.settings();
    const maxAttempts = Math.max(1, Math.min(30, Math.round(Number(input.maxAttempts ?? s.checkAttempts)) || s.checkAttempts));
    const perPool = Math.max(1, s.sessionRetries);
    const { pools, skipped } = this.candidates({ country, pool: input.pool, vendor: input.vendor, type: input.type });
    if (!pools.length) throw new ProxyError(`no pool matches${skipped.length ? ` (${skipped.join("; ")})` : ""}`, "NO_POOL");
    const exclude = new Set((input.exclude ?? []).filter((x) => typeof x === "string"));
    const attempts: LeaseAttempt[] = [];
    // Strict priority walk: stay on a pool while its failures are IP-level (fresh session), move on otherwise.
    for (let pi = 0; pi < pools.length && attempts.length < maxAttempts; pi++) {
     const pool = pools[pi];
     for (let t = 0; t < perPool && attempts.length < maxAttempts; t++) {
      const caps = poolCaps(pool);
      const vendor = getVendor(pool.vendor);
      // The lease says what the pool really gives: a rotating-only pool serves sticky requests as sticky:false.
      const leaseSticky = sticky ? caps.sticky : !caps.rotating;
      const mins = leaseSticky ? Math.min(minutes, caps.maxStickyMinutes || minutes) : minutes;
      const sid = sessionId(pool.sidStyle ?? vendor.sidStyle);
      const creds = this.buildCredentials(pool, { country, sticky: leaseSticky, minutes: mins, sessionId: sid });
      const upstreamUser = creds.user;
      const up = this.upstreamFor(pool, upstreamUser, creds.pass);
      let res: Awaited<ReturnType<ProxyService["selfCheck"]>> | null = null;
      if (check) {
        res = await this.selfCheck(up, { country, target: input.target, exclude, allowHosting: input.allowHosting });
        const rec: CheckRecord = {
          ts: new Date(this.now()).toISOString(),
          poolId: pool.id,
          vendor: pool.vendor,
          ...(country ? { country } : {}),
          sticky: leaseSticky,
          ok: res.ok,
          ...(res.reason ? { reason: res.reason } : {}),
          ...(res.info ? { exitIp: res.info.ip, exitCountry: res.info.country, hosting: res.info.hosting, proxyFlag: res.info.proxy } : {}),
          ...(res.ok ? { latencyMs: res.checks.latencyMs } : {}),
          bytes: res.bytes,
        };
        this.store.addCheck(rec);
        if (!res.ok) {
          attempts.push({ poolId: pool.id, ...(pool.label ? { poolLabel: pool.label } : {}), vendor: pool.vendor, reason: res.reason ?? "failed", ...(res.info ? { exitIp: res.info.ip } : {}) });
          if (res.kind === "ip") continue;
          break;
        }
      }
      const i = attempts.length;
      const id = randomBytes(6).toString("hex");
      const password = randomBytes(18).toString("base64url");
      const created = this.now();
      const lease: LeaseRecord = {
        id,
        user: `s2a_${id}`,
        passHash: sha(password),
        poolId: pool.id,
        vendor: pool.vendor,
        ...(country ? { country } : {}),
        sticky: leaseSticky,
        minutes: mins,
        protocol,
        sessionId: sid,
        upstreamUser,
        ...(creds.pass !== pool.password ? { upstreamPass: creds.pass } : {}),
        createdAt: new Date(created).toISOString(),
        expiresAt: new Date(created + mins * 60_000).toISOString(),
        status: "active",
        ...(res?.info ? { exitIp: res.info.ip, exitCountry: res.info.country, city: res.info.city, isp: res.info.isp, asn: res.info.asn } : {}),
        ...(res ? { checks: res.checks } : {}),
        attempts: i + 1,
        ...(input.target ? { target: domainOf(input.target) } : {}),
        bytesUp: 0,
        bytesDown: 0,
        checkBytes: 0,
        conns: 0,
        connErrors: 0,
      };
      lease.checkBytes = res?.bytes ?? 0;
      this.store.addLease(lease);
      this.store.log({ type: "lease", leaseId: id, poolId: pool.id, vendor: pool.vendor, country, sticky: leaseSticky, minutes: mins, exitIp: lease.exitIp, attempts: i + 1, failed: attempts.map((a) => a.reason) });
      const host = s.publicHost || reqHost || "127.0.0.1";
      const port = s.relayPort;
      const enc = encodeURIComponent;
      const quota = this.quotaView(pool);
      return {
        ok: true,
        leaseId: id,
        proxyUrl: `${protocol === "socks5" ? "socks5h" : "http"}://${enc(lease.user)}:${enc(password)}@${host}:${port}`,
        httpUrl: `http://${enc(lease.user)}:${enc(password)}@${host}:${port}`,
        socks5Url: `socks5h://${enc(lease.user)}:${enc(password)}@${host}:${port}`,
        host,
        port,
        username: lease.user,
        password,
        protocol,
        sticky: leaseSticky,
        minutes: mins,
        expiresAt: lease.expiresAt,
        vendor: pool.vendor,
        poolType: pool.type,
        poolId: pool.id,
        poolLabel: pool.label ?? null,
        exitIp: lease.exitIp ?? null,
        requestedSticky: sticky,
        ...(leaseSticky ? {} : { exitIpNote: "rotating pool: every new connection may exit from a different IP; this is the IP seen by the self-check" }),
        ...(sticky && !leaseSticky ? { stickyNote: `sticky:false: served by ${pool.label ?? pool.vendor}, a rotating-only pool (first working pool in priority order); the exit IP can change on every connection` } : {}),
        ...(!sticky && leaseSticky ? { stickyNote: `sticky:true: ${pool.label ?? pool.vendor} has no rotating mode, so this lease keeps one session; lease again for a new IP` } : {}),
        priority: pi + 1,
        country: lease.exitCountry ?? country ?? null,
        city: lease.city ?? null,
        asn: lease.asn ?? null,
        isp: lease.isp ?? null,
        checks: lease.checks ?? null,
        attempts: i + 1,
        failedAttempts: attempts,
        ...(skipped.length ? { skippedPools: skipped } : {}),
        ...(quota?.warn ? { quotaWarning: `pool ${pool.label ?? pool.id} has ~${quota.remainingGB} GB left` } : {}),
      };
     }
    }
    throw new ProxyError(`no clean proxy after ${attempts.length} attempt(s) over ${new Set(attempts.map((x) => x.poolId)).size} of ${pools.length} pool(s)`, "CHECK_FAILED", attempts);
  }

  private effectiveStatus(l: LeaseRecord): LeaseRecord["status"] {
    if (l.status === "active" && Date.parse(l.expiresAt) + this.settings().graceSec * 1000 < this.now()) return "expired";
    return l.status;
  }

  leaseView(l: LeaseRecord) {
    const { passHash: _h, upstreamUser: _u, upstreamPass: _p, sessionId: _s, ...rest } = l;
    return { ...rest, status: this.effectiveStatus(l) };
  }

  getLease(id: string): LeaseRecord {
    const l = this.store.leases.get(id);
    if (!l) throw new ProxyError("unknown lease", "NOT_FOUND");
    return l;
  }

  report(id: string, body: { ok?: boolean; reason?: string; target?: string }) {
    const l = this.getLease(id);
    const ok = body.ok === true;
    const target = domainOf(body.target) ?? l.target;
    l.report = { ok, ...(body.reason ? { reason: String(body.reason).slice(0, 200) } : {}), ...(target ? { target } : {}), at: new Date(this.now()).toISOString() };
    let markedBad = false;
    if (!ok) {
      if (l.exitIp) {
        this.store.markBad(l.exitIp, target ?? "*", this.settings().badIpTtlHours * 3_600_000, body.reason, l.poolId);
        markedBad = true;
      }
      // Any failure report ends the lease; the agent simply leases again (the reported IP is excluded).
      if (l.status === "active") {
        l.status = "dead";
        l.deadReason = `reported: ${body.reason ?? "bad"}`.slice(0, 200);
      }
    }
    this.store.markDirty();
    this.store.log({ type: "report", leaseId: l.id, poolId: l.poolId, vendor: l.vendor, exitIp: l.exitIp, ok, reason: body.reason, target });
    return { ok: true, leaseId: l.id, status: this.effectiveStatus(l), markedBad, scope: target ?? "*" };
  }

  release(id: string) {
    const l = this.getLease(id);
    if (l.status === "active") l.status = "released";
    this.store.markDirty();
    this.store.log({ type: "release", leaseId: l.id, poolId: l.poolId });
    return { ok: true, leaseId: l.id, status: l.status };
  }

  listLeases(limit = 100, activeOnly = false) {
    const all = [...this.store.leases.values()].reverse();
    const rows = activeOnly ? all.filter((l) => this.effectiveStatus(l) === "active") : all;
    return rows.slice(0, Math.max(1, Math.min(1000, limit))).map((l) => this.leaseView(l));
  }

  /* ---------------- relay hooks ---------------- */

  /** Validate relay credentials; returns the lease and its upstream or a reason. */
  authenticate(user: string, pass: string): { lease: LeaseRecord; upstream: UpstreamTarget } | { error: string } {
    const l = this.store.byUser.get(user);
    const hash = Buffer.from(sha(pass));
    if (!l || !timingSafeEqual(Buffer.from(l.passHash), hash)) return { error: "bad credentials" };
    const st = this.effectiveStatus(l);
    if (st !== "active") return { error: `lease ${st}${l.deadReason ? `: ${l.deadReason}` : ""}` };
    const pool = this.pools().find((p) => p.id === l.poolId);
    if (!pool || !pool.enabled) return { error: "pool removed or disabled" };
    return { lease: l, upstream: this.upstreamFor(pool, l.upstreamUser, l.upstreamPass) };
  }

  connOpen(l: LeaseRecord): boolean {
    const n = this.live.get(l.id) ?? 0;
    if (n >= this.settings().maxConnsPerLease) return false;
    this.live.set(l.id, n + 1);
    return true;
  }

  connClose(l: LeaseRecord, info: { target: string; up: number; down: number; ms: number; error?: string; sessionDead?: boolean; kind: "connect" | "http" | "socks5"; client?: string }) {
    const n = (this.live.get(l.id) ?? 1) - 1;
    if (n <= 0) this.live.delete(l.id);
    else this.live.set(l.id, n);
    l.bytesUp += info.up;
    l.bytesDown += info.down;
    l.conns += 1;
    l.lastUsedAt = new Date(this.now()).toISOString();
    const c = this.store.counter(l.poolId);
    c.up += info.up;
    c.down += info.down;
    c.conns += 1;
    if (info.error) {
      l.connErrors += 1;
      c.connErrors += 1;
    }
    if (info.sessionDead && l.status === "active") {
      l.status = "dead";
      l.deadReason = info.error ?? "upstream session unavailable";
    }
    this.store.markDirty();
    this.store.log({
      type: "conn",
      leaseId: l.id,
      poolId: l.poolId,
      vendor: l.vendor,
      exitIp: l.exitIp,
      kind: info.kind,
      target: info.target,
      up: info.up,
      down: info.down,
      ms: info.ms,
      result: info.error ? "error" : "ok",
      ...(info.error ? { error: info.error } : {}),
      ...(info.sessionDead ? { leaseDead: true } : {}),
      ...(info.client ? { client: info.client } : {}),
    });
  }

  /* ---------------- stats ---------------- */

  stats(by: "pool" | "vendor" | "country" = "pool", sinceIso?: string) {
    const since = sinceIso && !Number.isNaN(Date.parse(sinceIso)) ? Date.parse(sinceIso) : 0;
    const pools = this.pools();
    const label = (poolId: string) => pools.find((p) => p.id === poolId)?.label ?? poolId;
    const keyOf = (x: { poolId: string; vendor: string; country?: string }) => (by === "vendor" ? x.vendor : by === "country" ? x.country ?? "any" : x.poolId);
    type G = {
      key: string;
      label?: string;
      leases: number;
      active: number;
      dead: number;
      checks: number;
      checkPass: number;
      failReasons: Record<string, number>;
      ips: Map<string, number>;
      reportsOk: number;
      reportsBad: number;
      bytesUp: number;
      bytesDown: number;
      checkBytes: number;
      conns: number;
      connErrors: number;
      latSum: number;
      latN: number;
      hosting: number;
      proxyFlag: number;
    };
    const groups = new Map<string, G>();
    const g = (k: string): G => {
      let x = groups.get(k);
      if (!x) {
        x = { key: k, leases: 0, active: 0, dead: 0, checks: 0, checkPass: 0, failReasons: {}, ips: new Map(), reportsOk: 0, reportsBad: 0, bytesUp: 0, bytesDown: 0, checkBytes: 0, conns: 0, connErrors: 0, latSum: 0, latN: 0, hosting: 0, proxyFlag: 0 };
        if (by === "pool") x.label = label(k);
        groups.set(k, x);
      }
      return x;
    };
    for (const c of this.store.checks()) {
      if (Date.parse(c.ts) < since) continue;
      const x = g(keyOf(c));
      x.checks++;
      x.checkBytes += c.bytes;
      if (c.ok) {
        x.checkPass++;
        if (c.latencyMs) {
          x.latSum += c.latencyMs;
          x.latN++;
        }
      } else {
        const r = (c.reason ?? "failed").replace(/\(.*?\)/g, "").trim().slice(0, 60);
        x.failReasons[r] = (x.failReasons[r] ?? 0) + 1;
      }
      if (c.exitIp) x.ips.set(c.exitIp, (x.ips.get(c.exitIp) ?? 0) + 1);
      if (c.hosting) x.hosting++;
      if (c.proxyFlag) x.proxyFlag++;
    }
    for (const l of this.store.leases.values()) {
      if (Date.parse(l.createdAt) < since) continue;
      const x = g(keyOf(l));
      x.leases++;
      const st = this.effectiveStatus(l);
      if (st === "active") x.active++;
      if (st === "dead") x.dead++;
      if (l.report) l.report.ok ? x.reportsOk++ : x.reportsBad++;
      x.bytesUp += l.bytesUp;
      x.bytesDown += l.bytesDown;
      x.conns += l.conns;
      x.connErrors += l.connErrors;
    }
    const rows = [...groups.values()].map((x) => {
      const ipTotal = [...x.ips.values()].reduce((a, b) => a + b, 0);
      return {
        key: x.key,
        ...(x.label ? { label: x.label } : {}),
        leases: x.leases,
        active: x.active,
        dead: x.dead,
        checks: x.checks,
        checkPass: x.checkPass,
        checkPassRate: x.checks ? Math.round((x.checkPass / x.checks) * 1000) / 1000 : null,
        failReasons: x.failReasons,
        uniqueIps: x.ips.size,
        duplicateIpRate: ipTotal ? Math.round((1 - x.ips.size / ipTotal) * 1000) / 1000 : null,
        hostingFlagged: x.hosting,
        proxyFlagged: x.proxyFlag,
        reports: x.reportsOk + x.reportsBad,
        reportFailRate: x.reportsOk + x.reportsBad ? Math.round((x.reportsBad / (x.reportsOk + x.reportsBad)) * 1000) / 1000 : null,
        bytesUp: x.bytesUp,
        bytesDown: x.bytesDown,
        checkBytes: x.checkBytes,
        conns: x.conns,
        connErrors: x.connErrors,
        avgCheckLatencyMs: x.latN ? Math.round(x.latSum / x.latN) : null,
      };
    });
    rows.sort((a, b) => b.leases - a.leases || b.checks - a.checks);
    return {
      ok: true,
      by,
      since: since ? new Date(since).toISOString() : null,
      groups: rows,
      badIps: this.store.badIpCount(),
      pools: orderPools(pools).map((p, i) => ({ id: p.id, label: p.label ?? null, priority: i + 1, vendor: p.vendor, type: p.type, enabled: p.enabled, quota: this.quotaView(p), traffic: this.store.counter(p.id) })),
    };
  }
}
