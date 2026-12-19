/**
 * REST routes for the proxy module.
 *   Lease API (agents, bearer):  POST /api/v1/proxy/lease, POST /api/v1/proxy/lease/:id/report,
 *                                DELETE /api/v1/proxy/lease/:id, GET /api/v1/proxy/leases, GET /api/v1/proxy/stats
 *   Admin (dashboard/bearer):    GET/POST /api/proxy/pools, PATCH/DELETE /api/proxy/pools/:id,
 *                                PUT /api/proxy/pools/order {ids}, POST /api/proxy/pools/:id/test, PUT /api/proxy/pools/:id/quota,
 *                                POST /api/proxy/pools/:id/balance, GET/PUT /api/proxy/settings, GET /api/proxy/vendors
 */
import type { Context, Hono } from "hono";
import type { PolyConfig } from "../config.js";
import { nextPriority, normalizePool, normalizeProxySettings, orderPools, poolCaps, poolsFromLines, PROXY_DEFAULTS, reorderPools } from "./config.js";
import { ProxyError, type ProxyService } from "./service.js";
import { detectProtocol } from "./upstream.js";
import { getVendor, normalizeCountry, VENDORS } from "./vendors.js";

export interface ProxyRouteDeps {
  service: ProxyService;
  getConfig(): PolyConfig;
  saveConfig(cfg: PolyConfig): void;
  /** Whether the relay listener is up (for the settings view). */
  relayStatus(): { listening: boolean; host?: string; port?: number; error?: string };
  /** Start the relay if it should run now (e.g. after the first pool was added). */
  ensureRelay?(): Promise<void>;
}

function errStatus(e: unknown): 400 | 404 | 502 | 503 {
  if (e instanceof ProxyError) return e.code === "INVALID_INPUT" ? 400 : e.code === "NOT_FOUND" ? 404 : e.code === "NO_POOL" ? 503 : 502;
  return 502;
}

function errJson(c: Context, e: unknown) {
  const pe = e instanceof ProxyError ? e : null;
  return c.json({ ok: false, error: (e as Error).message, ...(pe ? { code: pe.code, attempts: pe.attempts } : {}) }, errStatus(e));
}

function reqHost(c: Context): string | undefined {
  const h = c.req.header("host");
  return h ? h.replace(/:\d+$/, "") : undefined;
}

export function mountProxyRoutes(app: Hono, deps: ProxyRouteDeps): void {
  const svc = deps.service;

  app.post("/api/v1/proxy/lease", async (c) => {
    // No body, an empty body, `null` or non-JSON all mean "defaults" (US, sticky, 30 min).
    const raw: unknown = await c.req.json().catch(() => ({}));
    const body: any = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    try {
      return c.json(
        await svc.lease(
          {
            country: typeof body.country === "string" ? body.country : undefined,
            type: typeof body.type === "string" ? body.type : undefined,
            sticky: typeof body.sticky === "boolean" ? body.sticky : undefined,
            minutes: typeof body.minutes === "number" ? body.minutes : undefined,
            protocol: body.protocol === "socks5" ? "socks5" : "http",
            pool: typeof body.pool === "string" ? body.pool : undefined,
            vendor: typeof body.vendor === "string" ? body.vendor : undefined,
            check: typeof body.check === "boolean" ? body.check : undefined,
            target: typeof body.target === "string" ? body.target : undefined,
            exclude: Array.isArray(body.exclude) ? body.exclude : undefined,
            allowHosting: body.allowHosting === true,
            maxAttempts: typeof body.maxAttempts === "number" ? body.maxAttempts : undefined,
          },
          reqHost(c),
        ),
      );
    } catch (e) {
      return errJson(c, e);
    }
  });

  app.post("/api/v1/proxy/lease/:id/report", async (c) => {
    const body: any = await c.req.json().catch(() => ({}));
    if (typeof body.ok !== "boolean") return c.json({ ok: false, error: "ok:boolean required" }, 400);
    try {
      return c.json(svc.report(c.req.param("id"), { ok: body.ok, reason: typeof body.reason === "string" ? body.reason : undefined, target: typeof body.target === "string" ? body.target : undefined }));
    } catch (e) {
      return errJson(c, e);
    }
  });

  app.delete("/api/v1/proxy/lease/:id", (c) => {
    try {
      return c.json(svc.release(c.req.param("id")));
    } catch (e) {
      return errJson(c, e);
    }
  });

  app.get("/api/v1/proxy/lease/:id", (c) => {
    try {
      return c.json({ ok: true, lease: svc.leaseView(svc.getLease(c.req.param("id"))) });
    } catch (e) {
      return errJson(c, e);
    }
  });

  app.get("/api/v1/proxy/leases", (c) => {
    const limit = Number(c.req.query("limit") ?? 100) || 100;
    return c.json({ ok: true, leases: svc.listLeases(limit, c.req.query("active") === "1" || c.req.query("active") === "true") });
  });

  app.get("/api/v1/proxy/stats", (c) => {
    const by = c.req.query("by");
    return c.json(svc.stats(by === "vendor" || by === "country" ? by : "pool", c.req.query("since")));
  });

  /* ---------------- admin ---------------- */

  app.get("/api/proxy/vendors", (c) =>
    c.json({
      ok: true,
      vendors: VENDORS.map((v) => ({ id: v.id, label: v.label, template: v.template, passTemplate: v.passTemplate ?? null, sidStyle: v.sidStyle ?? "alnum", sticky: v.supportsSticky, rotating: v.supportsRotating, country: v.supportsCountry, maxStickyMinutes: v.maxStickyMinutes, notes: v.notes ?? null, balanceApi: Boolean(v.balance) })),
      placeholders: ["{base}", "{basePass}", "{cc}", "{CC}", "{sid}", "{min}", "{ttlMin}", "{ttlSec}", "{quality}", "{strict}"],
    }),
  );

  app.get("/api/proxy/pools", (c) => c.json({ ok: true, pools: orderPools(svc.pools()).map((p) => svc.poolView(p)) }));

  /** Lease order: body {ids:[poolId or label, ...]} -> priorities 1..n in that order; unlisted pools follow in their current order. */
  app.put("/api/proxy/pools/order", async (c) => {
    const body: any = await c.req.json().catch(() => ({}));
    if (!Array.isArray(body.ids) || !body.ids.every((x: unknown) => typeof x === "string")) return c.json({ ok: false, error: "ids: string[] required" }, 400);
    const cfg = deps.getConfig();
    cfg.proxyPools = reorderPools(cfg.proxyPools ?? [], body.ids);
    deps.saveConfig(cfg);
    return c.json({ ok: true, pools: orderPools(deps.getConfig().proxyPools ?? []).map((p) => svc.poolView(p)) });
  });

  app.post("/api/proxy/pools", async (c) => {
    const body: any = await c.req.json().catch(() => ({}));
    const text = typeof body.lines === "string" ? body.lines : Array.isArray(body.lines) ? body.lines.join("\n") : "";
    if (!text.trim()) return c.json({ ok: false, error: "lines (host:port:user:pass per line) required" }, 400);
    if (body.vendor && !VENDORS.some((v) => v.id === body.vendor)) return c.json({ ok: false, error: `unknown vendor ${body.vendor}` }, 400);
    const { pools, errors } = poolsFromLines(text, {
      vendor: typeof body.vendor === "string" ? body.vendor : undefined,
      label: typeof body.label === "string" ? body.label : undefined,
      protocol: body.protocol === "socks5" ? "socks5" : "http",
      userTemplate: typeof body.userTemplate === "string" ? body.userTemplate : undefined,
      passTemplate: typeof body.passTemplate === "string" ? body.passTemplate : undefined,
    });
    // protocol omitted or "auto": probe each distinct host:port once (SOCKS5 preferred when both work).
    const auto = body.protocol !== "http" && body.protocol !== "socks5";
    const detected: Record<string, string | null> = {};
    if (auto) {
      for (const p of pools) {
        const k = `${p.host}:${p.port}`;
        if (!(k in detected)) detected[k] = (await detectProtocol(p.host, p.port)).protocol;
        if (detected[k]) p.protocol = detected[k] as "http" | "socks5";
      }
    }
    const cfg = deps.getConfig();
    const list = cfg.proxyPools ?? [];
    const added: string[] = [];
    const duplicates: string[] = [];
    for (const p of pools) {
      if (list.some((x) => x.id === p.id)) {
        duplicates.push(p.id);
        continue;
      }
      p.priority = nextPriority(list);
      if (typeof body.weight === "number" && body.weight >= 0) p.weight = body.weight;
      if (["residential", "mobile", "datacenter", "isp"].includes(body.type)) p.type = body.type;
      if (typeof body.sticky === "boolean") p.sticky = body.sticky;
      if (Number.isInteger(body.maxStickyMinutes)) p.maxStickyMinutes = body.maxStickyMinutes;
      if (pools.length === 1 && body.quota && typeof body.quota.baselineRemainingGB === "number") {
        p.quota = { baselineRemainingGB: body.quota.baselineRemainingGB, baselineAt: body.quota.baselineAt ?? new Date().toISOString(), baselineBytes: 0, ...(body.quota.estimate ? { estimate: true } : {}), source: "manual" };
      }
      list.push(p);
      added.push(p.id);
    }
    cfg.proxyPools = list;
    if (added.length) {
      deps.saveConfig(cfg);
      await deps.ensureRelay?.();
    }
    const now = deps.getConfig().proxyPools ?? [];
    return c.json({ ok: errors.length === 0, added: now.filter((p) => added.includes(p.id)).map((p) => svc.poolView(p)), duplicates, errors, ...(auto ? { detectedProtocols: detected } : {}) });
  });

  app.patch("/api/proxy/pools/:id", async (c) => {
    const body: any = await c.req.json().catch(() => ({}));
    const cfg = deps.getConfig();
    const list = cfg.proxyPools ?? [];
    const idx = list.findIndex((p) => p.id === c.req.param("id"));
    if (idx < 0) return c.json({ ok: false, error: "unknown pool" }, 404);
    const allowed = ["label", "type", "vendor", "protocol", "enabled", "weight", "countries", "userTemplate", "sidStyle", "sticky", "rotating", "maxStickyMinutes", "defaults", "vendorApiKey", "password", "host", "port", "passTemplate", "priority"];
    const patch = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)));
    if (patch.vendor && !VENDORS.some((v) => v.id === patch.vendor)) return c.json({ ok: false, error: `unknown vendor ${patch.vendor}` }, 400);
    for (const k of ["userTemplate", "passTemplate", "vendorApiKey", "label", "countries"]) if (patch[k] === null || patch[k] === "") delete (list[idx] as any)[k], delete patch[k];
    const next = normalizePool({ ...list[idx], ...patch, id: list[idx].id });
    if (!next) return c.json({ ok: false, error: "invalid pool after patch" }, 400);
    list[idx] = next;
    cfg.proxyPools = list;
    deps.saveConfig(cfg);
    return c.json({ ok: true, pool: svc.poolView(next) });
  });

  app.delete("/api/proxy/pools/:id", (c) => {
    const cfg = deps.getConfig();
    const list = cfg.proxyPools ?? [];
    const next = list.filter((p) => p.id !== c.req.param("id"));
    if (next.length === list.length) return c.json({ ok: false, error: "unknown pool" }, 404);
    cfg.proxyPools = next;
    deps.saveConfig(cfg);
    return c.json({ ok: true, removed: c.req.param("id") });
  });

  /** Re-detect the upstream protocol of a pool (SOCKS5 vs HTTP CONNECT) and store it. */
  app.post("/api/proxy/pools/:id/detect", async (c) => {
    const cfg = deps.getConfig();
    const pool = (cfg.proxyPools ?? []).find((p) => p.id === c.req.param("id"));
    if (!pool) return c.json({ ok: false, error: "unknown pool" }, 404);
    const r = await detectProtocol(pool.host, pool.port);
    if (r.protocol && r.protocol !== pool.protocol) {
      pool.protocol = r.protocol;
      deps.saveConfig(cfg);
    }
    return c.json({ ok: Boolean(r.protocol), ...r, stored: pool.protocol });
  });

  app.put("/api/proxy/pools/:id/quota", async (c) => {
    const body: any = await c.req.json().catch(() => ({}));
    try {
      const pool = svc.setQuota(
        c.req.param("id"),
        body === null || body.clear === true
          ? null
          : { baselineRemainingGB: Number(body.baselineRemainingGB), baselineAt: typeof body.baselineAt === "string" ? body.baselineAt : undefined, estimate: body.estimate === true, warnRatio: typeof body.warnRatio === "number" ? body.warnRatio : undefined },
      );
      return c.json({ ok: true, pool: svc.poolView(pool) });
    } catch (e) {
      return errJson(c, e);
    }
  });

  app.post("/api/proxy/pools/:id/balance", async (c) => {
    try {
      return c.json(await svc.refreshBalance(c.req.param("id"), c.req.raw.signal));
    } catch (e) {
      return errJson(c, e);
    }
  });

  /** One self-check through the pool (no lease is created). Body: {country?, sticky?, target?}. */
  app.post("/api/proxy/pools/:id/test", async (c) => {
    const body: any = await c.req.json().catch(() => ({}));
    const pool = svc.pools().find((p) => p.id === c.req.param("id"));
    if (!pool) return c.json({ ok: false, error: "unknown pool" }, 404);
    const caps = poolCaps(pool);
    const vendor = getVendor(pool.vendor);
    const country = normalizeCountry(body.country);
    const sticky = (body.sticky ?? caps.sticky) && caps.sticky;
    const sid = vendor.sidStyle === "digits" || pool.sidStyle === "digits" ? String(Date.now()).slice(-8) : `t${Date.now().toString(36)}`;
    const creds = svc.buildCredentials(pool, { country, sticky, minutes: Math.min(30, caps.maxStickyMinutes || 30), sessionId: sid });
    const res = await svc.selfCheck(svc.upstreamFor(pool, creds.user, creds.pass), { country, target: typeof body.target === "string" ? body.target : undefined });
    svc.store.addCheck({ ts: new Date().toISOString(), poolId: pool.id, vendor: pool.vendor, ...(country ? { country } : {}), sticky, ok: res.ok, ...(res.reason ? { reason: res.reason } : {}), ...(res.info ? { exitIp: res.info.ip, exitCountry: res.info.country, hosting: res.info.hosting, proxyFlag: res.info.proxy } : {}), ...(res.ok ? { latencyMs: res.checks.latencyMs } : {}), bytes: res.bytes });
    return c.json({ ok: res.ok, poolId: pool.id, sticky, reason: res.reason ?? null, exitIp: res.info?.ip ?? null, country: res.info?.country ?? null, city: res.info?.city ?? null, isp: res.info?.isp ?? null, asn: res.info?.asn ?? null, checks: res.checks, bytes: res.bytes });
  });

  app.get("/api/proxy/settings", (c) => c.json({ ok: true, settings: { ...PROXY_DEFAULTS, ...(deps.getConfig().proxy ?? {}) }, relay: deps.relayStatus() }));

  app.put("/api/proxy/settings", async (c) => {
    const body: any = await c.req.json().catch(() => ({}));
    const cfg = deps.getConfig();
    const merged = normalizeProxySettings({ ...(cfg.proxy ?? {}), ...body });
    cfg.proxy = merged;
    deps.saveConfig(cfg);
    const restart = ["relayPort", "relayHost", "relayEnabled"].some((k) => k in body);
    return c.json({ ok: true, settings: { ...PROXY_DEFAULTS, ...merged }, requiresRestart: restart });
  });
}
