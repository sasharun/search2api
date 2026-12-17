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
