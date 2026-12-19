import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildPass, buildUser, detectVendor, getVendor, parseBaseUser, parseProxyLine, renderTemplate } from "../src/proxy/vendors.js";
import { nextPriority, normalizePools, orderPools, poolsFromLines, reorderPools, type ProxyPool } from "../src/proxy/config.js";
import { ProxyStore } from "../src/proxy/store.js";
import { ProxyService, ProxyError, type Prober } from "../src/proxy/service.js";
import { startRelay } from "../src/proxy/relay.js";
import { detectProtocol, openTunnel } from "../src/proxy/upstream.js";
import { normalizeConfig, type PolyConfig } from "../src/config.js";

/* ---------- fixtures (fake credentials only) ---------- */

const LINES = {
  nyx: "budget.gw.nyxon.sh:9696:abc123base:pw1",
  rain: "resi-bridge-us.rainproxy.io:3333:rbase01-quality-high-time-30-session-xyz12345-strict-true:pw2",
  serp: "udp-residential.serpproxies.com:1337:SpBase_session-abcdef_sesstime-30:pw3",
  loopUdp: "udp-residential.loopway.io:1710:LwBase_session-qqq_sesstime-30:pw4",
  lpA: "private-residential.loopway.io:5555:pool-private-session-11112222-ttl-1800:pwA",
  lpB: "private-residential.loopway.io:5555:pool-private-session-33334444-ttl-1800:pwB",
};

test("parseProxyLine handles host:port:user:pass and URL forms", () => {
  assert.deepEqual(parseProxyLine(LINES.nyx), { host: "budget.gw.nyxon.sh", port: 9696, user: "abc123base", pass: "pw1" });
  assert.deepEqual(parseProxyLine("http://u:p%40x@h.example:8080"), { host: "h.example", port: 8080, user: "u", pass: "p@x" });
  assert.equal(parseProxyLine("garbage"), null);
  assert.equal(parseProxyLine("# comment"), null);
});

test("vendor detection by host", () => {
  assert.equal(detectVendor("budget.gw.nyxon.sh", "x").id, "nyxon-budget");
  assert.equal(detectVendor("geo.gw.nyxon.sh", "x").id, "nyxon");
  assert.equal(detectVendor("resi-bridge-us.rainproxy.io", "x").id, "rainproxy");
  assert.equal(detectVendor("udp-residential.serpproxies.com", "x").id, "serpproxies-udp");
  assert.equal(detectVendor("udp-residential.loopway.io", "x").id, "loopway-udp");
  assert.equal(detectVendor("private-residential.loopway.io", "x").id, "loopway-private");
  assert.equal(detectVendor("proxy.unknown.example", "x").id, "generic");
});

test("parseBaseUser strips known flags, keeps hyphenated bases and quality/strict defaults", () => {
  assert.deepEqual(parseBaseUser("rbase01-quality-high-time-30-session-xyz12345-strict-true"), { base: "rbase01", defaults: { quality: "high", strict: true } });
  assert.deepEqual(parseBaseUser("SpBase_session-abcdef_sesstime-30"), { base: "SpBase", defaults: {} });
  assert.deepEqual(parseBaseUser("pool-private-session-12345678-ttl-1800"), { base: "pool-private", defaults: {} });
  assert.deepEqual(parseBaseUser("abc123base"), { base: "abc123base", defaults: {} });
});

test("renderTemplate drops optional groups with empty placeholders", () => {
  assert.equal(renderTemplate("{base}[-country-{cc}][-session-{sid}-ttl-{ttlSec}]", { base: "b", cc: "", sid: "1", ttlSec: "60" }), "b-session-1-ttl-60");
  assert.equal(renderTemplate("{base}[-country-{cc}]", { base: "b", cc: "de" }), "b-country-de");
});

test("username builders per vendor", () => {
  const sid = "s1d";
  assert.equal(
    buildUser(getVendor("rainproxy"), { base: "rb", country: "us", sticky: true, minutes: 30, sessionId: sid, defaults: { quality: "high", strict: true } }),
    "rb-country-us-quality-high-time-30-session-s1d-strict-true",
  );
  assert.equal(buildUser(getVendor("rainproxy"), { base: "rb", country: "gb", sticky: false, minutes: 30, sessionId: sid, defaults: { quality: "high", strict: true } }), "rb-country-uk-quality-high");
  assert.equal(buildUser(getVendor("nyxon-budget"), { base: "nb", country: "de", sticky: false, minutes: 30, sessionId: sid }), "nb-country-de");
  assert.equal(buildUser(getVendor("nyxon"), { base: "ny", country: "us", sticky: true, minutes: 10, sessionId: sid }), "ny-country-us-session-s1d-time-600");
  assert.equal(buildUser(getVendor("serpproxies-udp"), { base: "Sp", country: "de", sticky: true, minutes: 30, sessionId: sid }), "Sp_country-de_session-s1d_sesstime-30");
  assert.equal(buildUser(getVendor("loopway-private"), { base: "pool-private", country: "de", sticky: true, minutes: 30, sessionId: "123" }), "pool-private-country-de-session-123-ttl-1800");
  assert.equal(buildUser(getVendor("generic"), { base: "raw-user", country: "us", sticky: true, minutes: 30, sessionId: sid }), "raw-user");
  assert.equal(buildUser(getVendor("generic"), { base: "g", country: "fr", sticky: true, minutes: 5, sessionId: sid }, "{base}.cc.{cc}[.sess.{sid}.{min}m]"), "g.cc.fr.sess.s1d.5m");
});

test("poolsFromLines: auto-detect, dedup keys include password", () => {
  const { pools, errors } = poolsFromLines(Object.values(LINES).join("\n") + "\nbad line");
  assert.equal(errors.length, 1);
  assert.equal(pools.length, 6);
  const lp = pools.filter((p) => p.vendor === "loopway-private");
  assert.equal(lp.length, 2);
  assert.equal(lp[0].baseUser, "pool-private");
  assert.notEqual(lp[0].id, lp[1].id);
  const rain = pools.find((p) => p.vendor === "rainproxy")!;
  assert.deepEqual(rain.defaults, { quality: "high", strict: true });
  assert.equal(normalizePools([...pools, ...pools]).length, 6);
});

test("normalizeConfig keeps proxyPools and proxy settings", () => {
  const { pools } = poolsFromLines(LINES.nyx);
  const cfg = normalizeConfig({ proxyPools: pools, proxy: { relayPort: 7901, publicHost: "1.2.3.4" } }, { knownIds: [], searchOrder: [], fetchOrder: [], defaultEnabled: {} });
  assert.equal(cfg.proxyPools?.length, 1);
  assert.equal(cfg.proxy?.relayPort, 7901);
});

/* ---------- service with a fake prober ---------- */

function makeService(pools: ProxyPool[], probe: Prober) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "s2a-proxy-"));
  let cfg: PolyConfig = { version: 1, engines: [], fetchOrder: [], settings: { port: 6277, token: "", monthlyLimits: {} }, proxyPools: pools, proxy: { publicHost: "203.0.113.9", relayPort: 7999 } };
  const store = new ProxyStore(dir, 0);
  const svc = new ProxyService({ getConfig: () => cfg, saveConfig: (n) => (cfg = n), store, probe });
  return { svc, store, dir, cfg: () => cfg };
}

function ipApi(ip: string, cc: string, extra: Record<string, unknown> = {}) {
  return { status: 200, headers: {}, body: JSON.stringify({ status: "success", query: ip, countryCode: cc.toUpperCase(), city: "X", isp: "Resi ISP", as: "AS1 Resi", proxy: false, hosting: false, ...extra }), bytesUp: 100, bytesDown: 400, ms: 50 };
}

test("lease {} works: US, sticky 30 min, first pool in order; country 'any' drops targeting", async () => {
  const { pools } = poolsFromLines([LINES.serp, LINES.rain].join("\n"));
  const seen: string[] = [];
  const { svc } = makeService(pools, async (up) => {
    seen.push(up.username);
    return ipApi("198.51.100.7", "us");
  });
  const r = await svc.lease({});
  assert.equal(r.vendor, "serpproxies-udp");
  assert.equal(r.sticky, true);
  assert.equal(r.minutes, 30);
  assert.equal(r.priority, 1);
  assert.equal(r.country, "us");
  assert.match(String(r.proxyUrl), /^http:\/\/s2a_[0-9a-f]+:[^@]+@203\.0\.113\.9:7999$/);
  assert.match(seen[0], /^SpBase_country-us_session-[a-z0-9]{10}_sesstime-30$/, "omitted country = us");
  const any = await svc.lease({ country: "any" });
  assert.equal(any.sticky, true);
  assert.match(seen[1], /^SpBase_session-[a-z0-9]{10}_sesstime-30$/, "no country flag for 'any'");
});

test("strict priority order: rotating-only first pool serves sticky requests as sticky:false, every lease starts from the top", async () => {
  const { pools } = poolsFromLines([LINES.nyx, LINES.serp].join("\n"));
  const seen: string[] = [];
  const { svc } = makeService(pools, async (up) => {
    seen.push(up.username);
    return ipApi("198.51.100.1", "us");
  });
  for (let i = 0; i < 3; i++) {
    const r = await svc.lease({ country: "us" });
    assert.equal(r.vendor, "nyxon-budget");
    assert.equal(r.sticky, false);
    assert.equal(r.requestedSticky, true);
    assert.match(String(r.stickyNote), /sticky:false/);
  }
  assert.deepEqual(seen, ["abc123base-country-us", "abc123base-country-us", "abc123base-country-us"]);
  const rot = await svc.lease({ country: "us", sticky: false });
  assert.equal(rot.vendor, "nyxon-budget");
  assert.equal(rot.stickyNote, undefined);
});

test("falls through to the next pool on country mismatch / proxy error, never reorders", async () => {
  const { pools } = poolsFromLines([LINES.nyx, LINES.rain, LINES.serp].join("\n"));
  const seen: string[] = [];
  const { svc, store } = makeService(pools, async (up) => {
    seen.push(up.username.split(/[-_]/)[0]);
    if (up.username.startsWith("abc123base")) return ipApi("192.0.2.1", "ca"); // nyxon: wrong country
    if (up.username.startsWith("rbase01")) throw Object.assign(new Error("upstream 407"), { code: "auth" }); // rain: proxy error
    return ipApi("192.0.2.3", "us");
  });
  for (let k = 0; k < 2; k++) {
    const r = await svc.lease({ country: "us" });
    assert.equal(r.vendor, "serpproxies-udp");
    assert.equal(r.priority, 3);
    assert.equal(r.attempts, 3);
    assert.deepEqual((r.failedAttempts as { vendor: string }[]).map((x) => x.vendor), ["nyxon-budget", "rainproxy"]);
  }
  assert.deepEqual(seen, ["abc123base", "rbase01", "SpBase", "abc123base", "rbase01", "SpBase"]);
  assert.equal(store.checks().length, 6);
  const st = svc.stats("pool");
  assert.equal(st.pools[0].vendor, "nyxon-budget");
  assert.equal(st.pools[0].priority, 1);
  assert.deepEqual(svc.pools().map((p) => svc.poolView({ ...p }).priority), [1, 2, 3], "poolView finds the position by id, not object identity");
});

test("IP-level failure (datacenter IP) retries a fresh session on the same pool before moving on", async () => {
  const { pools } = poolsFromLines([LINES.rain, LINES.serp].join("\n"));
  const answers = [ipApi("192.0.2.2", "us", { hosting: true }), ipApi("192.0.2.4", "us")];
  const sessions = new Set<string>();
  const { svc, store } = makeService(pools, async (up) => {
    sessions.add(up.username);
    return answers.shift()!;
  });
  const r = await svc.lease({ country: "us" });
  assert.equal(r.vendor, "rainproxy");
  assert.equal(r.exitIp, "192.0.2.4");
  assert.equal(r.attempts, 2);
  assert.equal(sessions.size, 2);
  const st = svc.stats("pool");
  assert.equal(st.groups[0].checks, 2);
  assert.equal(st.groups[0].checkPass, 1);
  assert.ok(st.groups[0].checkBytes >= 1000);
  assert.equal(store.checks().length, 2);
});

test("all pools fail -> CHECK_FAILED with reasons, one attempt per pool on country mismatch", async () => {
  const { pools } = poolsFromLines([LINES.rain, LINES.serp].join("\n"));
  const { svc } = makeService(pools, async () => ipApi("192.0.2.9", "fr"));
  await assert.rejects(svc.lease({ country: "us" }), (e: unknown) => e instanceof ProxyError && e.code === "CHECK_FAILED" && e.attempts.length === 2 && /country mismatch/.test(e.attempts[0].reason) && e.attempts[1].vendor === "serpproxies-udp");
  await assert.rejects(svc.lease({ country: "us", maxAttempts: 1 }), (e: unknown) => e instanceof ProxyError && e.attempts.length === 1);
});

test("priority: persisted order, new pools appended, reorder by id or label", () => {
  const { pools } = poolsFromLines([LINES.lpA, LINES.lpB, LINES.serp].join("\n"));
  assert.deepEqual(orderPools(pools).map((p) => p.vendor), ["loopway-private", "loopway-private", "serpproxies-udp"], "no priority = config order");
  pools[2].label = "serp";
  const re = reorderPools(pools, ["serp", pools[1].id]);
  assert.deepEqual(re.map((p) => [p.id, p.priority]), [[pools[2].id, 1], [pools[1].id, 2], [pools[0].id, 3]]);
  assert.equal(nextPriority(re), 4);
  assert.equal(normalizePools(JSON.parse(JSON.stringify(re)))[0].priority, 1, "priority survives config round-trip");
  assert.deepEqual(orderPools(normalizePools(JSON.parse(JSON.stringify(pools)))).map((p) => p.id), re.map((p) => p.id));
});

test("report ok=false marks IP bad (per domain) and kills the sticky lease", async () => {
  const { pools } = poolsFromLines(LINES.rain);
  const ips = ["192.0.2.10", "192.0.2.10", "192.0.2.11"];
  const { svc, store } = makeService(pools, async () => ipApi(ips.shift()!, "us"));
  const a = await svc.lease({ country: "us" });
  const rep = svc.report(String(a.leaseId), { ok: false, reason: "captcha", target: "https://www.example.com/x" });
  assert.equal(rep.markedBad, true);
  assert.equal(rep.scope, "example.com");
  assert.equal(rep.status, "dead");
  assert.ok(store.isBad("192.0.2.10", "example.com"));
  assert.ok(!store.isBad("192.0.2.10"));
  const b = await svc.lease({ country: "us", target: "example.com", check: true });
  // target probe is also answered by the fake prober; it returns JSON with status 200 -> ok
  assert.equal(b.exitIp, "192.0.2.11");
  assert.equal(b.attempts, 2, "same pool, fresh session after the bad-listed IP");
  const st = svc.stats("vendor");
  assert.equal(st.groups[0].reports, 1);
  assert.equal(st.groups[0].reportFailRate, 1);
});

test("a lease after report never gets the reported IP back, with or without target", async () => {
  const { pools } = poolsFromLines(LINES.rain);
  const ips = ["192.0.2.50", "192.0.2.50", "192.0.2.51"];
  const { svc } = makeService(pools, async () => ipApi(ips.shift() ?? "192.0.2.99", "us"));
  const a = await svc.lease({ country: "us" });
  assert.equal(svc.report(String(a.leaseId), { ok: false, reason: "403", target: "shop.example" }).status, "dead");
  const b = await svc.lease({ country: "us" });
  assert.equal(b.exitIp, "192.0.2.51");
  assert.equal((b.failedAttempts as { reason: string }[])[0].reason, "exit IP on bad list");
  // rotating leases are ended by a failure report too
  const { pools: nx } = poolsFromLines(LINES.nyx);
  const r2 = makeService(nx, async () => ipApi("192.0.2.60", "us"));
  const rot = await r2.svc.lease({ sticky: false });
  assert.equal(r2.svc.report(String(rot.leaseId), { ok: false }).status, "dead");
});

test("quota: remaining = baseline - counted bytes; exhausted pools are skipped", async () => {
  const { pools } = poolsFromLines([LINES.lpA, LINES.lpB].join("\n"));
  const { svc, store } = makeService(pools, async () => ipApi("192.0.2.20", "us"));
  svc.setQuota(pools[0].id, { baselineRemainingGB: 0.000002, estimate: true });
  store.counter(pools[0].id).down += 1_500;
  const q = svc.quotaView(svc.pools()[0])!;
  assert.equal(q.exhausted, true);
  assert.equal(q.estimate, true);
  for (let i = 0; i < 4; i++) {
    const r = await svc.lease({ country: "us" });
    assert.equal(r.poolId, pools[1].id);
  }
});

/* ---------- relay end-to-end with a local mock upstream ---------- */

function echoServer(): Promise<net.Server> {
  return new Promise((resolve) => {
    const s = net.createServer((c) => c.on("data", (d) => c.write(Buffer.concat([Buffer.from("echo:"), d]))));
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}

/** Mock vendor proxy: HTTP CONNECT only; usernames containing "dead" get the strict-session 502. */
function mockUpstream(seenUsers: string[]): Promise<net.Server> {
  return new Promise((resolve) => {
    const s = net.createServer((c) => {
      let buf = Buffer.alloc(0);
      const onData = (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        const i = buf.indexOf("\r\n\r\n");
        if (i < 0) return;
        c.off("data", onData);
        const head = buf.subarray(0, i).toString();
        const auth = /Proxy-Authorization: Basic (\S+)/i.exec(head)?.[1] ?? "";
        const user = Buffer.from(auth, "base64").toString().split(":")[0];
        seenUsers.push(user);
        if (user.includes("dead")) {
          c.end("HTTP/1.1 502 Bad Gateway\r\nx-proxy-error: strict-session-unavailable\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        const [, hostPort] = /^CONNECT (\S+)/.exec(head)!;
        const [h, p] = hostPort.split(":");
        const t = net.connect(Number(p), h, () => {
          c.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          const rest = buf.subarray(i + 4);
          if (rest.length) t.write(rest);
          c.pipe(t);
          t.pipe(c);
        });
        t.on("error", () => c.destroy());
      };
      c.on("data", onData);
    });
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}

function sendRecv(sock: net.Socket, data: Buffer | string, until: (b: Buffer) => boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const on = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (until(buf)) {
        sock.off("data", on);
        resolve(buf);
      }
    };
    sock.on("data", on);
    sock.once("error", reject);
    sock.write(data);
  });
}

test("relay: HTTP CONNECT and SOCKS5 with lease creds, bytes counted, bad creds rejected, dead session kills lease", async () => {
  const echo = await echoServer();
  const seen: string[] = [];
  const up = await mockUpstream(seen);
  const upPort = (up.address() as net.AddressInfo).port;
  const echoPort = (echo.address() as net.AddressInfo).port;
  const pool: ProxyPool = { id: "px_test", vendor: "generic", host: "127.0.0.1", port: upPort, protocol: "http", baseUser: "vendoruser", password: "vendorpass", enabled: true, weight: 1, sticky: true, userTemplate: "{base}[-s-{sid}]" };
  const { svc, store } = makeService([pool], async () => ipApi("192.0.2.30", "us"));
  const relay = await startRelay(svc, { host: "127.0.0.1", port: 0 });
  const relayPort = (relay.server.address() as net.AddressInfo).port;
  try {
    const lease = await svc.lease({ check: false, country: "any" }); // generic pool has no country targeting
    const user = String(lease.username);
    const pass = String(lease.password);

    // HTTP CONNECT
    const s1 = net.connect(relayPort, "127.0.0.1");
    await new Promise((r) => s1.once("connect", r));
    const auth = Buffer.from(`${user}:${pass}`).toString("base64");
    const head = await sendRecv(s1, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`, (b) => b.includes("\r\n\r\n"));
    assert.match(head.toString(), /^HTTP\/1\.1 200/);
    const echoed = await sendRecv(s1, "hello", (b) => b.toString().includes("echo:hello"));
    assert.equal(echoed.toString(), "echo:hello");
    s1.end();

    // SOCKS5
    const s2 = net.connect(relayPort, "127.0.0.1");
    await new Promise((r) => s2.once("connect", r));
    assert.deepEqual([...(await sendRecv(s2, Buffer.from([5, 1, 2]), (b) => b.length >= 2))], [5, 2]);
    const u = Buffer.from(user);
    const p = Buffer.from(pass);
    assert.deepEqual([...(await sendRecv(s2, Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]), (b) => b.length >= 2))], [1, 0]);
    const host = Buffer.from("127.0.0.1");
    const rep = await sendRecv(s2, Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([echoPort >> 8, echoPort & 255])]), (b) => b.length >= 10);
    assert.equal(rep[1], 0);
    const e2 = await sendRecv(s2, "socks", (b) => b.toString().includes("echo:socks"));
    assert.equal(e2.toString(), "echo:socks");
    s2.end();

    await new Promise((r) => setTimeout(r, 100));
    const l = store.leases.get(String(lease.leaseId))!;
    assert.equal(l.conns, 2);
    assert.ok(l.bytesUp > 0 && l.bytesDown > 0, "bytes counted");
    assert.ok(store.counter("px_test").down >= 15);
    assert.ok(seen.every((x) => x.startsWith("vendoruser-s-")));
    assert.ok(!JSON.stringify(svc.listLeases()).includes(pass), "lease list never contains the password");

    // bad credentials -> 407
    const s3 = net.connect(relayPort, "127.0.0.1");
    await new Promise((r) => s3.once("connect", r));
    const bad = await sendRecv(s3, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`${user}:nope`).toString("base64")}\r\n\r\n`, (b) => b.includes("\r\n\r\n"));
    assert.match(bad.toString(), /^HTTP\/1\.1 407/);
    s3.destroy();

    // strict-session-unavailable from upstream -> 502 and lease dead
    const deadPool: ProxyPool = { ...pool, id: "px_dead", baseUser: "dead" };
    svc.pools().push(deadPool);
    const dl = await svc.lease({ check: false, pool: "px_dead", country: "any" });
    const s4 = net.connect(relayPort, "127.0.0.1");
    await new Promise((r) => s4.once("connect", r));
    const r4 = await sendRecv(s4, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`${dl.username}:${dl.password}`).toString("base64")}\r\n\r\n`, (b) => b.includes("\r\n\r\n"));
    assert.match(r4.toString(), /^HTTP\/1\.1 502/);
    assert.match(r4.toString(), /strict-session-unavailable/i);
    s4.destroy();
    assert.equal(store.leases.get(String(dl.leaseId))!.status, "dead");

    // released lease is refused
    svc.release(String(lease.leaseId));
    const s5 = net.connect(relayPort, "127.0.0.1");
    await new Promise((r) => s5.once("connect", r));
    const r5 = await sendRecv(s5, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`, (b) => b.includes("\r\n\r\n"));
    assert.match(r5.toString(), /^HTTP\/1\.1 403/);
    s5.destroy();
  } finally {
    await relay.close().catch(() => {});
    up.close();
    echo.close();
  }
});

test("openTunnel through upstream counts handshake bytes", async () => {
  const echo = await echoServer();
  const up = await mockUpstream([]);
  try {
    const meter = { up: 0, down: 0 };
    const { socket } = await openTunnel({ host: "127.0.0.1", port: (up.address() as net.AddressInfo).port, protocol: "http", username: "u", password: "p" }, "127.0.0.1", (echo.address() as net.AddressInfo).port, meter);
    assert.ok(meter.up > 30 && meter.down > 20);
    socket.destroy();
  } finally {
    up.close();
    echo.close();
  }
});

test("openTunnel speaks SOCKS5 user/pass to the upstream", async () => {
  const echo = await echoServer();
  const got: string[] = [];
  const socks = net.createServer((c) => {
    let stage = 0;
    let buf = Buffer.alloc(0);
    c.on("data", function on(d: Buffer) {
      buf = Buffer.concat([buf, d]);
      if (stage === 0 && buf.length >= 3) {
        buf = buf.subarray(2 + buf[1]);
        stage = 1;
        c.write(Buffer.from([5, 2]));
      }
      if (stage === 1 && buf.length >= 2 && buf.length >= 3 + buf[1] + buf[2 + buf[1]]) {
        const ul = buf[1];
        const pl = buf[2 + ul];
        got.push(buf.subarray(2, 2 + ul).toString() + ":" + buf.subarray(3 + ul, 3 + ul + pl).toString());
        buf = buf.subarray(3 + ul + pl);
        stage = 2;
        c.write(Buffer.from([1, 0]));
      }
      if (stage === 2 && buf.length >= 7 && buf.length >= 7 + buf[4]) {
        const host = buf.subarray(5, 5 + buf[4]).toString();
        const port = buf.readUInt16BE(5 + buf[4]);
        stage = 3;
        c.off("data", on);
        const t = net.connect(port, host, () => {
          c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          c.pipe(t);
          t.pipe(c);
        });
      }
    });
  });
  await new Promise<void>((r) => socks.listen(0, "127.0.0.1", () => r()));
  try {
    const { socket } = await openTunnel({ host: "127.0.0.1", port: (socks.address() as net.AddressInfo).port, protocol: "socks5", username: "su", password: "sp" }, "127.0.0.1", (echo.address() as net.AddressInfo).port);
    const r = await sendRecv(socket, "x", (b) => b.toString().includes("echo:x"));
    assert.equal(r.toString(), "echo:x");
    assert.deepEqual(got, ["su:sp"]);
    socket.destroy();
  } finally {
    socks.close();
    echo.close();
  }
});

test("password templates (Kookeey: targeting in the password)", () => {
  assert.equal(detectVendor("gate.kookeey.info", "x").id, "kookeey");
  const { pools } = poolsFromLines("gate.kookeey.info:1000:12345-myuser:secretpw-US-abc123");
  assert.equal(pools[0].baseUser, "12345-myuser");
  assert.equal(pools[0].password, "secretpw");
  const v = getVendor("kookeey");
  const input = { base: "12345-myuser", basePass: "secretpw", country: "de", sticky: true, minutes: 30, sessionId: "s9" };
  assert.equal(buildUser(v, input), "12345-myuser");
  assert.equal(buildPass(v, input), "secretpw-de-s9");
  assert.equal(buildPass(v, { ...input, country: undefined }), "secretpw-global-s9");
  assert.equal(poolsFromLines("gate.kookeey.info:1000:1-u:pw9-global-12345678").pools[0].password, "pw9");
  assert.equal(poolsFromLines("mobile.kookeey.info:1086:1-u:pw9-global-12345678").pools[0].type, "mobile");
  assert.equal(buildPass(getVendor("generic"), input), "secretpw");
  assert.equal(buildPass(getVendor("generic"), input, "{basePass}_{cc}_{ttlMin}"), "secretpw_de_30");
});

test("detectProtocol tells SOCKS5 from HTTP CONNECT", async () => {
  const socks = net.createServer((c) => c.once("data", () => c.end(Buffer.from([5, 2]))));
  const http = await mockUpstream([]);
  await new Promise<void>((r) => socks.listen(0, "127.0.0.1", () => r()));
  try {
    assert.equal((await detectProtocol("127.0.0.1", (socks.address() as net.AddressInfo).port, 2000)).protocol, "socks5");
    const h = await detectProtocol("127.0.0.1", (http.address() as net.AddressInfo).port, 2000);
    assert.equal(h.socks5, false);
  } finally {
    socks.close();
    http.close();
  }
});

test("mobile pool is just a position in the order: used only when the pools above fail; type is an optional filter", async () => {
  const { pools } = poolsFromLines(["gate.kookeey.info:1000:1-u:pw-global-1", "mobile.kookeey.info:1086:1-m:pw-global-1"].join("\n"));
  assert.notEqual(pools[0].id, pools[1].id);
  let resiCountry = "us";
  const { svc } = makeService(pools, async (up) => (up.username === "1-u" ? ipApi("192.0.2.40", resiCountry) : ipApi("192.0.2.41", "us")));
  for (let i = 0; i < 3; i++) assert.equal((await svc.lease({ country: "us" })).poolType, "residential");
  resiCountry = "mx";
  const m = await svc.lease({ country: "us" });
  assert.equal(m.poolType, "mobile");
  assert.equal(m.priority, 2);
  resiCountry = "us";
  assert.equal((await svc.lease({ country: "us", type: "mobile" })).poolType, "mobile");
});
