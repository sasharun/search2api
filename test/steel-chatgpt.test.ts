import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askChatgptOnPage, citationsFrom, CHATGPT_RECIPE } from "../src/engines/steel-chatgpt.js";
import { STEEL } from "../src/engines/steel.js";
import { sessionHooks } from "../src/engines/steel-session.js";
import { QuotaExhaustedError } from "../src/engines/base.js";
import { AI_ORDER, DEFAULT_AI_ENABLED } from "../src/engines/index.js";
import { SearchRouter } from "../src/router.js";
import { UsageStore } from "../src/usage.js";
import type { EngineAdapter, KeyEntry } from "../src/types.js";
import type { PolyConfig as Cfg } from "../src/config.js";

const ANSWER = "## Best CRMs\n\n" + "HubSpot is a strong default for most startups. ".repeat(8);

function fakePage(snaps: { count: number; len: number; welcome: boolean }[], extract: any, opts: { leftover?: string } = {}) {
  const log: string[] = [];
  let i = 0;
  const input = {
    waitFor: async () => { log.push("waitFor"); },
    click: async () => { log.push("click"); },
    innerText: async () => opts.leftover ?? "",
    inputValue: async () => "",
  };
  const page = {
    goto: async (url: string) => { log.push(`goto:${url}`); return { status: () => 200 }; },
    locator: (sel: string) => { log.push(`locator:${sel}`); return { first: () => input }; },
    waitForTimeout: async (ms: number) => { log.push(`wait:${ms}`); },
    keyboard: {
      insertText: async (t: string) => { log.push(`insert:${t}`); },
      press: async (k: string) => { log.push(`press:${k}`); },
    },
    evaluate: async (js: string) => {
      if (js.includes("welcome")) return snaps[Math.min(i++, snaps.length - 1)];
      return extract;
    },
  };
  return { page, log };
}

const fast = { ...CHATGPT_RECIPE, pollMs: 0, resendAfterMs: 0 };

test("chatgpt recipe: waits 0.8 s, inserts the whole prompt once, Enter, done after 3 unchanged polls over 200 chars", async () => {
  const { page, log } = fakePage(
    [{ count: 0, len: 0, welcome: false }, { count: 1, len: 120, welcome: false }, { count: 1, len: 400, welcome: false }, { count: 1, len: 400, welcome: false }, { count: 1, len: 400, welcome: false }, { count: 1, len: 400, welcome: false }, { count: 1, len: 999, welcome: false }],
    { text: ANSWER, markdown: ANSWER, headings: ["Best CRMs"], links: [] },
  );
  const r = await askChatgptOnPage(page, "best crm for startups?", undefined, fast);
  assert.equal(r.complete, true);
  assert.equal(r.resent, false);
  assert.ok(log.includes("goto:https://chatgpt.com/"));
  assert.ok(log.includes(`locator:${CHATGPT_RECIPE.inputSelector}`));
  assert.equal(CHATGPT_RECIPE.inputSelector, '#prompt-textarea, [contenteditable="true"], textarea');
  assert.ok(log.indexOf("wait:800") < log.indexOf("insert:best crm for startups?"), "settle before typing");
  assert.equal(log.filter((l) => l.startsWith("insert:")).length, 1);
  assert.equal(log.filter((l) => l === "press:Enter").length, 1);
  assert.deepEqual(r.headings, ["Best CRMs"]);
});

test("chatgpt recipe: still on 'Where should we begin?' after sending -> resend once (no retype when text is left in the box)", async () => {
  const { page, log } = fakePage(
    [{ count: 0, len: 0, welcome: true }, { count: 0, len: 0, welcome: true }, { count: 1, len: 300, welcome: false }, { count: 1, len: 300, welcome: false }, { count: 1, len: 300, welcome: false }, { count: 1, len: 300, welcome: false }],
    { text: ANSWER, markdown: ANSWER, headings: [], links: [] },
    { leftover: "best crm" },
  );
  const r = await askChatgptOnPage(page, "best crm", undefined, fast);
  assert.equal(r.resent, true);
  assert.equal(log.filter((l) => l === "press:Enter").length, 2, "Enter pressed twice");
  assert.equal(log.filter((l) => l.startsWith("insert:")).length, 1, "prompt not typed twice");
});

test("chatgpt recipe: answer still growing at the deadline -> complete=false; nothing at all -> error", async () => {
  let n = 0;
  const growing = { goto: async () => ({}), locator: () => ({ first: () => ({ waitFor: async () => {}, click: async () => {}, innerText: async () => "", inputValue: async () => "" }) }), waitForTimeout: async () => { await new Promise((r) => setTimeout(r, 2)); }, keyboard: { insertText: async () => {}, press: async () => {} }, evaluate: async (js: string) => (js.includes("welcome") ? { count: 1, len: 300 + n++, welcome: false } : { text: ANSWER, markdown: ANSWER, headings: [], links: [] }) };
  const r = await askChatgptOnPage(growing, "q", undefined, { ...fast, timeoutMs: 40 });
  assert.equal(r.complete, false);
  const { page } = fakePage([{ count: 0, len: 0, welcome: false }], null);
  await assert.rejects(askChatgptOnPage(page, "q", undefined, { ...fast, timeoutMs: 20 }), /没拿到回答/);
});

test("citationsFrom keeps utm params, dedupes, drops chatgpt/openai links and numbers the rest", () => {
  const c = citationsFrom([
    { url: "https://www.hubspot.com/crm?utm_source=chatgpt.com", text: "HubSpot" },
    { url: "https://www.hubspot.com/crm?utm_source=chatgpt.com", text: "dup" },
    { url: "https://chatgpt.com/c/123", text: "x" },
    { url: "https://help.openai.com/x", text: "y" },
    { url: "https://attio.com/pricing?utm_source=chatgpt.com", title: "Attio pricing" },
  ]);
  assert.deepEqual(c, [
    { url: "https://www.hubspot.com/crm?utm_source=chatgpt.com", title: "HubSpot", domain: "hubspot.com", index: 1 },
    { url: "https://attio.com/pricing?utm_source=chatgpt.com", title: "Attio pricing", domain: "attio.com", index: 2 },
  ]);
});

test("steel aiAnswer(chatgpt): session without proxy, Google sign-in blocked, always released, cost + citations mapped", async (t) => {
  const routes: ((r: any) => any)[] = [];
  const page: any = fakePage(
    [{ count: 1, len: 400, welcome: false }, { count: 1, len: 400, welcome: false }, { count: 1, len: 400, welcome: false }, { count: 1, len: 400, welcome: false }],
    { text: ANSWER, markdown: ANSWER, headings: ["Best CRMs"], links: [{ url: "https://www.hubspot.com/?utm_source=chatgpt.com", text: "HubSpot" }] },
  ).page;
  page.route = async (_p: string, h: any) => { routes.push(h); };
  page.unrouteAll = async () => {};
  const closed: string[] = [];
  sessionHooks.connect = async () => ({ contexts: () => [{ pages: () => [page] }], close: async () => { closed.push("close"); } });
  t.after(() => { delete sessionHooks.connect; });
  const calls: { path: string; body: any }[] = [];
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (u.pathname === "/v1/sessions") return Response.json({ id: "s1", websocketUrl: "wss://connect.steel.dev?sessionId=s1" }, { status: 201 });
    if (u.pathname.endsWith("/cost")) return Response.json({ totalCost: 0.000806, usage: { browser: { unit: "second", value: 29 } } });
    return Response.json({});
  });
  const keys: KeyEntry[] = [{ id: "kc", key: `ste-cg-${Date.now()}`, enabled: true, browserProxyUrl: "http://should-not-be-used:1" }];
  const r = await STEEL.aiAnswer!({ query: "best crm", platform: "chatgpt" }, { keys, apiKey: keys[0].key });
  const create = calls.find((c) => c.path === "/v1/sessions")!;
  assert.equal(create.body.proxyUrl, undefined);
  assert.equal(create.body.useProxy, undefined);
  assert.equal(create.body.solveCaptcha, undefined);
  assert.ok(calls.some((c) => c.path === "/v1/sessions/s1/release"));
  assert.deepEqual(closed, ["close"]);
  // The page route drops images/fonts/media and the Google sign-in script.
  const decide = (url: string, type: string) => { let out = ""; routes[0]({ request: () => ({ url: () => url, resourceType: () => type }), abort: () => { out = "abort"; }, continue: () => { out = "continue"; } }); return out; };
  assert.equal(decide("https://accounts.google.com/gsi/client", "script"), "abort");
  assert.equal(decide("https://cdn.example/x.woff2", "font"), "abort");
  assert.equal(decide("https://chatgpt.com/backend-anon/x", "fetch"), "continue");
  assert.equal(r.platform, "chatgpt");
  assert.equal(r.complete, true);
  assert.equal(r.costUsd, 0.000806);
  assert.deepEqual(r.sources, ["hubspot.com"]);
  assert.equal(r.citations[0].url, "https://www.hubspot.com/?utm_source=chatgpt.com");
  await assert.rejects(STEEL.aiAnswer!({ query: "x", platform: "gemini" }, { keys }), /只支持 chatgpt/);
});

test("ai route: Steel is the chatgpt fallback after Searlo's daily quota", async () => {
  assert.deepEqual(AI_ORDER, ["searlo", "steel"]);
  assert.equal(DEFAULT_AI_ENABLED.steel, true);
  assert.deepEqual(STEEL.meta.aiPlatforms, ["chatgpt"]);
  const mk = (id: string, impl: Partial<EngineAdapter>): EngineAdapter => ({ meta: { id, label: id, homepage: "", signupUrl: "", keyless: "no", capabilities: ["ai"], monthlyFree: 0, quotaEndpoint: false, aiPlatforms: ["chatgpt"] }, ...impl });
  const adapters = [
    mk("searlo", { aiAnswer: async () => { throw new QuotaExhaustedError("searlo: AI 今日 20/20 已用完", Date.now() + 3600_000); } }),
    mk("steel", { aiAnswer: async (i) => ({ answer: "A", answerMarkdown: "A", citations: [], platform: i.platform }) }),
  ];
  const cfg: Cfg = { version: 1, engines: [{ id: "searlo", enabled: true, aiEnabled: true, apiKey: "a" }, { id: "steel", enabled: true, aiEnabled: true, apiKey: "b" }], fetchOrder: [], aiOrder: ["searlo", "steel"], settings: { port: 6277, token: "", monthlyLimits: {} } };
  const router = new SearchRouter({ getConfig: () => cfg, usage: new UsageStore(mkdtempSync(join(tmpdir(), "s2a-cg-"))), adapters });
  const r = await router.aiAnswer({ query: "q", platform: "chatgpt" });
  assert.equal(r.engine, "steel");
  assert.equal(r.attempts[0].engine, "searlo");
  assert.equal(r.attempts[0].ok, false);
});
