# Provider access and quota accounting

> Verification notes inherited from upstream [search-rotation](https://github.com/robin-bially/search-rotation-mcp); client-name references describe the tests performed there.

Verified against provider documentation on 2026-09-05; You.com added and verified on 2026-11-06.

| Provider | Without an API key? | Default without credentials | Evidence / limitation |
| --- | --- | --- | --- |
| Exa | Yes, through its hosted MCP server | Enabled | [Official MCP guide](https://docs.exa.ai/reference/exa-mcp): free casual use; search and fetch. Direct REST API requires a key. No known account balance or fixed request allowance for anonymous access. |
| Firecrawl | Yes, search and scrape | Enabled | [Keyless rate limits](https://docs.firecrawl.dev/rate-limits#keyless-no-api-key) explicitly cover REST and hosted MCP. Shared IP/day request and credit limits; general API introduction still says authentication is required. |
| Jina Reader | Yes, page extraction | Enabled | [Reader documentation](https://jina.ai/reader/): anonymous rate limits; fetch only in this server. |
| DuckDuckGo HTML | Yes | Disabled (opt-in) | [Non-JavaScript search](https://duckduckgo.com/duckduckgo-help-pages/features/non-javascript): public HTML interface, not an officially supported search API. Can block automated traffic. |
| Tavily | Yes for search, using a keyless-access header | Enabled (search only) | [OpenCode 2 implementation](https://github.com/anomalyco/opencode/blob/b09a74591cbd4d2ea1488e56177898a13f21278d/packages/core/src/plugin/websearch/tavily.ts); independently verified without credentials. Standard quickstart only describes authenticated access. |
| Parallel | Yes for search via hosted MCP | Enabled (search only) | [OpenCode 2 implementation](https://github.com/anomalyco/opencode/blob/b09a74591cbd4d2ea1488e56177898a13f21278d/packages/core/src/plugin/websearch/parallel.ts); independently verified without credentials. Authenticated requests use the direct REST API. |
| You.com | Yes, search via its hosted MCP profile `?profile=free` | Enabled (search only) | [MCP server docs](https://you.com/docs/agents/mcp-server): no key, no account, 100 queries/day. The direct REST API requires an API key and is billed per request. |
| Google CSE | No; API key and search-engine ID required | Disabled | [API overview](https://developers.google.com/custom-search/v1/overview): existing customers only; scheduled discontinuation January 1, 2027. |

“Without a key” never means unlimited. Rate limits and balances may be shared with other users behind the same public IP.

The dashboard distinguishes:

- **Provider account balance:** fetched with a configured key where supported. Firecrawl's billing period is not assumed to be a calendar month. Cached snapshots may include estimated consumption since the last refresh.
- **Local successful calls:** this installation's successful search/fetch calls in the current UTC calendar month. Failed calls are counted separately. This is not the provider's total consumption; other clients, shared IP traffic and potentially billed failed requests are not observable.
- **Unknown allowance:** no progress percentage or invented cap. Exa's former approximation of 1,400 requests has been removed, including for authenticated access. Explicit configured limits are local budgets, not verified provider balances.

Existing engines that require credentials are disabled when their key is absent. Configured keys and explicit disabled settings are preserved.

## OpenCode 2 implementation check

The installed `opencode2 v0.0.0-beta-18684` binary contains the same keyless branches as the linked beta source. These are built-in web-search plugins, not an installation of search2api.

- Tavily: POST `https://api.tavily.com/search`, `X-Tavily-Access-Mode: keyless`, basic search, 3 chunks per source. OpenCode identifies itself through `X-Client-Name: opencode2`; our independent test used `search2api` instead, without Authorization or an API key, and returned HTTP 200 with 3 results.
- Parallel: MCP `https://search.parallel.ai/mcp`, tool `web_search`, arguments `objective` and `search_queries`. No Authorization header without configured credentials. Independent SDK test using client name search2api returned 10 results. Tool discovery also exposed `web_fetch`, which was not tested.
- You.com: MCP `https://api.you.com/mcp?profile=free`, tool `you-search` (plus unused `you-discover`), no Authorization header. Documentation publishes 100 searches/day. Independent requests returned web results with title, URL, snippet and page date, including a `freshness` date range. Only `results.web` and `results.news` become search items; the optional knowledge section is ignored.

This proves anonymous search access at verification time, not unlimited usage or support for every extraction endpoint. No account balance or cap is inferred. search2api now implements the anonymous search paths described here. Without credentials, these engines are omitted from fetch rotation and expose search only in the dashboard. With credentials, the engines that support it use their direct APIs.

## Result count

In **Engines → Rotation settings**, choose **Custom count** (1–20) or **Provider default**. Existing and fresh configurations retain 8 until changed. An explicit `numResults` tool argument overrides this setting. Provider default omits the count from upstream requests; result counts may differ after rotation or failover. DuckDuckGo returns all results parsed from its HTML page; Parallel's hosted MCP returns its own result set (explicit counts are applied locally). You.com applies an explicit count per section, so search2api trims the merged, de-duplicated web+news list to the requested number. Google CSE still caps explicit requests at 10.

Firecrawl documents a default of 10 results, so our cost estimate for an omitted count is 2 credits, not an assumed dashboard count. Explicit counts above 10 are estimated at 4 credits. Source: https://docs.firecrawl.dev/api-reference/endpoint/search . Anonymous provider balances remain unknown; local successful-call counters do not measure their true credit consumption.

## Maps, AI answers and email verification (added 2026-12-17)

These three routes have their own engine order, per-engine toggle and timeout (`mapsOrder` / `aiOrder` / `emailOrder`, `mapsTimeoutSec` 30 s, `aiTimeoutSec` 120 s, `emailTimeoutSec` 60 s). Unlike search/fetch/serp, a failure on one of them only cools that route on that engine (for AI: that platform), so a ChatGPT capacity error never pauses the same engine's maps or email route.

| Provider | Route | Endpoint | Credits | Notes |
| --- | --- | --- | --- | --- |
| Searlo | Maps | `GET https://api.searlo.tech/api/v1/search/maps?q=&ll=@lat,lng,zoomz&gl=&hl=&limit=&page=` (header `x-api-key`) | 1 | Without `ll` it searches the `gl` country (US-wide `@39.5,-98.35,5z` by default) and ignores a `location` param, so search2api appends a free-text `location` to the query (`dentist in Austin, TX`). |
| Serper | Maps | `POST https://google.serper.dev/maps {q, ll, gl, hl, page}` (header `X-API-KEY`) | 3 | Verified 2026-12-17: response reports `credits: 3`, ~20 places per page. |
| Searlo | AI answers | `GET /search/ai/{chatgpt|copilot|gemini}?q=&gl=&hl=` | ChatGPT 8 · Copilot 8 · Gemini 4 | Live answers, typically 15-60 s. `perplexity`, `aimode` and `grok` answer 403 `FEATURE_NOT_AVAILABLE` and are not offered. Accounts that never bought credits get 20 AI answers per UTC day; that 429 cools the platform until 00:00 UTC. `429 AT_CAPACITY` / `503` cool only that platform and do not rotate keys. |
| Searlo | Email | `POST /email-verifier/verify {email}` | 5 (unknown/error free) | `accept_all` is reported as `catch_all` (raw value in `rawStatus`). `429 VERIFIER_BUSY` (Retry-After ~30 s) cools the route, not the key. |
| Searlo | Search / SERP | `GET /search/web?q=&limit=&page=&gl=&hl=&dateRestrict=` | 1 per page | Off by default in routing; supports `timeRange` via `dateRestrict` (d1/w1/m1/y1). |
| Searlo | Balance | `GET /credit/balance` → `data.balance` | free | Shown in the key pool and refreshed with the other free balance endpoints. |

Source: https://searlo.tech/docs/full.md (fetched 2026-12-17).

## Browse: Steel cloud browser (added 2026-12-18)

The `browse` route has its own order (`browseOrder`), per-engine toggle (`browseEnabled`) and timeout (`browseTimeoutSec`, default 90 s). Like maps / ai / email, a failure only cools `steel:browse`. Base URL `https://api.steel.dev`, auth header `steel-api-key` (`Authorization: Bearer` also works but adds an `X-Steel-Warning`). OpenAPI: https://api.steel.dev/sdk-openapi.json.

| Endpoint | search2api use | Body | Response | Billing |
| --- | --- | --- | --- | --- |
| `POST /v1/scrape` | `format` markdown / html / cleaned_html / readability / links | `url`, `format[]` (`html` default, `readability`, `cleaned_html`, `markdown`), `screenshot`, `pdf`, `delay` (ms), `useProxy`, `region`, `projectId` (org keys only) | `content{…}`, `metadata{statusCode, title, description, language, urlSource, canonical, og*, jsonLd, timestamp…}`, `links[{url,text}]`, `screenshot{url}`, `pdf{url}` | $5 per 1,000 calls **plus** the browser time of its short session (≤ 45 s) |
| `POST /v1/screenshot` | `format=screenshot` | `url`, `fullPage`, `delay`, `useProxy`, `region` | `{url}` hosted PNG on images.steel.dev | browser time only |
| `POST /v1/pdf` | `format=pdf` | `url`, `delay`, `useProxy`, `region` | `{url}` hosted PDF | browser time only |
| `POST /v1/sessions` + CDP + `POST /v1/sessions/{id}/release` | `proxyUrl` (own proxy) | `proxyUrl` (http/https/socks5), `timeout` ms, `blockAds`, `optimizeBandwidth{blockImages, blockMedia, blockUrlPatterns}`, `region` | `id`, `websocketUrl` (wss://connect.steel.dev, carries its own token) | browser time billed per second until release; `GET /v1/sessions/{id}/cost` gives the exact USD cost |
| `GET /v1/sessions?limit=1` | key check in the dashboard | – | session list | free |

Steel returns hosted file URLs for screenshots and PDFs, so search2api returns URLs, never base64. Only the session mode (own `proxyUrl`) has no hosted URL; it returns a PNG as `screenshotBase64` when the caller sets `base64: true`, and a warning otherwise.

**Plans and limits** (https://steel.dev/docs/platform/pricing, /limits, /reference/errors, read 2026-12-18; plus the user's own field notes of the same day):

- Launch (free): one-time $30 credits, valid 90 days, no card. Browser hours $0.10 (billed per second, rounded up per session), proxy bandwidth $10/GB, CAPTCHA $3 per 1,000, `/scrape` $5 per 1,000 calls. Scale: $250/month with $100 credits, $0.08/h.
- Launch allows 10 concurrent sessions and sessions up to 15 minutes; a quick action also holds a session. In the user's test only 9 of 10 parallel sessions started, so search2api caps itself at **8 in flight per key** (engine extra `maxConcurrent`); extra calls queue.
- `/scrape`, `/screenshot` and `/pdf` each allow 20 requests per minute per client IP (`x-ratelimit-limit/remaining/reset` headers).
- Steel proxies (`useProxy`), CAPTCHA solving (`solveCaptcha`) and the Stealth browser need a verified account (one-time $10 paid deposit). Without it Steel answers **403 `deposit_required`** (`stealth_browser_locked` for Stealth). search2api never sends `useProxy` or `solveCaptcha` unless the caller asks, and maps these codes, `invalid_request` and other 400/422 errors to a request error: not retried on another key, no key or route cooldown, REST code `INVALID_INPUT` with Steel's code in `steelCode`. Your own `proxyUrl` is free on every plan.
- Errors carry `code`, `message`, `retryable`, `retryAfterSeconds`. Mapping: 401 `invalid_api_key` / 402 `insufficient_funds` / 402 `budget_exceeded` / 403 `account_suspended` → rotate to the next key, key cooled 30 min; 429 `rate_limited` → key cooled for `retryAfterSeconds`; 429 `concurrency_limit_reached` (no retry hint) → 15 s; 5xx (`503` no capacity, `502` file store, `504` browser not ready) → engine failure, route cooled after repeated failures like other engines.
- No balance or usage API exists (the Wallet page on app.steel.dev is the only place), so the dashboard balance shows n/a after a free key check. Quick actions do not appear in `GET /v1/sessions` and report no cost, so `estimatedCostUsd` is a local estimate at Launch rates; session mode reports Steel's exact `costUsd`.
- Sessions: search2api always releases a session in `finally` (an unreleased session keeps billing and holds a concurrency slot until its timeout), unroutes with `page.unrouteAll({behavior:'ignoreErrors'})` before closing to avoid `TargetClosedError`, and blocks images / fonts / media (session `optimizeBandwidth` plus a Playwright route) unless a screenshot is wanted. Playwright is `playwright-core` (no bundled browser) connecting with `chromium.connectOverCDP(session.websocketUrl)`.

**Real calls from the Hark sandbox on 2026-12-18** (5 quick-action calls, no `useProxy`):

| Call | Result | Latency | Notes |
| --- | --- | --- | --- |
| `/v1/scrape` example.com, markdown | 200, 957 chars, title "Example Domain", 1 link | 1.6 s | no cost headers; est. ≈ $0.00505 |
| `/v1/scrape` g2.com/products/searlo/reviews, markdown + screenshot | 200 (`metadata.statusCode` 200) but the body is the DataDome captcha iframe, 0 links | 1.8 s | flagged `blocked: "DataDome captcha"`; screenshot URL returned |
| `/v1/screenshot` example.com | 200, hosted PNG (123 KB) | 0.75 s | browser time only (≈ $0.00003) |
| `/v1/scrape` with `region: "us-west"` | 400 `Invalid region: us-west. Valid regions are us-east.` | 0.3 s | at that moment only us-east had capacity |
| `/v1/scrape` example.com, readability + html + cleaned_html | 200 | 4.2 s | `content.readability` came back as a **string spread into a char-indexed object** (`{"0":"<","1":"b",…}`); search2api joins it back and strips tags |

Fixtures (with screenshot URLs and DataDome tokens redacted) are in `test/fixtures/steel/`.

### AI answers: ChatGPT through Steel (added 2026-12-18)

Steel serves the AI route's `chatgpt` platform, after Searlo in the default `aiOrder` (`["searlo","steel"]`, both enabled). When Searlo's local 20-a-day quota is used up, its `QuotaExhaustedError` falls through to Steel without cooling anything. Copilot and Gemini stay Searlo-only.

How it answers (the user's proven recipe, implemented in `src/engines/steel-chatgpt.ts`):

1. `POST /v1/sessions` with no proxy (`proxyUrl`, `useProxy`, `solveCaptcha` never sent; a key's browser proxy is ignored here), `blockAds`, `optimizeBandwidth{blockImages, blockMedia}`, `timeout` 180 s so a stuck session bills at most 3 minutes.
2. `chromium.connectOverCDP(session.websocketUrl)` with playwright-core; a page route aborts images, fonts, media and the Google sign-in script (`accounts.google.com/gsi`).
3. Open https://chatgpt.com/ logged out, wait for `#prompt-textarea, [contenteditable="true"], textarea`, wait 0.8 s (typing earlier loses characters), click, `keyboard.insertText(prompt)` in one go, press Enter.
4. If after 3 s there is still no answer and the page still says "Where should we begin?", send once more (retype only when the box is empty).
5. Poll every second: the last `[data-assistant-markdown-root]` (logged-out pages have no `data-message-author-role`, and the copy-button test id is unreliable). Done when its text is over 200 characters and unchanged for 3 polls in a row; overall cap 120 s. Still growing at the cap → returned with `complete:false, truncated:true`; no text at all → error.
6. Extract text, markdown-ish text, headings and links inside the answer (hrefs kept as-is, `utm_source=chatgpt.com` included; chatgpt.com / openai.com links dropped).
7. `finally`: `page.unrouteAll({behavior:'ignoreErrors'})` (avoids TargetClosedError), close the CDP connection, `POST /v1/sessions/{id}/release`; then `GET /v1/sessions/{id}/cost` (retried once after 1.5 s) for `costUsd`.

The user measured a median of ~26 s and ~¥0.006 per answer. Two real runs from the Hark sandbox on 2026-12-18 (no proxy, us-east):

| Prompt | Time | Session cost | Result |
| --- | --- | --- | --- |
| "What are the best CRM tools for startups in 2026? Cite sources." | 29 s browser time | $0.000806 | complete; 10+ headings; 10 cited domains (hubspot, attio, pipedrive, close, zoho, salesforce, slack, techradar, zapier, nerdyjoe), `utm_source=chatgpt.com` kept |
| "What is search2api and is Searlo a good SERP API? Answer briefly." | 13.7 s end to end (13 s browser) | $0.000361 | complete, 1,302 chars, 3 headings; **0 citations**: the answer showed a source pill ("Glama+1") that is not an `<a href>` in the logged-out DOM, so its text stays in the answer and no URL is extracted |

Both sessions were released (`releaseReason: user_requested`).
