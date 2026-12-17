import { test } from "node:test";
import assert from "node:assert/strict";
import { SEARLO, mapEmailStatus, mapsQuery } from "../src/engines/searlo.js";
import { SERPER } from "../src/engines/serper.js";
import { requestCost } from "../src/quota.js";
import type { KeyEntry } from "../src/types.js";

let n = 0;
/** Fresh key per test so per-key cooldown state never leaks between tests. */
function ctx() {
  const keys: KeyEntry[] = [{ id: `k${++n}`, key: `sk_test_${n}_${Date.now()}`, enabled: true }];
  return { keys, apiKey: keys[0].key };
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

test("searlo maps: sends q/ll/gl/hl/limit with x-api-key and normalizes places", async (t) => {
  const c = ctx();
  const { calls } = mockFetch(t, () =>
    Response.json({
      searchParameters: { q: "coffee", ll: "@37.3382,-121.8863,13z" },
      places: [
        {
          position: 1,
          title: "Moonwake Coffee",
          placeId: "ChIJabc",
          cid: "0x1:0x2",
          category: "Coffee shop",
          rating: 4.7,
          reviews: 604,
          price: "$$",
          address: "1412 Saratoga Ave, San Jose, CA",
          latitude: 37.29,
          longitude: -121.98,
          website: "https://moonwake.example/",
          phone: "(408) 555-0100",
          openState: "Open · Closes 5 PM",
          openNow: true,
          businessStatus: "OPERATIONAL",
          hours: null,
        },
        { position: 2 }, // no title -> dropped
      ],
    }),
  );
  const r = await SEARLO.maps!({ query: "coffee", ll: "@37.3382,-121.8863,13z", gl: "us", hl: "en", num: 5 }, c);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.origin + calls[0].url.pathname, "https://api.searlo.tech/api/v1/search/maps");
  assert.equal(calls[0].url.searchParams.get("q"), "coffee");
  assert.equal(calls[0].url.searchParams.get("ll"), "@37.3382,-121.8863,13z");
  assert.equal(calls[0].url.searchParams.get("limit"), "5");
  assert.equal(new Headers(calls[0].init.headers).get("x-api-key"), c.keys[0].key);
  assert.equal(r.ll, "@37.3382,-121.8863,13z");
  assert.equal(r.places.length, 1);
  assert.deepEqual(
    { ...r.places[0] },
    {
      position: 1,
      title: "Moonwake Coffee",
      address: "1412 Saratoga Ave, San Jose, CA",
      lat: 37.29,
      lng: -121.98,
      rating: 4.7,
      reviews: 604,
      category: "Coffee shop",
      phone: "(408) 555-0100",
      website: "https://moonwake.example/",
      placeId: "ChIJabc",
      cid: "0x1:0x2",
      price: "$$",
      hours: undefined,
      openNow: true,
      openState: "Open · Closes 5 PM",
      businessStatus: "OPERATIONAL",
      thumbnailUrl: undefined,
    },
  );
});

test("maps location text is appended to the query only when no ll is given", () => {
  assert.equal(mapsQuery({ query: "dentist", location: "Austin, TX" }), "dentist in Austin, TX");
  assert.equal(mapsQuery({ query: "dentist in austin, tx", location: "Austin, TX" }), "dentist in austin, tx");
  assert.equal(mapsQuery({ query: "dentist", location: "Austin, TX", ll: "@30.2,-97.7,13z" }), "dentist");
});

test("searlo ai: calls /search/ai/{platform}, maps answer, markdown and deduped citations", async (t) => {
  const { calls } = mockFetch(t, () =>
    Response.json({
      success: true,
      answer: "Plain answer",
      answerMarkdown: "**Plain** answer",
      citations: [
        { index: 1, url: "https://a.example/x", title: "A", domain: "a.example" },
        { index: 2, url: "https://a.example/x", title: "dup" },
        { index: 3, url: "https://b.example" },
      ],
      model: "gemini-flash (anonymous)",
      complete: true,
      related: ["follow up?"],
    }),
  );
  const r = await SEARLO.aiAnswer!({ query: "best crm", platform: "gemini", gl: "us", hl: "en" }, ctx());
  assert.equal(calls[0].url.pathname, "/api/v1/search/ai/gemini");
  assert.equal(calls[0].url.searchParams.get("q"), "best crm");
  assert.equal(calls[0].url.searchParams.get("gl"), "us");
  assert.equal(r.answer, "Plain answer");
  assert.equal(r.answerMarkdown, "**Plain** answer");
  assert.equal(r.platform, "gemini");
  assert.equal(r.model, "gemini-flash (anonymous)");
  assert.equal(r.complete, true);
  assert.deepEqual(r.related, ["follow up?"]);
  assert.deepEqual(r.citations, [{ url: "https://a.example/x", title: "A", domain: "a.example" }, { url: "https://b.example" }]);
});

test("searlo ai: unsupported platform is rejected before any upstream call; empty answer is an error", async (t) => {
  const { calls } = mockFetch(t, () => Response.json({ success: true, answer: "", answerMarkdown: "" }));
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "perplexity" }, ctx()), /不支持的 AI 平台/);
  assert.equal(calls.length, 0);
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "chatgpt" }, ctx()), /searlo chatgpt/);
});

test("searlo ai: 429 AT_CAPACITY surfaces as HttpError without rotating to the next key", async (t) => {
  const keys: KeyEntry[] = [
    { id: "a", key: `sk_cap_a_${Date.now()}`, enabled: true },
    { id: "b", key: `sk_cap_b_${Date.now()}`, enabled: true },
  ];
  const { calls } = mockFetch(t, () => new Response(JSON.stringify({ code: "AT_CAPACITY" }), { status: 429, headers: { "retry-after": "20" } }));
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "chatgpt" }, { keys }), /HTTP 429/);
  assert.equal(calls.length, 1);
});

test("searlo email: posts {email} and maps details; accept_all -> catch_all", async (t) => {
  const { calls } = mockFetch(t, () =>
    Response.json({
      statusCode: 200,
      data: {
        email: "info@acme.example",
        status: "accept_all",
        score: 60,
        reason: "accept_all",
        retryable: false,
        didYouMean: null,
        details: { format: true, mailProvider: "Google Workspace", catchAll: true, disposable: false, roleAccount: true, freeProvider: false, smtpCheck: true, mxFound: true },
      },
    }),
  );
  const r = await SEARLO.verifyEmail!({ email: "info@acme.example" }, ctx());
  assert.equal(calls[0].url.pathname, "/api/v1/email-verifier/verify");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: "info@acme.example" });
  assert.deepEqual(r, {
    email: "info@acme.example",
    status: "catch_all",
    rawStatus: "accept_all",
    score: 60,
    reason: "accept_all",
    disposable: false,
    roleAccount: true,
    catchAll: true,
    freeProvider: false,
    mxFound: true,
    smtpCheck: true,
    provider: "Google Workspace",
    didYouMean: null,
    retryable: false,
  });
  assert.equal(mapEmailStatus("valid"), "valid");
  assert.equal(mapEmailStatus("invalid"), "invalid");
  assert.equal(mapEmailStatus("whatever"), "unknown");
});

test("searlo search/serp use /search/web; balance reads /credit/balance", async (t) => {
  const { calls } = mockFetch(t, (u) => {
    if (u.pathname.endsWith("/credit/balance")) return Response.json({ statusCode: 200, data: { balance: 2969, isLowBalance: false } });
    return Response.json({ organic: [{ position: 1, title: "T", link: "https://t.example", snippet: "s", domain: "t.example" }], totalResults: 99 });
  });
  const c = ctx();
  const s = await SEARLO.search!({ query: "q", numResults: 3, timeRange: "week" }, c);
  assert.deepEqual(s.items, [{ title: "T", url: "https://t.example", snippet: "s", published: undefined }]);
  assert.equal(calls[0].url.pathname, "/api/v1/search/web");
  assert.equal(calls[0].url.searchParams.get("limit"), "3");
  assert.equal(calls[0].url.searchParams.get("dateRestrict"), "w1");
  const r = await SEARLO.serp!({ query: "q", gl: "de", hl: "de", num: 10 }, c);
  assert.equal(r.organic[0].url, "https://t.example");
  assert.equal(calls[1].url.searchParams.get("gl"), "de");
  const bal = await SEARLO.checkKeyBalance!(c.keys[0], {});
  assert.equal(bal.remaining, 2969);
  assert.equal(bal.ok, true);
  assert.equal(SEARLO.supportsSearchTime!({ query: "q", startDate: "2026-01-01" }, {}), false);
});

test("searlo costs: gemini 4, chatgpt/copilot 8, email 5, maps 1; serper maps 3", () => {
  assert.equal(requestCost(SEARLO, "ai", { query: "q", platform: "gemini" }), 4);
  assert.equal(requestCost(SEARLO, "ai", { query: "q", platform: "chatgpt" }), 8);
  assert.equal(requestCost(SEARLO, "ai", { query: "q", platform: "copilot" }), 8);
  assert.equal(requestCost(SEARLO, "email", { email: "a@b.co" }), 5);
  assert.equal(requestCost(SEARLO, "maps", { query: "q" }), 1);
  assert.equal(requestCost(SERPER, "maps", { query: "q" }), 3);
});

test("serper maps: POST /maps with ll, normalizes ratingCount/type/phoneNumber/openingHours, honours num", async (t) => {
  const { calls } = mockFetch(t, () =>
    Response.json({
      ll: "@37.338,-121.886,13z",
      places: [
        { position: 1, title: "A", address: "addr", latitude: 1, longitude: 2, rating: 4.5, ratingCount: 10, type: "Cafe", phoneNumber: "123", openingHours: { Monday: "7-5" }, placeId: "P1", cid: "99" },
        { position: 2, title: "B" },
      ],
      credits: 3,
    }),
  );
  const r = await SERPER.maps!({ query: "coffee", ll: "@37.3382,-121.8863,13z", num: 1 }, ctx());
  assert.equal(calls[0].url.href, "https://google.serper.dev/maps");
  assert.deepEqual(JSON.parse(calls[0].init.body), { q: "coffee", ll: "@37.3382,-121.8863,13z", gl: "us", hl: "en" });
  assert.equal(r.places.length, 1);
  assert.equal(r.places[0].reviews, 10);
  assert.equal(r.places[0].category, "Cafe");
  assert.equal(r.places[0].phone, "123");
  assert.deepEqual(r.places[0].hours, { Monday: "7-5" });
  assert.equal(r.ll, "@37.338,-121.886,13z");
});

test("searlo ai: free-tier daily AI limit (429 'per day') cools the route until 00:00 UTC", async (t) => {
  mockFetch(t, () => new Response(JSON.stringify({ success: false, message: "Accounts that have not bought credits can make 20 AI answer requests per day (UTC)." }), { status: 429 }));
  const { KeyPoolExhaustedError } = await import("../src/engines/base.js");
  await assert.rejects(SEARLO.aiAnswer!({ query: "q", platform: "gemini" }, ctx()), (e: unknown) => {
    assert.ok(e instanceof KeyPoolExhaustedError);
    const d = new Date((e as InstanceType<typeof KeyPoolExhaustedError>).retryAt!);
    assert.equal(d.getUTCHours(), 0);
    assert.ok(d.getTime() > Date.now());
    return true;
  });
});
