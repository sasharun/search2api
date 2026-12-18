import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SEARLO, detectTruncation, mapFullSerp, mapTbs, resolveCountry, searloAiQuota, searloAiTimeoutMs, serpIneligible } from "../src/engines/searlo.js";
import { SERPER } from "../src/engines/serper.js";
import { NoFailoverError, QuotaExhaustedError, getKeyRuntime } from "../src/engines/base.js";
import { getSearloKeyState, initSearloState, nextUtcMidnight, searloKeyHash, updateSearloKeyState } from "../src/engines/searlo-state.js";
import { SearchRouter, RouterError } from "../src/router.js";
import { buildWebApp, type WebDeps } from "../src/web/app.js";
import { requestCost } from "../src/quota.js";
import type { PolyConfig } from "../src/config.js";
import type { EngineAdapter, KeyEntry } from "../src/types.js";
import { UsageStore } from "../src/usage.js";

let n = 0;
function keys(count = 1, extra: Partial<KeyEntry> = {}): KeyEntry[] {
  const out: KeyEntry[] = [];
  for (let i = 0; i < count; i++) {
    n++;
    out.push({ id: `q${n}`, label: `K${n}`, key: `sk_quota_${n}_${Date.now()}_${Math.random()}`, enabled: true, ...extra });
  }
  return out;
}

function mockFetch(t: any, handler: (url: URL, init: any) => Response | Promise<Response>): { calls: { url: URL; init: any }[] } {
  const calls: { url: URL; init: any }[] = [];
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const u = new URL(String(url));
    calls.push({ url: u, init });
    return handler(u, init);
  });
  return { calls };
}

const aiOk = (over: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  new Response(
    JSON.stringify({
      success: true,
      answer: "Paris is the capital of France.",
      answerMarkdown: "**Paris** is the capital of France.",
      citations: [{ index: 1, url: "https://en.wikipedia.org/wiki/Paris?utm_source=chatgpt.com", title: "Paris", domain: "en.wikipedia.org" }],
      sources: ["en.wikipedia.org"],
      related: ["Population of Paris?"],
      model: "gemini-flash (anonymous)",
      complete: true,
      cached: false,
      ...over,
    }),
    { status: 200, headers: { "content-type": "application/json", ...headers } },
  );

const keyOf = (u: URL, init: any) => new Headers(init?.headers).get("x-api-key");

function tmpUsage(): UsageStore {
  return new UsageStore(mkdtempSync(join(tmpdir(), "s2a-quota-")));
}

// ---------- 1. per-key daily AI counter ----------

test("ai quota: counts successful answers per key, refuses locally at the limit with resetAt = next 00:00 UTC", async (t) => {
  const ks = keys(1, { aiDailyLimit: 2 });
  const { calls } = mockFetch(t, () => aiOk());
  const r1 = await SEARLO.aiAnswer!({ query: "q1", platform: "gemini" }, { keys: ks });
  assert.equal(r1.quota!.usedToday, 1);
  assert.equal(r1.quota!.dailyLimit, 2);
  assert.equal(r1.quota!.resetAt, new Date(nextUtcMidnight()).toISOString());
  const r2 = await SEARLO.aiAnswer!({ query: "q2", platform: "chatgpt" }, { keys: ks });
  assert.equal(r2.quota!.usedToday, 2);
  await assert.rejects(SEARLO.aiAnswer!({ query: "q3", platform: "copilot" }, { keys: ks }), (e: unknown) => {
    assert.ok(e instanceof QuotaExhaustedError);
    assert.equal((e as QuotaExhaustedError).details!.quotaExhausted, true);
    assert.equal((e as QuotaExhaustedError).details!.resetAt, new Date(nextUtcMidnight()).toISOString());
    assert.match((e as Error).message, /每日额度已用完.*2\/2/);
    return true;
  });
  assert.equal(calls.length, 2, "no upstream call once the local limit is reached");
});

test("ai quota: default limit is 20; 0 / null mean unlimited; a key at its limit is skipped for the next one", async (t) => {
  assert.equal(searloAiQuota(keys(1)[0]).dailyLimit, 20);
  assert.equal(searloAiQuota(keys(1, { aiDailyLimit: 0 })[0]).dailyLimit, null);
  assert.equal(searloAiQuota(keys(1, { aiDailyLimit: null })[0]).dailyLimit, null);
  const [a, b] = keys(2, { aiDailyLimit: 1 });
  updateSearloKeyState(a.key, (s) => void (s.aiUsed = 1));
  const { calls } = mockFetch(t, () => aiOk());
  const r = await SEARLO.aiAnswer!({ query: "q", platform: "gemini" }, { keys: [a, b] });
  assert.equal(calls.length, 1);
  assert.equal(keyOf(calls[0].url, calls[0].init), b.key);
  assert.equal(r.quota!.keyId, b.id);
});

test("ai quota: 400 / 403 FEATURE_NOT_AVAILABLE / 429 AT_CAPACITY / 503 are refunded (not counted) and do not cool the key", async (t) => {
  const [k] = keys(1);
  const replies = [
    new Response(JSON.stringify({ code: "VALIDATION_ERROR" }), { status: 400 }),
    new Response(JSON.stringify({ code: "FEATURE_NOT_AVAILABLE", retryable: false }), { status: 403 }),
    new Response(JSON.stringify({ code: "AT_CAPACITY" }), { status: 429, headers: { "retry-after": "20" } }),
    new Response(JSON.stringify({ code: "UPSTREAM_UNAVAILABLE" }), { status: 503, headers: { "retry-after": "5" } }),
  ];
  let i = 0;
  mockFetch(t, () => replies[i++]);
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "gemini" }, { keys: [k] }), /HTTP 400/);
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "gemini" }, { keys: [k] }), /FEATURE_NOT_AVAILABLE/);
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "gemini" }, { keys: [k] }), /HTTP 429/);
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "gemini" }, { keys: [k] }), /HTTP 503/);
  assert.equal(getSearloKeyState(k.key).aiUsed, 0);
  assert.equal(getKeyRuntime("searlo", k.key).cooledUntil, 0);
});

test("ai: perplexity / aimode / grok are refused without an upstream call and never advertised", async (t) => {
  const { calls } = mockFetch(t, () => aiOk());
  for (const p of ["perplexity", "aimode", "grok"]) {
    await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: p }, { keys: keys(1) }), /FEATURE_NOT_AVAILABLE/);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(SEARLO.meta.aiPlatforms, ["chatgpt", "copilot", "gemini"]);
});

test("ai quota: counter persists in the state file across restarts, stores no raw key, and rolls over at 00:00 UTC", async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), "s2a-searlo-state-")), "searlo-state.json");
  initSearloState(file);
  try {
    const [k] = keys(1);
    mockFetch(t, () => aiOk());
    await SEARLO.aiAnswer!({ query: "q", platform: "gemini" }, { keys: [k] });
    const raw = readFileSync(file, "utf8");
    assert.ok(!raw.includes(k.key), "raw API key must not be written");
    assert.equal(JSON.parse(raw).keys[searloKeyHash(k.key)].aiUsed, 1);
    initSearloState(file); // simulated restart
    assert.equal(getSearloKeyState(k.key).aiUsed, 1);
    assert.equal(getSearloKeyState(k.key, Date.now() + 86_400_000).aiUsed, 0);
  } finally {
    initSearloState(undefined);
  }
});

// ---------- 2. upstream 429 daily cap ----------

test("ai: upstream daily-cap 429 (used/limit/resetAt) syncs the counter, cools only AI on that key until resetAt, rotates", async (t) => {
  const [a, b] = keys(2);
  const resetAt = new Date(nextUtcMidnight()).toISOString();
  const { calls } = mockFetch(t, (u, init) =>
    keyOf(u, init) === a.key
      ? new Response(JSON.stringify({ success: false, message: "AI answer limit reached", used: 20, limit: 20, resetAt }), { status: 429 })
      : aiOk(),
  );
  const r = await SEARLO.aiAnswer!({ query: "q", platform: "chatgpt" }, { keys: [a, b] });
  assert.equal(calls.length, 2);
  assert.equal(r.quota!.keyId, b.id);
  const qa = searloAiQuota(a);
  assert.equal(qa.usedToday, 20);
  assert.equal(qa.cooledUntil, resetAt);
  assert.equal(getKeyRuntime("searlo", a.key).cooledUntil, 0, "SERP/maps on that key stay usable");
  // Next AI call goes straight to b without touching a.
  await SEARLO.aiAnswer!({ query: "q2", platform: "gemini" }, { keys: [a, b] });
  assert.equal(keyOf(calls[2].url, calls[2].init), b.key);
});

// ---------- 4. timeouts ----------

test("ai timeouts: defaults chatgpt/copilot 180 s, gemini 150 s, configurable via engine extra aiTimeoutSec", () => {
  assert.equal(searloAiTimeoutMs("chatgpt"), 180_000);
  assert.equal(searloAiTimeoutMs("copilot"), 180_000);
  assert.equal(searloAiTimeoutMs("gemini"), 150_000);
  assert.equal(searloAiTimeoutMs("gemini", { aiTimeoutSec: "240" }), 240_000);
  assert.equal(searloAiTimeoutMs("chatgpt", { aiTimeoutSec: "chatgpt=200,gemini=160" }), 200_000);
  assert.equal(searloAiTimeoutMs("gemini", { aiTimeoutSec: "chatgpt=200,gemini=160" }), 160_000);
});

test("ai: client timeout is counted, never retried or rotated, and flagged maybeCharged", async (t) => {
  const ks = keys(2);
  const { calls } = mockFetch(
    t,
    (_u, init) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      }),
  );
  const ac = new AbortController(); // AbortSignal.timeout() timers are unref'd and would let the test loop exit
  setTimeout(() => ac.abort(new DOMException("client timeout", "TimeoutError")), 40);
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "chatgpt" }, { keys: ks, signal: ac.signal }), (e: unknown) => {
    assert.ok(e instanceof NoFailoverError);
    assert.equal((e as NoFailoverError).details.maybeCharged, true);
    return true;
  });
  assert.equal(calls.length, 1);
  assert.equal(getSearloKeyState(keyOf(calls[0].url, calls[0].init)!).aiUsed, 1);
});

function routerConfig(over: Partial<PolyConfig> = {}): PolyConfig {
  return {
    version: 1,
    engines: [],
    fetchOrder: [],
    serpOrder: [],
    aiOrder: [],
    settings: { port: 6277, token: "", monthlyLimits: {} },
    ...over,
  } as PolyConfig;
}

function fake(id: string, impl: Partial<EngineAdapter>, aiPlatforms?: string[]): EngineAdapter {
  return {
    meta: { id, label: id, homepage: "https://x", signupUrl: "https://x", keyless: "no", capabilities: ["ai", "serp"], monthlyFree: 1, quotaEndpoint: false, ...(aiPlatforms ? { aiPlatforms } : {}) },
    ...impl,
  };
}

test("router: a maybe-charged timeout stops failover and carries maybeCharged in RouterError.details", async () => {
  let bCalled = false;
  const router = new SearchRouter({
    getConfig: () => routerConfig({ engines: [{ id: "a", enabled: true, aiEnabled: true, apiKey: "x" }, { id: "b", enabled: true, aiEnabled: true, apiKey: "y" }], aiOrder: ["a", "b"] }),
    usage: tmpUsage(),
    adapters: [
      fake("a", { aiAnswer: async () => { throw new NoFailoverError("timeout", { maybeCharged: true }); } }, ["chatgpt"]),
      fake("b", { aiAnswer: async (i) => { bCalled = true; return { answer: "b", answerMarkdown: "b", citations: [], platform: i.platform }; } }, ["chatgpt"]),
    ],
  });
  await assert.rejects(router.aiAnswer({ query: "q", platform: "chatgpt" }), (e: unknown) => {
    assert.ok(e instanceof RouterError);
    assert.equal((e as RouterError).code, "TIMEOUT");
    assert.equal((e as RouterError).details?.maybeCharged, true);
    return true;
  });
  assert.equal(bCalled, false);
});

test("router + REST: exhausted Searlo AI quota falls through to the next engine; alone it is QUOTA_EXHAUSTED (429) with resetAt", async (t) => {
  mockFetch(t, () => aiOk());
  const ks = keys(1, { aiDailyLimit: 1 });
  const fallback = fake("b", { aiAnswer: async (i) => ({ answer: "b", answerMarkdown: "b", citations: [], platform: i.platform }) }, ["gemini"]);
  const ref = {
    cfg: routerConfig({ engines: [{ id: "searlo", enabled: true, aiEnabled: true, keys: ks }, { id: "b", enabled: true, aiEnabled: true, apiKey: "y" }], aiOrder: ["searlo", "b"] }),
  };
  const router = new SearchRouter({ getConfig: () => ref.cfg, usage: tmpUsage(), adapters: [SEARLO, fallback] });
  const first = await router.aiAnswer({ query: "q", platform: "gemini" });
  assert.equal(first.engine, "searlo");
  assert.equal(first.quota!.usedToday, 1);
  const second = await router.aiAnswer({ query: "q2", platform: "gemini" });
  assert.equal(second.engine, "b");
  assert.match(second.attempts[0].error!, /每日额度已用完/);

  ref.cfg = routerConfig({ engines: [{ id: "searlo", enabled: true, aiEnabled: true, keys: ks }], aiOrder: ["searlo"] });
  const deps: WebDeps = {
    configPath: "/tmp/x.json",
    getConfig: () => ref.cfg,
    saveConfig: (c) => { ref.cfg = c; },
    adapters: [SEARLO],
    router,
    status: async () => [],
    month: () => "2026-12",
    testEngine: async () => ({ ok: true, ms: 1 }),
    historyList: () => [],
    historyClear: () => {},
  };
  const app = buildWebApp(deps);
  for (let i = 0; i < 2; i++) {
    // Twice: the engine is not cooled, so each call gets the precise reason again.
    const res = await app.request("/api/v1/ai", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "q3", platform: "gemini" }) });
    const j: any = await res.json();
    assert.equal(res.status, 429);
    assert.equal(j.code, "QUOTA_EXHAUSTED");
    assert.equal(j.quotaExhausted, true);
    assert.equal(j.resetAt, new Date(nextUtcMidnight()).toISOString());
  }
});

// ---------- 5. truncation ----------

test("truncation heuristic: Searching the web, stated count vs listed items, mid-sentence; normal answers pass", () => {
  assert.match(detectTruncation("Here are five companies:\n1. Acme\n2. Beta\nSearching the web")!, /Searching/);
  assert.match(detectTruncation("Here are five companies that do this:\n\n1. Acme — good.\n2. Beta — also good.")!, /5 项.*2 项/);
  assert.match(detectTruncation("The main reason this happens is that the supplier")!, /句中/);
  assert.match(detectTruncation("The top options are:")!, /:/);
  assert.match(detectTruncation("anything", false)!, /complete=false/);
  assert.equal(detectTruncation("Paris is the capital of France."), null);
  assert.equal(detectTruncation("Here are three tools:\n- A\n- B\n- C"), null);
  assert.equal(detectTruncation("Options:\n- First option without period"), null);
  assert.equal(detectTruncation("巴黎是法国的首都"), null);
  assert.equal(detectTruncation("See https://example.com/a for more on this topic and others too https://x.example/y"), null);
});

test("ai: a cut-short answer is complete:false + truncated; retryIncomplete re-runs once with cache=false", async (t) => {
  let i = 0;
  const { calls } = mockFetch(t, () =>
    i++ === 0
      ? aiOk({ answer: "Here are five companies:\n1. Acme\n2. Beta\nSearching the web", answerMarkdown: "Here are five companies:\n1. Acme\n2. Beta\nSearching the web", complete: true })
      : aiOk(),
  );
  const ks = keys(1);
  const plain = await SEARLO.aiAnswer!({ query: "q", platform: "chatgpt" }, { keys: ks });
  assert.equal(plain.complete, false);
  assert.equal(plain.truncated, true);
  assert.match(plain.truncatedReason!, /Searching/);
  i = 0;
  const retried = await SEARLO.aiAnswer!({ query: "q", platform: "chatgpt", retryIncomplete: true }, { keys: ks });
  assert.equal(retried.retried, true);
  assert.equal(retried.truncated, undefined);
  assert.equal(retried.complete, true);
  assert.equal(calls.at(-1)!.url.searchParams.get("cache"), "false");
  assert.equal(retried.quota!.usedToday, 3);
});

// ---------- 6. pass-through ----------

test("ai: fresh -> cache=false; citation URLs untouched; sources/related/model/cached/coalesced/creditsDeducted passed through", async (t) => {
  const { calls } = mockFetch(t, () => aiOk({ cached: true }, { "x-credits-deducted": "4", "x-ai-coalesced": "true", "x-credits-remaining": "2900" }));
  const ks = keys(1);
  const r = await SEARLO.aiAnswer!({ query: "q", platform: "gemini", fresh: true }, { keys: ks });
  assert.equal(calls[0].url.searchParams.get("cache"), "false");
  assert.equal(r.citations[0].url, "https://en.wikipedia.org/wiki/Paris?utm_source=chatgpt.com");
  assert.deepEqual(r.sources, ["en.wikipedia.org"]);
  assert.deepEqual(r.related, ["Population of Paris?"]);
  assert.equal(r.model, "gemini-flash (anonymous)");
  assert.equal(r.cached, true);
  assert.equal(r.upstreamCoalesced, true);
  assert.equal(r.creditsDeducted, 4);
  await SEARLO.aiAnswer!({ query: "q", platform: "gemini" }, { keys: ks });
  assert.equal(calls[1].url.searchParams.get("cache"), null, "cache left at Searlo's default unless fresh");
});

// ---------- 7. Serper-compatible SERP input ----------

test("serp tbs mapping: qdr:h/d/w/m/y[N] -> dateRestrict, unsupported parts dropped with warnings", () => {
  assert.deepEqual(mapTbs("qdr:w"), { dateRestrict: "w1", warnings: [] });
  assert.deepEqual(mapTbs("qdr:d3"), { dateRestrict: "d3", warnings: [] });
  assert.deepEqual(mapTbs("qdr:m6"), { dateRestrict: "m6", warnings: [] });
  assert.deepEqual(mapTbs("qdr:y"), { dateRestrict: "y1", warnings: [] });
  const h = mapTbs("qdr:h");
  assert.equal(h.dateRestrict, "d1");
  assert.equal(h.warnings.length, 1);
  const mixed = mapTbs("qdr:w,cdr:1,cd_min:1/1/2024,li:1");
  assert.equal(mixed.dateRestrict, "w1");
  assert.equal(mixed.warnings.length, 3);
  assert.deepEqual(mapTbs("qdr:h,li:1", true), { tbs: "qdr:h,li:1", warnings: [] });
});

test("serp location: countries map to gl, cities/states make Searlo ineligible", () => {
  assert.equal(resolveCountry("Germany"), "de");
  assert.equal(resolveCountry("DE"), "de");
  assert.equal(resolveCountry("united states"), "us");
  assert.equal(resolveCountry("UK"), "gb");
  assert.equal(resolveCountry("Austin, Texas, United States"), null);
  assert.equal(resolveCountry("Texas"), null);
  assert.equal(serpIneligible({ query: "q", location: "Germany" }), null);
  assert.match(serpIneligible({ query: "q", location: "Austin, Texas, United States" })!, /城市/);
});

test("searlo serp: num -> limit (1 call up to 10 and above 90, pages of 10 between), tbs -> dateRestrict, country location -> gl", async (t) => {
  const organic = (count: number, page: number) =>
    Array.from({ length: count }, (_, i) => ({ position: i + 1, title: `T${page}-${i}`, link: `https://r${page}-${i}.example`, snippet: "s" }));
  const { calls } = mockFetch(t, (u) => {
    const limit = Number(u.searchParams.get("limit"));
    const page = Number(u.searchParams.get("page") || 1);
    return Response.json({ organic: organic(limit, page), totalResults: 1000 }, { headers: { "x-credits-deducted": limit > 10 ? "10" : "1", "x-credits-remaining": "2800" } });
  });
  const ks = keys(1);
  const r5 = await SEARLO.serp!({ query: "cnc machining service", num: 5, tbs: "qdr:w", location: "Germany", gl: "us" }, { keys: ks });
  assert.equal(calls[0].url.searchParams.get("limit"), "5");
  assert.equal(calls[0].url.searchParams.get("dateRestrict"), "w1");
  assert.equal(calls[0].url.searchParams.get("gl"), "de");
  assert.equal(r5.organic.length, 5);
  assert.equal(r5.creditsDeducted, 1);
  const r100 = await SEARLO.serp!({ query: "q", num: 100 }, { keys: ks });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.searchParams.get("limit"), "100");
  assert.equal(r100.organic.length, 100);
  await SEARLO.serp!({ query: "q", num: 30 }, { keys: ks });
  assert.deepEqual(calls.slice(2).map((c) => c.url.searchParams.get("limit")), ["10", "10", "10"]);
  const w = await SEARLO.serp!({ query: "q", tbs: "qdr:w,sbd:1" }, { keys: ks });
  assert.deepEqual(w.warnings, ['tbs "sbd:1": Searlo 不支持，已丢弃']);
  assert.equal(requestCost(SEARLO, "serp", { query: "q", num: 5 }), 1);
  assert.equal(requestCost(SEARLO, "serp", { query: "q", num: 30 }), 3);
  assert.equal(requestCost(SEARLO, "serp", { query: "q", num: 100 }), 10);
  assert.equal(requestCost(SEARLO, "serp", { query: "q", num: 10, rich: true }), 3);
});

test("router serp: a city-level location skips Searlo without a call (listed in attempts) and Serper gets location + tbs", async (t) => {
  const { calls } = mockFetch(t, () => Response.json({ organic: [{ position: 1, title: "Local", link: "https://local.example" }] }));
  const router = new SearchRouter({
    getConfig: () =>
      routerConfig({
        engines: [
          { id: "searlo", enabled: true, serpEnabled: true, keys: keys(1) },
          { id: "serper", enabled: true, serpEnabled: true, keys: keys(1) },
        ],
        serpOrder: ["searlo", "serper"],
      }),
    usage: tmpUsage(),
    adapters: [SEARLO, SERPER],
  });
  const r = await router.serp({ query: "cnc machining service", gl: "us", location: "Austin, Texas, United States", tbs: "qdr:w" });
  assert.equal(r.engine, "serper");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.host, "google.serper.dev");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.location, "Austin, Texas, United States");
  assert.equal(body.tbs, "qdr:w");
  assert.deepEqual([r.attempts[0].engine, r.attempts[0].ok, r.attempts[0].ms], ["searlo", false, 0]);
  assert.match(r.attempts[0].error!, /城市/);
  // Country location stays on Searlo.
  const r2 = await router.serp({ query: "q", location: "Germany" });
  assert.equal(r2.engine, "searlo");
});

// ---------- 8. full /serp mapping ----------

test("searlo rich serp: GET /serp mapped (url, localResults -> places, PAA, KG, related, AI Overview refs, answerBox null)", async (t) => {
  const { calls } = mockFetch(t, () =>
    Response.json(
      {
        success: true,
        organic: [{ position: 1, title: "A", url: "https://a.example/x", displayedUrl: "a.example › x", snippet: "sa", date: "Sep 1, 2026" }],
        localResults: [{ position: 1, title: "Shop", type: "Machine shop", address: "1 Main", rating: 4.8, reviews: 12, gpsCoordinates: { latitude: 30.1, longitude: -97.7 }, placeId: "P", phone: null }],
        peopleAlsoAsk: [{ question: "What is CNC?" }],
        knowledgeGraph: { title: "CNC", type: "Process" },
        relatedSearches: [{ query: "cnc near me" }],
        aioverview: { text: "CNC is...", markdown: "CNC is...", sources: [{ position: 1, title: "Src", url: "https://www.google.com/url?q=https://s.example", domain: "s.example", redirectUrl: null }], complete: true },
        pagesFetched: 1,
      },
      { headers: { "x-credits-deducted": "3", "x-credits-remaining": "2700" } },
    ),
  );
  const r = await SEARLO.serp!({ query: "cnc", rich: true, tbs: "qdr:w" }, { keys: keys(1) });
  assert.equal(calls[0].url.pathname, "/api/v1/serp");
  assert.equal(calls[0].url.searchParams.get("tbs"), "qdr:w");
  assert.deepEqual(r.organic[0], { position: 1, title: "A", url: "https://a.example/x", snippet: "sa", displayedUrl: "a.example › x", date: "Sep 1, 2026" });
  assert.equal(r.places![0].title, "Shop");
  assert.equal(r.places![0].category, "Machine shop");
  assert.equal(r.places![0].lat, 30.1);
  assert.deepEqual(r.peopleAlsoAsk, [{ question: "What is CNC?" }]);
  assert.deepEqual(r.knowledgeGraph, { title: "CNC", type: "Process" });
  assert.deepEqual(r.relatedSearches, [{ query: "cnc near me" }]);
  assert.equal(r.aiOverview!.text, "CNC is...");
  assert.equal(r.aiOverview!.references[0].url, "https://www.google.com/url?q=https://s.example");
  assert.equal(r.answerBox, null);
  assert.equal(r.creditsDeducted, 3);
  assert.equal(mapFullSerp({ organic: [], aioverview: null }).aiOverview, null);
});

// ---------- 9. balance from headers ----------

test("balance: X-Credits-Remaining from the latest call updates the key and is preferred over /credit/balance", async (t) => {
  const { calls } = mockFetch(t, (u) =>
    u.pathname.endsWith("/credit/balance")
      ? Response.json({ data: { balance: 3000 } })
      : Response.json({ organic: [{ position: 1, title: "T", link: "https://t.example" }] }, { headers: { "x-credits-remaining": "2961", "x-credits-deducted": "1" } }),
  );
  const [k] = keys(1);
  await SEARLO.serp!({ query: "q" }, { keys: [k] });
  const info = SEARLO.keyInfo!(k);
  assert.equal(info.balance!.remaining, 2961);
  assert.match(info.balance!.label, /X-Credits-Remaining/);
  assert.equal(info.aiQuota!.usedToday, 0);
  const bal = await SEARLO.checkKeyBalance!(k, {});
  assert.equal(bal.remaining, 2961);
  assert.equal(calls.filter((c) => c.url.pathname.endsWith("/credit/balance")).length, 0);
  // Without header data, /credit/balance is still used.
  const [fresh] = keys(1);
  assert.equal((await SEARLO.checkKeyBalance!(fresh, {})).remaining, 3000);
});
