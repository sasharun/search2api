import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchRouter, RouterError } from "../src/router.js";
import { normalizeConfig, type PolyConfig } from "../src/config.js";
import { buildWebApp, type WebDeps } from "../src/web/app.js";
import type { AiInput, EmailInput, EngineAdapter, HistoryRecord, MapsInput } from "../src/types.js";
import { UsageStore } from "../src/usage.js";

function tmpUsage(): UsageStore {
  return new UsageStore(mkdtempSync(join(tmpdir(), "s2a-extra-")));
}

function adapter(id: string, impl: Partial<EngineAdapter>, aiPlatforms?: string[]): EngineAdapter {
  return {
    meta: {
      id,
      label: id,
      homepage: "https://example.com",
      signupUrl: "https://example.com",
      keyless: "no",
      capabilities: ["maps", "ai", "email"],
      monthlyFree: 1000,
      quotaEndpoint: false,
      ...(aiPlatforms ? { aiPlatforms } : {}),
    },
    ...impl,
  };
}

function config(over: Partial<PolyConfig> = {}): PolyConfig {
  return {
    version: 1,
    engines: [
      { id: "a", enabled: true, mapsEnabled: true, aiEnabled: true, emailEnabled: true, apiKey: "ka" },
      { id: "b", enabled: true, mapsEnabled: true, aiEnabled: true, emailEnabled: true, apiKey: "kb" },
    ],
    fetchOrder: [],
    mapsOrder: ["a", "b"],
    aiOrder: ["a", "b"],
    emailOrder: ["a", "b"],
    settings: { port: 6277, token: "", monthlyLimits: {} },
    ...over,
  };
}

const place = (title: string) => ({ places: [{ position: 1, title }] });

test("maps: priority failover across mapsOrder, attempts and history recorded", async () => {
  const history: HistoryRecord[] = [];
  const seen: MapsInput[] = [];
  const router = new SearchRouter({
    getConfig: () => config(),
    usage: tmpUsage(),
    history: { record: (e) => history.push(e) },
    adapters: [
      adapter("a", { maps: async () => { throw new Error("boom"); } }),
      adapter("b", { maps: async (input) => { seen.push(input); return place("B place"); } }),
    ],
  });
  const r = await router.maps({ query: " coffee ", location: "San Jose", gl: "US", num: 50 });
  assert.equal(r.engine, "b");
  assert.deepEqual(r.attempts.map((x) => [x.engine, x.ok]), [["a", false], ["b", true]]);
  assert.deepEqual(seen[0], { query: "coffee", location: "San Jose", gl: "us", hl: "en", num: 20 });
  assert.equal(history.at(-1)!.kind, "maps");
  assert.equal(history.at(-1)!.result!.places![0].title, "B place");
});

test("maps: mapsEnabled=false engines are skipped; invalid ll rejected as INVALID_INPUT", async () => {
  const cfg = config();
  cfg.engines[0].mapsEnabled = false;
  const router = new SearchRouter({
    getConfig: () => cfg,
    usage: tmpUsage(),
    adapters: [adapter("a", { maps: async () => place("A") }), adapter("b", { maps: async () => place("B") })],
  });
  assert.equal((await router.maps({ query: "x" })).engine, "b");
  await assert.rejects(router.maps({ query: "x", ll: "37,-121" }), (e: unknown) => e instanceof RouterError && e.code === "INVALID_INPUT");
});

test("ai: platform filters engines, per-platform order overrides aiOrder, disabled platform refused", async () => {
  const calls: string[] = [];
  const mk = (id: string) => async (input: AiInput) => {
    calls.push(`${id}:${input.platform}`);
    return { answer: id, answerMarkdown: id, citations: [], platform: input.platform };
  };
  let cfg = config({ aiPlatformOrder: { gemini: ["b"] } });
  const router = new SearchRouter({
    getConfig: () => cfg,
    usage: tmpUsage(),
    adapters: [adapter("a", { aiAnswer: mk("a") }, ["chatgpt", "gemini"]), adapter("b", { aiAnswer: mk("b") }, ["gemini", "copilot"])],
  });
  assert.equal((await router.aiAnswer({ query: "q", platform: "chatgpt" })).engine, "a");
  assert.equal((await router.aiAnswer({ query: "q", platform: "copilot" })).engine, "b");
  assert.equal((await router.aiAnswer({ query: "q", platform: "GEMINI" })).engine, "b");
  assert.deepEqual(calls, ["a:chatgpt", "b:copilot", "b:gemini"]);
  await assert.rejects(router.aiAnswer({ query: "q", platform: "grok" }), (e: unknown) => e instanceof RouterError && e.code === "INVALID_INPUT");
  cfg = config({ settings: { port: 6277, token: "", monthlyLimits: {}, aiPlatforms: { chatgpt: false } } });
  await assert.rejects(router.aiAnswer({ query: "q", platform: "chatgpt" }), /已在配置中关闭/);
  assert.deepEqual(router.aiPlatforms().map((p) => [p.id, p.enabled]), [["chatgpt", false], ["gemini", true], ["copilot", true]]);
});

test("ai: uses aiTimeoutSec (not the 20s search default) and a failure cools only that platform", async () => {
  let now = 1_000_000;
  const cfg = config({ settings: { port: 6277, token: "", monthlyLimits: {}, searchTimeoutSec: 5, aiTimeoutSec: 120 } });
  let chatgptCalls = 0;
  const router = new SearchRouter({
    getConfig: () => cfg,
    usage: tmpUsage(),
    now: () => now,
    adapters: [
      adapter(
        "a",
        {
          aiAnswer: async (input) => {
            if (input.platform === "chatgpt") {
              chatgptCalls++;
              const { HttpError } = await import("../src/engines/base.js");
              throw new HttpError(429, "AT_CAPACITY", "https://api.example/ai", "30");
            }
            await new Promise((r) => setTimeout(r, 30));
            return { answer: "ok", answerMarkdown: "ok", citations: [], platform: input.platform };
          },
          maps: async () => place("still fine"),
        },
        ["chatgpt", "gemini"],
      ),
    ],
  });
  cfg.engines = [cfg.engines[0]];
  await assert.rejects(router.aiAnswer({ query: "q", platform: "chatgpt" }), (e: unknown) => e instanceof RouterError && e.code === "UPSTREAM_FAILURE");
  // chatgpt is cooling (Retry-After 30s) ...
  await assert.rejects(router.aiAnswer({ query: "q2", platform: "chatgpt" }), (e: unknown) => e instanceof RouterError && e.code === "NO_AVAILABLE_ENGINE");
  assert.equal(chatgptCalls, 1);
  // ... but gemini and maps on the same engine are not.
  assert.equal((await router.aiAnswer({ query: "q", platform: "gemini" })).answer, "ok");
  assert.equal((await router.maps({ query: "x" })).places[0].title, "still fine");
  assert.ok(router.cooldowns().some((c) => c.engine === "a:ai:chatgpt"));
  now += 31_000;
  await assert.rejects(router.aiAnswer({ query: "q3", platform: "chatgpt" }), (e: unknown) => e instanceof RouterError && e.code === "UPSTREAM_FAILURE");
  assert.equal(chatgptCalls, 2);
});

test("email: syntax check is local; batch dedupes, caps at 25, keeps per-address errors", async () => {
  const seen: string[] = [];
  const router = new SearchRouter({
    getConfig: () => config(),
    usage: tmpUsage(),
    adapters: [
      adapter("a", {
        verifyEmail: async (input: EmailInput) => {
          seen.push(input.email);
          if (input.email.startsWith("down")) throw new Error("upstream down");
          return { email: input.email, status: "valid", score: 99 };
        },
      }),
    ],
  });
  await assert.rejects(router.verifyEmail({ email: "not-an-email" }), (e: unknown) => e instanceof RouterError && e.code === "INVALID_INPUT");
  assert.equal(seen.length, 0);
  const res = await router.verifyEmails(["x@acme.io", "x@acme.io", "bad", "down@acme.io"]);
  assert.equal(res.length, 3);
  assert.deepEqual(res.map((r) => (r.ok ? r.status : r.code)), ["valid", "INVALID_INPUT", "UPSTREAM_FAILURE"]);
  await assert.rejects(router.verifyEmails(Array.from({ length: 26 }, (_, i) => `u${i}@acme.io`)), /最多/);
});

test("config: new orders/toggles/timeouts normalize with defaults and keep custom values", () => {
  const d = {
    knownIds: ["searlo", "serper"],
    searchOrder: ["searlo", "serper"],
    fetchOrder: [],
    mapsOrder: ["searlo", "serper"],
    aiOrder: ["searlo"],
    emailOrder: ["searlo"],
    defaultEnabled: { searlo: true, serper: true },
    defaultMapsEnabled: { searlo: true, serper: true },
    defaultAiEnabled: { searlo: true },
    defaultEmailEnabled: { searlo: true },
  };
  const fresh = normalizeConfig(null, d);
  assert.deepEqual(fresh.mapsOrder, ["searlo", "serper"]);
  assert.equal(fresh.settings.aiTimeoutSec, 120);
  assert.equal(fresh.settings.mapsTimeoutSec, 30);
  assert.equal(fresh.engines.find((e) => e.id === "searlo")!.aiEnabled, true);
  assert.equal(fresh.engines.find((e) => e.id === "serper")!.aiEnabled, false);
  // An existing install (serper already configured) picks up maps for serper by default.
  const migrated = normalizeConfig({ engines: [{ id: "serper", enabled: true, serpEnabled: true }], fetchOrder: [] }, d);
  assert.equal(migrated.engines.find((e) => e.id === "serper")!.mapsEnabled, true);
  const custom = normalizeConfig(
    { engines: [], fetchOrder: [], mapsOrder: ["serper", "bogus"], aiPlatformOrder: { gemini: ["searlo", "nope"], "BAD KEY": ["searlo"] }, settings: { aiTimeoutSec: 200, aiPlatforms: { copilot: false, x: "no" } } },
    d,
  );
  assert.deepEqual(custom.mapsOrder, ["serper", "searlo"]);
  assert.deepEqual(custom.aiPlatformOrder, { gemini: ["searlo"] });
  assert.equal(custom.settings.aiTimeoutSec, 200);
  assert.deepEqual(custom.settings.aiPlatforms, { copilot: false });
});

function webDeps(cfgRef: { cfg: PolyConfig }, router: SearchRouter, adapters: EngineAdapter[]): WebDeps {
  return {
    configPath: "/tmp/x.json",
    getConfig: () => cfgRef.cfg,
    saveConfig: (c) => { cfgRef.cfg = c; },
    adapters,
    router,
    status: async () => [],
    month: () => "2026-12",
    testEngine: async () => ({ ok: true, ms: 1 }),
    historyList: () => [],
    historyClear: () => {},
  };
}

test("REST: /api/v1/maps, /api/v1/ai, /api/v1/email/verify (single + batch) and routing toggles", async () => {
  const adapters = [
    adapter(
      "a",
      {
        maps: async () => ({ places: [{ position: 1, title: "Cafe", address: "1 Main St", rating: 4.5, reviews: 10, lat: 1, lng: 2 }], ll: "@1,2,13z" }),
        aiAnswer: async (input) => ({ answer: "Paris", answerMarkdown: "**Paris**", citations: [{ url: "https://w.example", title: "W" }], platform: input.platform, model: "" }),
        verifyEmail: async (input) => ({ email: input.email, status: input.email.startsWith("no") ? "invalid" : "valid", score: 90 }),
      },
      ["chatgpt", "gemini"],
    ),
  ];
  const ref = { cfg: config({ engines: [config().engines[0]], mapsOrder: ["a"], aiOrder: ["a"], emailOrder: ["a"] }) };
  const router = new SearchRouter({ getConfig: () => ref.cfg, usage: tmpUsage(), adapters });
  const app = buildWebApp(webDeps(ref, router, adapters));
  const post = (path: string, body: unknown, method = "POST") =>
    app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  let res = await post("/api/v1/maps", { query: "coffee", ll: "@1,2,13z" });
  let j: any = await res.json();
  assert.equal(res.status, 200);
  assert.equal(j.engine, "a");
  assert.equal(j.places[0].title, "Cafe");
  assert.equal(j.searchedLl, "@1,2,13z");
  assert.match(j.markdown, /#1 Cafe/);

  res = await post("/api/v1/maps", {});
  assert.equal(res.status, 400);

  res = await post("/api/v1/ai", { query: "capital of France", platform: "gemini" });
  j = await res.json();
  assert.equal(j.platform, "gemini");
  assert.equal(j.answerMarkdown, "**Paris**");
  assert.deepEqual(j.citations, [{ url: "https://w.example", title: "W" }]);
  assert.match(j.markdown, /Sources:\n\[1\] W — https:\/\/w.example/);

  res = await post("/api/v1/ai", { query: "q", platform: "copilot" });
  assert.equal(res.status, 400);

  res = await post("/api/v1/email/verify", { email: "hi@acme.io" });
  j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.status, "valid");
  assert.equal(j.engine, "a");

  res = await post("/api/v1/email/verify", { emails: ["hi@acme.io", "no@acme.io", "broken"] });
  j = await res.json();
  assert.equal(j.count, 3);
  assert.deepEqual(j.summary, { valid: 1, invalid: 1, failed: 1 });

  res = await post("/api/routing", { aiPlatform: { platform: "gemini", enabled: false }, toggle: { id: "a", kind: "maps", enabled: false } }, "PUT");
  j = await res.json();
  assert.equal(ref.cfg.settings.aiPlatforms!.gemini, false);
  assert.equal(ref.cfg.engines[0].mapsEnabled, false);
  assert.deepEqual(j.config.aiPlatforms.find((p: any) => p.id === "gemini"), { id: "gemini", enabled: false, engines: ["a"] });
  res = await post("/api/v1/ai", { query: "q", platform: "gemini" });
  assert.equal(res.status, 503);
  res = await post("/api/v1/maps", { query: "coffee" });
  assert.equal(res.status, 503);

  res = await post("/api/settings", { aiTimeoutSec: 150, mapsTimeoutSec: 4 }, "PUT");
  assert.equal(res.status, 400);
  res = await post("/api/settings", { aiTimeoutSec: 150 }, "PUT");
  assert.equal(res.status, 200);
  assert.equal(ref.cfg.settings.aiTimeoutSec, 150);
});
