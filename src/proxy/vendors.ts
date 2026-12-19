/**
 * Proxy vendor adapters: detect a vendor from a pasted `host:port:user:pass` line, split the
 * pasted username into a base user plus pool defaults, and build a per-lease upstream username
 * (country / sticky minutes / session id). Adding a vendor = adding one VendorSpec below.
 */
import { createHash } from "node:crypto";

export type UpstreamProtocol = "http" | "socks5";
export type PoolType = "residential" | "mobile" | "datacenter" | "isp";
export const POOL_TYPES: PoolType[] = ["residential", "mobile", "datacenter", "isp"];

export interface PoolDefaults {
  /** Rainproxy `quality-high` and similar flags kept from the pasted username. */
  quality?: string;
  /** Rainproxy `strict-true`: keep the exact IP for the session, fail with 502 when it is offline. */
  strict?: boolean;
}

export interface BuildUserInput {
  base: string;
  /** Pool password without per-lease targeting (for vendors that put targeting in the password). */
  basePass?: string;
  country?: string;
  sticky: boolean;
  minutes: number;
  sessionId: string;
  defaults?: PoolDefaults;
}

/** Vendor balance hook: returns remaining traffic in GB from the vendor API, or null when unknown. */
export type VendorBalanceFetcher = (pool: { baseUser: string; vendorApiKey?: string }, signal?: AbortSignal) => Promise<number | null>;

export interface VendorSpec {
  id: string;
  label: string;
  /**
   * Username template. Placeholders: {base} {basePass} {cc} {CC} {sid} {min}/{ttlMin} {ttlSec} {quality} {strict}.
   * A `[...]` group is dropped when any placeholder inside it is empty; {sid}/{min}/{ttlSec}/{strict}
   * are empty for rotating leases, {cc} is empty when no country was asked for.
   */
  template: string;
  /** Optional password template (e.g. Kookeey: `{basePass}-{CC}-{sid}`); default = the pool password unchanged. */
  passTemplate?: string;
  /** Strip per-lease targeting from a pasted password to get the base password. */
  parsePass?(pass: string): string;
  /** Session id style: random lowercase alphanumerics (default) or digits only. */
  sidStyle?: "alnum" | "digits";
  supportsSticky: boolean;
  supportsRotating: boolean;
  supportsCountry: boolean;
  maxStickyMinutes: number;
  notes?: string;
  detect(host: string, user: string): boolean;
  /** Map an ISO country (lowercase) to the vendor's code. */
  countryCode?(cc: string): string;
  /** Pool type implied by the host (e.g. a vendor's mobile gateway); default residential. */
  poolType?(host: string): PoolType;
  /** Optional remaining-traffic lookup; not every vendor offers an API. */
  balance?: VendorBalanceFetcher;
}

/** Flags any known vendor puts after the base user; stripped to recover the base. */
const KNOWN_FLAG = /([-_])(country|region|state|city|zip|asn|session|sessid|sesstime|time|ttl|lifetime|quality|strict)[-_]([^-_]+)/i;

/** Strip known `-key-value` / `_key-value` tokens from a pasted username; quality/strict become pool defaults. */
export function parseBaseUser(user: string): { base: string; defaults: PoolDefaults } {
  let base = user;
  const defaults: PoolDefaults = {};
  for (let i = 0; i < 20; i++) {
    const m = KNOWN_FLAG.exec(base);
    if (!m) break;
    const key = m[2].toLowerCase();
    if (key === "quality") defaults.quality = m[3];
    if (key === "strict" && m[3].toLowerCase() === "true") defaults.strict = true;
    base = base.slice(0, m.index) + base.slice(m.index + m[0].length);
  }
  return { base, defaults };
}

/** Render a username template; `[...]` groups vanish when a placeholder inside is empty. */
export function renderTemplate(template: string, vars: Record<string, string | undefined>): string {
  // `{name}` or `{name|fallback}` (fallback used when the value is empty, e.g. `{cc|global}`).
  const sub = (s: string) => s.replace(/\{(\w+)(?:\|([^{}]*))?\}/g, (_, k: string, d?: string) => vars[k] || d || "");
  const withGroups = template.replace(/\[([^\[\]]*)\]/g, (_, inner: string) => {
    const names = [...inner.matchAll(/\{(\w+)(\|[^{}]*)?\}/g)].filter((m) => !m[2]).map((m) => m[1]);
    return names.every((n) => vars[n]) ? sub(inner) : "";
  });
  return sub(withGroups);
}

function templateVars(spec: Pick<VendorSpec, "countryCode">, input: BuildUserInput): Record<string, string> {
  const cc = input.country ? (spec.countryCode ? spec.countryCode(input.country) : input.country) : "";
  const min = input.sticky ? String(input.minutes) : "";
  return {
    base: input.base,
    basePass: input.basePass ?? "",
    cc,
    CC: cc.toUpperCase(),
    sid: input.sticky ? input.sessionId : "",
    min,
    ttlMin: min,
    ttlSec: input.sticky ? String(input.minutes * 60) : "",
    quality: input.defaults?.quality ?? "",
    strict: input.sticky && input.defaults?.strict ? "true" : "",
  };
}

export function buildUser(spec: Pick<VendorSpec, "template" | "countryCode">, input: BuildUserInput, template?: string): string {
  return renderTemplate(template || spec.template, templateVars(spec, input));
}

/** Per-lease upstream password: the pool password unless the vendor / pool has a password template. */
export function buildPass(spec: Pick<VendorSpec, "passTemplate" | "countryCode">, input: BuildUserInput & { basePass: string }, template?: string): string {
  const t = template || spec.passTemplate;
  return t ? renderTemplate(t, templateVars(spec, input)) : input.basePass;
}

const rainproxy: VendorSpec = {
  id: "rainproxy",
  label: "Rainproxy Premium Residential",
  template: "{base}[-country-{cc}][-quality-{quality}][-time-{min}-session-{sid}][-strict-{strict}]",
  supportsSticky: true,
  supportsRotating: true,
  supportsCountry: true,
  maxStickyMinutes: 1440,
  notes: "ports 1111 HTTP, 2222 SOCKS5, 3333 both (verified 2026-12-19); strict-true -> 502 x-proxy-error: strict-session-unavailable",
  detect: (host) => /(^|\.)rainproxy\.io$/i.test(host),
  countryCode: (cc) => (cc === "gb" ? "uk" : cc),
  // Balance hook not implemented yet: b2.rainproxy.io/api/v1 (Bearer rpc_ key) exposes plans / remaining traffic.
};

const nyxonBudget: VendorSpec = {
  id: "nyxon-budget",
  label: "Nyxon Residential Budget",
  template: "{base}[-country-{cc}]",
  supportsSticky: false,
  supportsRotating: true,
  supportsCountry: true,
  maxStickyMinutes: 0,
  notes: "rotating only (new IP per connection); HTTP 6969, SOCKS5 9696 (each port also accepts the other protocol, verified 2026-12-19)",
  detect: (host) => /^budget\.gw\.nyxon\.sh$/i.test(host),
};

const nyxon: VendorSpec = {
  id: "nyxon",
  label: "Nyxon Residential",
  template: "{base}[-country-{cc}][-session-{sid}-time-{ttlSec}]",
  supportsSticky: true,
  supportsRotating: true,
  supportsCountry: true,
  maxStickyMinutes: 1440,
  notes: "geo.gw.nyxon.sh HTTP 8080 / SOCKS5 1080; session time is in seconds",
  detect: (host) => /(^|\.)nyxon\.sh$/i.test(host) && !/^budget\./i.test(host),
};

/** UDP residential products of SerpProxies / Loopway: underscore-separated flags; `_country-xx` verified 2026-12-19. */
function udpResidential(id: string, label: string, detect: (host: string) => boolean): VendorSpec {
  return {
    id,
    label,
    template: "{base}[_country-{cc}][_session-{sid}_sesstime-{min}]",
    supportsSticky: true,
    supportsRotating: false,
    supportsCountry: true,
    maxStickyMinutes: 30,
    notes: "BASE_country-xx_session-ID_sesstime-MIN; one port speaks HTTP and SOCKS5; hyphen-joined country is rejected with 407 (verified 2026-12-19)",
    detect,
  };
}

const serpproxiesUdp = udpResidential("serpproxies-udp", "SerpProxies UDP Residential", (h) => /(^|\.)serpproxies\.com$/i.test(h));
const loopwayUdp = udpResidential("loopway-udp", "Loopway UDP Residential", (h) => /(^|\.)loopway\.io$/i.test(h) && !/^private-/i.test(h));

const loopwayPrivate: VendorSpec = {
  id: "loopway-private",
  label: "Loopway Private Residential",
  template: "{base}[-country-{cc}][-session-{sid}-ttl-{ttlSec}]",
  sidStyle: "digits",
  supportsSticky: true,
  supportsRotating: false,
  supportsCountry: true,
  maxStickyMinutes: 30,
  notes: "pool-private[-country-xx]-session-DIGITS-ttl-SECONDS; port 5555 speaks HTTP and SOCKS5 (verified 2026-12-19); several accounts share the base and differ by password",
  detect: (host) => /^private-residential\.loopway\.io$/i.test(host),
};

/**
 * Kookeey: targeting lives in the PASSWORD: `{password}-{cc}-{8-digit session}`, `global` = any country.
 * Username `{userId}-{username}` is used as-is. Lowercase and uppercase ISO both work (verified 2026-12-19,
 * gate.kookeey.info:1000 and mobile.kookeey.info:1086 speak HTTP and SOCKS5).
 */
const kookeey: VendorSpec = {
  id: "kookeey",
  label: "Kookeey",
  template: "{base}",
  passTemplate: "{basePass}-{cc|global}-{sid}",
  sidStyle: "digits",
  supportsSticky: true,
  supportsRotating: false,
  supportsCountry: true,
  maxStickyMinutes: 30,
  notes: "password = {password}-{cc|global}-{8 digits}; gate.kookeey.info residential, mobile.kookeey.info mobile; sticky length set in the vendor dashboard",
  detect: (host) => /(^|\.)kookeey\.(info|com|net)$/i.test(host),
  parsePass: (pass) => pass.replace(/-(?:[A-Za-z]{2}|global)(?:-[A-Za-z0-9]+)?$/i, ""),
  poolType: (host) => (/^mobile\./i.test(host) ? "mobile" : "residential"),
};

const generic: VendorSpec = {
  id: "generic",
  label: "Generic (credentials as-is, or the pool's userTemplate)",
  template: "{base}",
  supportsSticky: false,
  supportsRotating: true,
  supportsCountry: false,
  maxStickyMinutes: 0,
  detect: () => true,
};

export const VENDORS: VendorSpec[] = [rainproxy, nyxonBudget, nyxon, serpproxiesUdp, loopwayPrivate, loopwayUdp, kookeey, generic];

export function getVendor(id: string | undefined): VendorSpec {
  return VENDORS.find((v) => v.id === id) ?? generic;
}

export function detectVendor(host: string, user: string): VendorSpec {
  return VENDORS.find((v) => v.id !== "generic" && v.detect(host, user)) ?? generic;
}

export interface ParsedLine {
  host: string;
  port: number;
  user: string;
  pass: string;
}

/** Parse `host:port:user:pass` (also `user:pass@host:port` and `scheme://user:pass@host:port`). */
export function parseProxyLine(line: string): ParsedLine | null {
  const s = line.trim();
  if (!s || s.startsWith("#")) return null;
  const url = /^(?:(?:https?|socks5h?):\/\/)?([^:@\s]+):([^@\s]+)@([^:\s]+):(\d{1,5})\/?$/i.exec(s);
  if (url) return { user: decodeURIComponent(url[1]), pass: decodeURIComponent(url[2]), host: url[3], port: Number(url[4]) };
  const parts = s.split(":");
  if (parts.length < 4) return null;
  const [host, portStr, user, ...passParts] = parts;
  const port = Number(portStr);
  const pass = passParts.join(":");
  if (!host || !/^[a-z0-9.-]+$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !user || !pass) return null;
  return { host, port, user, pass };
}

/** Pool identity: several accounts can share host, port and base user and differ only by password. */
export function poolTypeFor(vendorId: string, host: string): PoolType {
  return getVendor(vendorId).poolType?.(host) ?? "residential";
}

export function poolIdFor(host: string, port: number, base: string, password: string): string {
  return "px_" + createHash("sha256").update(`${host.toLowerCase()}:${port}:${base}:${password}`).digest("hex").slice(0, 10);
}

/** Lowercase ISO-3166 alpha-2 (uk accepted as gb). */
export function normalizeCountry(cc: unknown): string | undefined {
  if (typeof cc !== "string" || !cc.trim()) return undefined;
  const c = cc.trim().toLowerCase();
  if (c === "any" || c === "*") return undefined;
  if (!/^[a-z]{2}$/.test(c)) return undefined;
  return c === "uk" ? "gb" : c;
}
