/**
 * Persistent proxy state: leases, self-check outcomes, bad-IP list and per-pool byte counters
 * (one JSON file, flushed on a short timer and at exit), plus a daily JSONL log of relay
 * connections and lease events. Nothing here ever holds a vendor password or lease password.
 */
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "../persistence.js";

export type LeaseStatus = "active" | "released" | "dead" | "expired";

export interface LeaseChecks {
  countryMatch: boolean | null;
  hosting: boolean | null;
  proxyFlag: boolean | null;
  blacklisted: boolean;
  targetOk: boolean | null;
  latencyMs: number;
}

export interface LeaseRecord {
  id: string;
  user: string;
  passHash: string;
  poolId: string;
  vendor: string;
  country?: string;
  sticky: boolean;
  minutes: number;
  protocol: "http" | "socks5";
  sessionId: string;
  /** Built upstream username; server-side only, never returned or logged. */
  upstreamUser: string;
  /** Built upstream password when the vendor targets via the password; server-side only. */
  upstreamPass?: string;
  createdAt: string;
  expiresAt: string;
  status: LeaseStatus;
  deadReason?: string;
  exitIp?: string;
  exitCountry?: string;
  city?: string;
  isp?: string;
  asn?: string;
  checks?: LeaseChecks;
  attempts: number;
  target?: string;
  bytesUp: number;
  bytesDown: number;
  checkBytes: number;
  conns: number;
  connErrors: number;
  lastUsedAt?: string;
  report?: { ok: boolean; reason?: string; target?: string; at: string };
}

export interface CheckRecord {
  ts: string;
  poolId: string;
  vendor: string;
  country?: string;
  sticky: boolean;
  ok: boolean;
  reason?: string;
  exitIp?: string;
  exitCountry?: string;
  hosting?: boolean | null;
  proxyFlag?: boolean | null;
  latencyMs?: number;
  bytes: number;
}

export interface PoolCounter {
  up: number;
  down: number;
  checkBytes: number;
  conns: number;
  connErrors: number;
}

interface StateFile {
  version: 1;
  leases: LeaseRecord[];
  checks: CheckRecord[];
  badIps: Record<string, { until: number; reason?: string; poolId?: string }>;
  counters: Record<string, PoolCounter>;
}

const MAX_LEASES = 5000;
const MAX_CHECKS = 20000;

export class ProxyStore {
  readonly file: string;
  readonly logDir: string;
  private state: StateFile;
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;
  readonly leases = new Map<string, LeaseRecord>();
  readonly byUser = new Map<string, LeaseRecord>();

  constructor(dir: string, private readonly flushMs = 5000) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "proxy-state.json");
    this.logDir = path.join(dir, "proxy-logs");
    this.state = { version: 1, leases: [], checks: [], badIps: {}, counters: {} };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (raw && raw.version === 1) {
        this.state = {
          version: 1,
          leases: Array.isArray(raw.leases) ? raw.leases : [],
          checks: Array.isArray(raw.checks) ? raw.checks : [],
          badIps: raw.badIps && typeof raw.badIps === "object" ? raw.badIps : {},
          counters: raw.counters && typeof raw.counters === "object" ? raw.counters : {},
        };
      }
    } catch {
      /* fresh state */
    }
    for (const l of this.state.leases) {
      this.leases.set(l.id, l);
      this.byUser.set(l.user, l);
    }
  }

  markDirty(): void {
    this.dirty = true;
    if (!this.timer && this.flushMs > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.flushMs);
      this.timer.unref?.();
    }
  }

  flush(): void {
    if (!this.dirty) return;
    this.dirty = false;
    this.state.leases = [...this.leases.values()].slice(-MAX_LEASES);
    if (this.state.checks.length > MAX_CHECKS) this.state.checks = this.state.checks.slice(-MAX_CHECKS);
    const now = Date.now();
    for (const [k, v] of Object.entries(this.state.badIps)) if (v.until <= now) delete this.state.badIps[k];
    try {
      atomicWriteFile(this.file, JSON.stringify(this.state));
    } catch (e) {
      console.error(`[search2api] proxy state flush failed: ${(e as Error).message}`);
    }
  }

  addLease(l: LeaseRecord): void {
    this.leases.set(l.id, l);
    this.byUser.set(l.user, l);
    if (this.leases.size > MAX_LEASES + 500) {
      for (const id of [...this.leases.keys()].slice(0, this.leases.size - MAX_LEASES)) {
        const old = this.leases.get(id)!;
        this.byUser.delete(old.user);
        this.leases.delete(id);
      }
    }
    this.markDirty();
  }

  addCheck(c: CheckRecord): void {
    this.state.checks.push(c);
    this.counter(c.poolId).checkBytes += c.bytes;
    this.markDirty();
  }

  checks(): CheckRecord[] {
    return this.state.checks;
  }

  counter(poolId: string): PoolCounter {
    return (this.state.counters[poolId] ??= { up: 0, down: 0, checkBytes: 0, conns: 0, connErrors: 0 });
  }

  /** All bytes this pool moved (relay up+down + self-check traffic). */
  poolBytes(poolId: string): number {
    const c = this.state.counters[poolId];
    return c ? c.up + c.down + c.checkBytes : 0;
  }

  markBad(ip: string, scope: string, ttlMs: number, reason?: string, poolId?: string): void {
    this.state.badIps[`${scope}|${ip}`] = { until: Date.now() + ttlMs, ...(reason ? { reason: reason.slice(0, 120) } : {}), ...(poolId ? { poolId } : {}) };
    this.markDirty();
  }

  isBad(ip: string, scope?: string): boolean {
    const now = Date.now();
    const g = this.state.badIps[`*|${ip}`];
    if (g && g.until > now) return true;
    if (scope) {
      const s = this.state.badIps[`${scope}|${ip}`];
      if (s && s.until > now) return true;
    }
    return false;
  }

  /** Bad for any scope (global or any domain): used when a lease names no target, so a reported IP is never handed out again. */
  isBadAny(ip: string): boolean {
    const now = Date.now();
    const suffix = `|${ip}`;
    for (const [k, v] of Object.entries(this.state.badIps)) if (k.endsWith(suffix) && v.until > now) return true;
    return false;
  }

  badIpCount(): number {
    const now = Date.now();
    return Object.values(this.state.badIps).filter((v) => v.until > now).length;
  }

  log(entry: Record<string, unknown>): void {
    try {
      fs.mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
      const day = new Date().toISOString().slice(0, 10);
      fs.appendFileSync(path.join(this.logDir, `proxy-${day}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
    } catch {
      /* logging is best effort */
    }
  }
}
