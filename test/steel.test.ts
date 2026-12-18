import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STEEL, readabilityToText, detectBlock, truncate } from "../src/engines/steel.js";
import { SteelRequestError, withSteelSlot, sessionHooks, steelGateLoad } from "../src/engines/steel-session.js";
import { getKeyRuntime } from "../src/engines/base.js";
import { SearchRouter, RouterError } from "../src/router.js";
import { normalizeConfig, type PolyConfig } from "../src/config.js";
import { buildWebApp, type WebDeps } from "../src/web/app.js";
import { UsageStore } from "../src/usage.js";
import type { HistoryRecord, KeyEntry } from "../src/types.js";

const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/steel/${name}`, import.meta.url), "utf8"));

let n = 0;
function ctx(keys = 1) {
  const list: KeyEntry[] = Array.from({ length: keys }, () => ({ id: `k${++n}`, key: `ste-test-${n}-${Date.now()}`, enabled: true }));
  return { keys: list, apiKey: list.map((k) => k.key).join(",") };
}

function mockFetch(t: any, handler: (url: URL, init: any, i: number) => Response | Promise<Response>) {
  const calls: { url: URL; init: any; body: any; key: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const u = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: u, init, body, key: new Headers(init?.headers).get("steel-api-key") });
    return handler(u, init, calls.length - 1);
  });
  return calls;
}

const steelErr = (status: number, code: string | undefined, message: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error: "x", ...(code ? { code } : {}), message, ...extra }), { status, headers: { "content-type": "application/json", ...headers } });

// ---------- quick actions ----------

test("steel browse markdown: POST /v1/scrape with steel-api-key, markdown format, no useProxy; metadata mapped (recorded fixture)", async (t) => {
  const c = ctx();
  const calls = mockFetch(t, () => Response.json(fx("scrape-example-markdown.json")));
  const r = await STEEL.browse!({ url: "https://example.com/" }, c);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.toString(), "https://api.steel.dev/v1/scrape");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].key, c.keys[0].key);
  assert.deepEqual(calls[0].body, { url: "https://example.com/", format: ["markdown"] });
  assert.equal(r.format, "markdown");
  assert.equal(r.mode, "quick");
  assert.equal(r.title, "Example Domain");
  assert.equal(r.statusCode, 200);
  assert.equal(r.finalUrl, "https://example.com/");
  assert.equal(r.language, "en");
  assert.match(r.content, /documentation examples/);
  assert.equal(r.truncated, false);
  assert.equal(r.contentChars, r.content.length);
  assert.equal(r.linksCount, 1);
  assert.equal(r.links, undefined, "links only with format=links or includeLinks");
  assert.equal(r.blocked, undefined);
  assert.ok(r.estimatedCostUsd! >= 0.005 && r.estimatedCostUsd! < 0.006);
});

test("steel browse: delay/region/useProxy/screenshot/pdf passed through only when set; includeLinks returns links", async (t) => {
  const c = ctx();
  const calls = mockFetch(t, () => Response.json(fx("scrape-example-markdown.json")));
  const r = await STEEL.browse!({ url: "https://example.com/", delay: 1500, region: "us-east", useProxy: true, screenshot: true, pdf: true, includeLinks: true }, c);
  assert.deepEqual(calls[0].body, { url: "https://example.com/", delay: 1500, useProxy: true, region: "us-east", format: ["markdown"], screenshot: true, pdf: true });
  assert.deepEqual(r.links, [{ url: "https://iana.org/help/example-domains", text: "Learn more" }]);
});

test("steel browse html / cleaned_html / readability (Steel spreads readability into a char-indexed object)", async (t) => {
  const c = ctx();
  const calls = mockFetch(t, () => Response.json(fx("scrape-example-readability-html.json")));
  const html = await STEEL.browse!({ url: "https://example.com/", format: "html" }, c);
  assert.deepEqual(calls[0].body.format, ["html"]);
  assert.match(html.content, /^<!DOCTYPE html>|<html/i);
  const cleaned = await STEEL.browse!({ url: "https://example.com/", format: "cleaned_html" }, c);
  assert.deepEqual(calls[1].body.format, ["cleaned_html"]);
  assert.match(cleaned.content, /<p lang="en">/);
  const rd = await STEEL.browse!({ url: "https://example.com/", format: "readability" }, c);
  assert.deepEqual(calls[2].body.format, ["readability"]);
  assert.match(rd.content, /^This domain is for use in documentation examples/);
  assert.doesNotMatch(rd.content, /<p|"0":/);
});

test("readabilityToText handles string, char-indexed object and Readability object", () => {
  assert.equal(readabilityToText("<p>a &amp; b</p><p>c</p>").text, "a & b\nc");
  assert.equal(readabilityToText({ 0: "<", 1: "b", 2: ">", 3: "h", 4: "i", 5: "<", 6: "/", 7: "b", 8: ">" }).text, "hi");
  const o = readabilityToText({ title: "T", textContent: " body ", excerpt: "E" });
  assert.deepEqual(o, { text: "body", title: "T", excerpt: "E" });
});

test("steel browse links format: link list as content and links array", async (t) => {
  const c = ctx();
  mockFetch(t, () => Response.json({ content: { markdown: "x" }, metadata: { statusCode: 200, title: "L" }, links: [{ url: "https://a.example/", text: " A  link " }, { url: "https://a.example/", text: "dup" }, { url: "https://b.example/", text: "" }] }));
  const r = await STEEL.browse!({ url: "https://example.com/", format: "links" }, c);
  assert.deepEqual(r.links, [{ url: "https://a.example/", text: "A link" }, { url: "https://b.example/" }]);
  assert.equal(r.content, "- [A link](https://a.example/)\n- https://b.example/");
  assert.equal(r.linksCount, 2);
});

test("steel browse maxChars truncates and reports totalChars; default cap 100k; 0 = no cut", async (t) => {
  const c = ctx();
  const long = "x".repeat(150_000);
  mockFetch(t, () => Response.json({ content: { markdown: long }, metadata: { statusCode: 200 } }));
  const a = await STEEL.browse!({ url: "https://example.com/", maxChars: 10 }, c);
  assert.equal(a.content.length, 10);
  assert.equal(a.truncated, true);
  assert.equal(a.totalChars, 150_000);
  const b = await STEEL.browse!({ url: "https://example.com/" }, c);
  assert.equal(b.contentChars, 100_000);
  const d = await STEEL.browse!({ url: "https://example.com/", maxChars: 0 }, c);
  assert.equal(d.truncated, false);
  assert.equal(d.contentChars, 150_000);
  assert.deepEqual(truncate("abc", 2), { content: "ab", truncated: true, totalChars: 3 });
});

test("steel browse JS-heavy G2 page (recorded): DataDome interstitial flagged blocked, screenshot URL returned", async (t) => {
  const c = ctx();
  mockFetch(t, () => Response.json(fx("scrape-g2-datadome-screenshot.json")));
  const r = await STEEL.browse!({ url: "https://www.g2.com/products/searlo/reviews", screenshot: true }, c);
  assert.equal(r.blocked, true);
  assert.equal(r.blockedReason, "DataDome captcha");
  assert.equal(r.statusCode, 200);
  assert.match(r.screenshotUrl!, /^https:\/\/images\.steel\.dev\//);
  assert.ok(r.warnings?.some((w) => w.includes("DataDome")));
  assert.equal(detectBlock("<html>hello</html>", 200), undefined);
  assert.equal(detectBlock("<title>Just a moment...</title>", 403), "Cloudflare challenge");
});

test("steel browse screenshot / pdf formats use /v1/screenshot and /v1/pdf and return hosted URLs", async (t) => {
  const c = ctx();
  const calls = mockFetch(t, (u) => (u.pathname === "/v1/pdf" ? Response.json({ url: "https://files.steel.dev/x.pdf" }) : Response.json(fx("screenshot-example.json"))));
  const s = await STEEL.browse!({ url: "https://example.com/", format: "screenshot", fullPage: true }, c);
  assert.equal(calls[0].url.pathname, "/v1/screenshot");
  assert.deepEqual(calls[0].body, { url: "https://example.com/", fullPage: true });
  assert.match(s.screenshotUrl!, /^https:\/\/images\.steel\.dev\/.+\.png$/);
  assert.equal(s.content, "");
  const p = await STEEL.browse!({ url: "https://example.com/", format: "pdf" }, c);
  assert.equal(calls[1].url.pathname, "/v1/pdf");
  assert.deepEqual(calls[1].body, { url: "https://example.com/" });
  assert.equal(p.pdfUrl, "https://files.steel.dev/x.pdf");
});

// ---------- errors / key pool ----------

test("steel 401 invalid_api_key rotates to the next key and cools the bad one", async (t) => {
  const c = ctx(2);
  const calls = mockFetch(t, (_u, init) =>
    new Headers(init.headers).get("steel-api-key") === c.keys[0].key
      ? steelErr(401, "invalid_api_key", "Invalid Steel API key.")
      : Response.json(fx("scrape-example-markdown.json")),
  );
  // Make key 0 the first pick regardless of earlier balancing.
  const r = await STEEL.browse!({ url: "https://example.com/" }, { ...c, keys: c.keys });
  assert.equal(r.title, "Example Domain");
  const bad = calls.find((x) => x.key === c.keys[0].key);
  assert.ok(bad);
  assert.ok(getKeyRuntime("steel", c.keys[0].key).cooledUntil > Date.now() + 60_000);
  assert.equal(calls.at(-1)!.key, c.keys[1].key);
});

test("steel 402 insufficient_funds on every key -> KeyPoolExhaustedError, keys cooled", async (t) => {
  const c = ctx(2);
  mockFetch(t, () => steelErr(402, "insufficient_funds", "Your account is out of credits"));
  await assert.rejects(STEEL.browse!({ url: "https://example.com/" }, c), (e: any) => e.name === "KeyPoolExhaustedError" && e.status === 402);
  for (const k of c.keys) assert.ok(getKeyRuntime("steel", k.key).cooledUntil > Date.now());
});

test("steel 429 rate_limited cools the key for retryAfterSeconds, not the default 3 min", async (t) => {
  const c = ctx(1);
  mockFetch(t, () => steelErr(429, "rate_limited", "Rate limit exceeded.", { retryAfterSeconds: 7, retryable: true }));
  await assert.rejects(STEEL.browse!({ url: "https://example.com/" }, c), (e: any) => e.name === "KeyPoolExhaustedError");
  const left = getKeyRuntime("steel", c.keys[0].key).cooledUntil - Date.now();
  assert.ok(left > 3_000 && left <= 7_500, `cooldown ${left}`);
});

test("steel 429 concurrency_limit_reached without retry info cools ~15 s", async (t) => {
  const c = ctx(1);
  mockFetch(t, () => steelErr(429, "concurrency_limit_reached", "Concurrent session limit reached"));
  await assert.rejects(STEEL.browse!({ url: "https://example.com/" }, c));
  const left = getKeyRuntime("steel", c.keys[0].key).cooledUntil - Date.now();
  assert.ok(left > 10_000 && left <= 15_500, `cooldown ${left}`);
});

test("steel 403 deposit_required: clear message, not retried on other keys, no key cooldown", async (t) => {
  const c = ctx(2);
  const calls = mockFetch(t, () =>
    steelErr(403, "deposit_required", "This request uses a Steel proxy. On the Launch plan, ... set 'useProxy' to false", { retryable: false, param: "useProxy" }),
  );
  await assert.rejects(STEEL.browse!({ url: "https://example.com/", useProxy: true }, c), (e: any) => {
    assert.ok(e instanceof SteelRequestError);
    assert.match(e.message, /deposit_required/);
    assert.match(e.message, /\$10/);
    assert.equal(e.details.steelCode, "deposit_required");
    assert.equal(e.details.retryable, false);
    return true;
  });
  assert.equal(calls.length, 1);
  for (const k of c.keys) assert.equal(getKeyRuntime("steel", k.key).cooledUntil, 0);
});

test("steel 400 invalid region (recorded) is a request error, not a key failure", async (t) => {
  const c = ctx(2);
  const calls = mockFetch(t, () => new Response(JSON.stringify(fx("error-400-invalid-region.json")), { status: 400 }));
  await assert.rejects(STEEL.browse!({ url: "https://example.com/", region: "us-west" }, c), (e: any) => e instanceof SteelRequestError && /Invalid region/.test(e.message));
  assert.equal(calls.length, 1);
  assert.equal(getKeyRuntime("steel", c.keys[0].key).cooledUntil + getKeyRuntime("steel", c.keys[1].key).cooledUntil, 0);
});

test("steel 5xx surfaces as HttpError (no key rotation, key not cooled)", async (t) => {
  const c = ctx(2);
  const calls = mockFetch(t, () => steelErr(503, undefined, "No browser capacity is currently available."));
  await assert.rejects(STEEL.browse!({ url: "https://example.com/" }, c), (e: any) => e.name === "HttpError" && e.status === 503);
  assert.equal(calls.length, 1);
});

test("steel without keys -> NeedsKeyError", async () => {
  await assert.rejects(STEEL.browse!({ url: "https://example.com/" }, { keys: [] }), (e: any) => e.name === "NeedsKeyError");
});

test("steel checkKeyBalance validates the key for free and reports balance n/a", async (t) => {
  const c = ctx();
  const calls = mockFetch(t, () => Response.json({ sessions: [], nextCursor: null }));
  const b = await STEEL.checkKeyBalance!(c.keys[0], {});
  assert.equal(calls[0].url.toString(), "https://api.steel.dev/v1/sessions?limit=1");
  assert.equal(b.ok, true);
  assert.match(b.label, /n\/a/);
});

// ---------- concurrency gate ----------

test("withSteelSlot caps concurrent calls per key and honours abort while queued", async () => {
  let active = 0;
  let peak = 0;
  const job = () =>
    withSteelSlot("gate-test", 2, undefined, async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return 1;
    });
  await Promise.all([job(), job(), job(), job(), job()]);
  assert.equal(peak, 2);
  const ac = new AbortController();
  const hold = withSteelSlot("gate-abort", 1, undefined, () => new Promise((r) => setTimeout(r, 50)));
  const queued = withSteelSlot("gate-abort", 1, ac.signal, async () => 1);
  ac.abort(new Error("bye"));
  await assert.rejects(queued, /bye/);
  await hold;
  assert.deepEqual(steelGateLoad("gate-abort"), { active: 0, queued: 0 });
});

// ---------- session mode (own proxyUrl) ----------

function fakeBrowser(opts: { failGoto?: boolean } = {}) {
  const log: string[] = [];
  const page = {
    route: async () => { log.push("route"); },
    unrouteAll: async (o: any) => { log.push(`unrouteAll:${o?.behavior}`); },
    goto: async (url: string) => { log.push(`goto:${url}`); if (opts.failGoto) throw new Error("net::ERR_PROXY_CONNECTION_FAILED"); return { status: () => 200 }; },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    evaluate: async () => ({ markdown: "# Hi\n\nBody", links: [{ url: "https://x.example/", text: "X" }], text: "Hi Body", title: "Hi", description: "", language: "en" }),
    content: async () => "<html><body><h1>Hi</h1></body></html>",
    screenshot: async () => Buffer.from("png"),
    url: () => "https://example.com/final",
  };
  const browser = { contexts: () => [{ pages: () => [page] }], close: async () => { log.push("close"); } };
  return { browser, log };
}

test("steel session mode (proxyUrl): creates session with own proxy + bandwidth blocking, extracts, always releases, reads cost", async (t) => {
  const c = ctx();
  const fb = fakeBrowser();
  sessionHooks.connect = async (ws) => { fb.log.push(`connect:${ws}`); return fb.browser; };
  t.after(() => { delete sessionHooks.connect; });
  const calls = mockFetch(t, (u) => {
    if (u.pathname === "/v1/sessions") return Response.json({ id: "sess-1", websocketUrl: "wss://connect.steel.dev?sessionId=sess-1" }, { status: 201 });
    if (u.pathname.endsWith("/release")) return Response.json({ success: true });
    if (u.pathname.endsWith("/cost")) return Response.json({ id: "sess-1", totalCost: 0.000139, currency: "usd", unit: "dollar", usage: { browser: { unit: "second", value: 5 } } });
    return new Response("?", { status: 404 });
  });
  const r = await STEEL.browse!({ url: "https://example.com/", proxyUrl: "http://u:p@proxy.example:8080", includeLinks: true }, c);
  const create = calls.find((x) => x.url.pathname === "/v1/sessions")!;
  assert.equal(create.body.proxyUrl, "http://u:p@proxy.example:8080");
  assert.equal(create.body.useProxy, undefined);
  assert.equal(create.body.solveCaptcha, undefined);
  assert.deepEqual(create.body.optimizeBandwidth, { blockImages: true, blockMedia: true });
  assert.ok(calls.some((x) => x.url.pathname === "/v1/sessions/sess-1/release"));
  assert.deepEqual(fb.log.slice(-2), ["unrouteAll:ignoreErrors", "close"]);
  assert.equal(r.mode, "session");
  assert.equal(r.content, "# Hi\n\nBody");
  assert.equal(r.finalUrl, "https://example.com/final");
  assert.equal(r.statusCode, 200);
  assert.equal(r.costUsd, 0.000139);
  assert.deepEqual(r.links, [{ url: "https://x.example/", text: "X" }]);
});

test("steel session mode releases the session even when navigation fails; per-key browserProxyUrl triggers session mode", async (t) => {
  const c = ctx();
  c.keys[0].browserProxyUrl = "socks5://proxy.example:1080";
  const fb = fakeBrowser({ failGoto: true });
  sessionHooks.connect = async () => fb.browser;
  t.after(() => { delete sessionHooks.connect; });
  const calls = mockFetch(t, (u) =>
    u.pathname === "/v1/sessions" ? Response.json({ id: "sess-2", websocketUrl: "wss://connect.steel.dev?sessionId=sess-2" }, { status: 201 }) : Response.json({}),
  );
  await assert.rejects(STEEL.browse!({ url: "https://example.com/" }, c), /ERR_PROXY_CONNECTION_FAILED/);
  assert.equal(calls[0].body.proxyUrl, "socks5://proxy.example:1080");
  assert.ok(calls.some((x) => x.url.pathname === "/v1/sessions/sess-2/release"));
  assert.ok(fb.log.includes("close"));
});

// ---------- router + REST ----------

function tmpUsage(): UsageStore {
  return new UsageStore(mkdtempSync(join(tmpdir(), "s2a-steel-")));
}

function steelConfig(keys: KeyEntry[]): PolyConfig {
  return normalizeConfig(
    { engines: [{ id: "steel", enabled: true, browseEnabled: true, keys }], browseOrder: ["steel"], settings: {} },
    { knownIds: ["steel"], searchOrder: [], fetchOrder: [], browseOrder: ["steel"], defaultEnabled: { steel: true }, defaultBrowseEnabled: { steel: true } },
  );
}

test("router.browse: validates input, routes to steel, records history without base64 / full content", async (t) => {
  const c = ctx();
  const history: HistoryRecord[] = [];
  const router = new SearchRouter({ getConfig: () => steelConfig(c.keys), usage: tmpUsage(), adapters: [STEEL], history: { record: (e) => history.push(e) } });
  await assert.rejects(router.browse({ url: "" }), (e: any) => e instanceof RouterError && e.code === "INVALID_INPUT");
  await assert.rejects(router.browse({ url: "ftp://x.example/" }), (e: any) => e.code === "INVALID_INPUT");
  await assert.rejects(router.browse({ url: "https://x.example/", format: "pptx" as any }), (e: any) => e.code === "INVALID_INPUT");
  await assert.rejects(router.browse({ url: "https://x.example/", proxyUrl: "http://p:1", useProxy: true }), (e: any) => e.code === "INVALID_INPUT");
  await assert.rejects(router.browse({ url: "https://x.example/", delay: 99_999 }), (e: any) => e.code === "INVALID_INPUT");
  const calls = mockFetch(t, () => Response.json(fx("scrape-example-markdown.json")));
  const r = await router.browse({ url: "example.com", waitFor: undefined } as any);
  assert.equal(calls[0].body.url, "https://example.com/");
  assert.equal(r.engine, "steel");
  assert.equal(history.at(-1)!.kind, "browse");
  assert.equal(history.at(-1)!.result?.browse?.title, "Example Domain");
  assert.match(history.at(-1)!.input, /example\.com\/ \[markdown\]/);
});

test("router.browse: deposit_required -> INVALID_INPUT with the Steel hint, route not cooled; 5xx x2 cools the route", async (t) => {
  const c = ctx();
  const router = new SearchRouter({ getConfig: () => steelConfig(c.keys), usage: tmpUsage(), adapters: [STEEL] });
  let mode: "deposit" | "down" = "deposit";
  mockFetch(t, () => (mode === "deposit" ? steelErr(403, "deposit_required", "needs $10") : steelErr(502, undefined, "bad gateway")));
  await assert.rejects(router.browse({ url: "https://example.com/", useProxy: true }), (e: any) => {
    assert.equal(e.code, "INVALID_INPUT");
    assert.match(e.message, /deposit_required/);
    assert.equal(e.details.steelCode, "deposit_required");
    return true;
  });
  assert.deepEqual(router.cooldowns(), []);
  mode = "down";
  await assert.rejects(router.browse({ url: "https://example.com/a" }), (e: any) => e.code === "UPSTREAM_FAILURE");
  await assert.rejects(router.browse({ url: "https://example.com/b" }), (e: any) => e.code === "UPSTREAM_FAILURE");
  assert.equal(router.cooldowns()[0]?.engine, "steel:browse");
});

test("REST /api/v1/browse and routing toggle/order/timeout for browse", async (t) => {
  const c = ctx();
  const ref = { cfg: steelConfig(c.keys) };
  const router = new SearchRouter({ getConfig: () => ref.cfg, usage: tmpUsage(), adapters: [STEEL] });
  const deps: WebDeps = {
    configPath: "/tmp/x.json",
    getConfig: () => ref.cfg,
    saveConfig: (cfg) => { ref.cfg = cfg; },
    adapters: [STEEL],
    router,
    status: async () => [],
    month: () => "2026-12",
    testEngine: async () => ({ ok: true, ms: 1 }),
    historyList: () => [],
    historyClear: () => {},
  };
  const app = buildWebApp(deps);
  const send = (path: string, body: unknown, method = "POST") => app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  mockFetch(t, () => Response.json(fx("scrape-example-markdown.json")));
  const ok = await send("/api/v1/browse", { url: "https://example.com", maxChars: 20, waitFor: 500 });
  assert.equal(ok.status, 200);
  const j: any = await ok.json();
  assert.equal(j.ok, true);
  assert.equal(j.engine, "steel");
  assert.equal(j.title, "Example Domain");
  assert.equal(j.content.length, 20);
  assert.equal(j.truncated, true);
  const bad = await send("/api/v1/browse", {});
  assert.equal(bad.status, 400);
  assert.equal((await send("/api/routing", { toggle: { id: "steel", kind: "browse", enabled: false } }, "PUT")).status, 200);
  assert.equal(ref.cfg.engines[0].browseEnabled, false);
  const off = await send("/api/v1/browse", { url: "https://example.com" });
  assert.equal(((await off.json()) as any).code, "NO_AVAILABLE_ENGINE");
  assert.equal((await send("/api/settings", { browseTimeoutSec: 120 }, "PUT")).status, 200);
  assert.equal(ref.cfg.settings.browseTimeoutSec, 120);
  assert.equal((await send("/api/settings", { browseTimeoutSec: 999 }, "PUT")).status, 400);
});

test("config: browse order / toggle / timeout defaults and per-key browserProxyUrl survive normalize", () => {
  const cfg = normalizeConfig(
    { engines: [{ id: "steel", keys: [{ key: "k", enabled: true, browserProxyUrl: " http://p:1 " }] }] },
    { knownIds: ["steel"], searchOrder: [], fetchOrder: [], browseOrder: ["steel"], defaultEnabled: { steel: true }, defaultBrowseEnabled: { steel: true } },
  );
  assert.deepEqual(cfg.browseOrder, ["steel"]);
  assert.equal(cfg.engines[0].browseEnabled, true);
  assert.equal(cfg.settings.browseTimeoutSec, 90);
  assert.equal(cfg.engines[0].keys![0].browserProxyUrl, "http://p:1");
});
