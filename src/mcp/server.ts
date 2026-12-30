import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { RouterError, type SearchRouter } from "../router.js";
import type { StatusRow } from "../status.js";
import type { PolyConfig } from "../config.js";
import { engineStatus } from "./engine-status.js";
import { applyEngineConfigPatch, engineRotationSummary } from "./engine-config.js";
import { dateSchema, timeRangeSchema, describeSearchTime } from "../search-time.js";
import { VERSION } from "../version.js";
import { readFileSync } from "node:fs";
import { ProxyError, type ProxyService } from "../proxy/service.js";

// Inline packaged icons: clients need no dashboard connection or external image host.
const icons = (["light", "dark"] as const).map(theme => ({
  src: `data:image/png;base64,${readFileSync(new URL(`../../docs/assets/brand/icon-${theme}-128.png`, import.meta.url)).toString("base64")}`,
  mimeType: "image/png",
  sizes: ["128x128"],
  theme,
}));

export interface McpDeps {
  router: SearchRouter;
  /** Bound only to this HTTP request; stdio uses the MCP cancellation signal. */
  requestSignal?: AbortSignal;
  status(): Promise<StatusRow[]>;
  month(): string;
  /** null = Dashboard deaktiviert (--no-dashboard) */
  dashboardUrl(): string | null;
  openDashboard(): void;
  /** Vollständige lokale Konfiguration inklusive Keys; nur für die Engine-Konfiguration. */
  getConfig(): PolyConfig;
  saveConfig(config: PolyConfig): void;
  /** Residential proxy leases (get_proxy / report_proxy); tools are registered only when present. */
  proxy?: ProxyService;
  /** Names of the tools to offer; all of them when empty. */
  tools?: string[];
  /** The caller may only search: no tool that changes settings, opens the dashboard or leases proxies. */
  clientOnly?: boolean;
}

async function withRouterDiagnostics<T>(operation: Promise<T>): Promise<T> {
  try { return await operation; }
  catch (error) {
    if (error instanceof RouterError && error.attempts.length) {
      const flags = error.details?.maybeCharged ? "\nmaybeCharged: the provider may still finish and bill this request; it was not retried." : "";
      const reset = typeof error.details?.resetAt === "string" ? `\nquota resets at ${error.details.resetAt}` : "";
      throw new Error(`${error.message}\n${error.attempts.map(a => `${a.engine}: ${a.error ?? (a.ok ? "ok" : "fehlgeschlagen")}`).join("\n")}${flags}${reset}`);
    }
    throw error;
  }
}

const ADMIN_TOOLS = ["open_dashboard", "update_engine_config", "get_proxy", "report_proxy"];

export function buildMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer({ name: "search2api", version: VERSION, icons });
  if (deps.tools?.length || deps.clientOnly) {
    const offered = (name: string) => (!deps.tools?.length || deps.tools.includes(name)) && !(deps.clientOnly && ADMIN_TOOLS.includes(name));
    const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
    server.registerTool = ((name: string, ...rest: unknown[]) =>
      offered(name) ? register(name, ...rest) : undefined) as typeof server.registerTool;
  }

  server.registerTool(
    "search_web",
    {
      title: "Web Search",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Search the web through a rotating pool of search providers (Tavily, Firecrawl, Parallel, Exa, You.com, Google PSE, DuckDuckGo) with automatic failover when one errors, is rate-limited or has no local quota left. Use it when the answer depends on current web pages and no URL is known yet; use fetch_url to read a page whose URL is already known. Returns numbered results (title, URL, snippet, publication date when the provider supplies one) and names the provider that answered plus every failed attempt, so failover stays visible. Time filters keep rotation inside the providers that implement them and fail explicitly instead of searching without the filter; if every eligible provider fails, the tool returns an error listing each provider's reason. The engine parameter only prefers a provider and leaves failover active.",
      inputSchema: {
        query: z.string().describe("Search query"),
        numResults: z.number().int().min(1).max(20).optional().describe("Optional result count (1–20). Omit to use the dashboard setting: a custom count or the provider default."),
        timeRange: timeRangeSchema.optional().describe("Relative UTC date window: day=1, week=7, month=30, year=365 days through today. Cannot combine with startDate/endDate; day precision, not rolling hours."),
        startDate: dateSchema.optional().describe("Start date YYYY-MM-DD. May be used alone or with endDate; cannot combine with timeRange."),
        endDate: dateSchema.optional().describe("End date YYYY-MM-DD (through this date, subject to provider boundary semantics). Cannot combine with timeRange."),
        engine: z.string().optional().describe("Preferred engine id from get_engine_status; only moves that engine to the front, failover to the others stays active. Engines without implemented support for the time filter are skipped even when preferred."),
      },
    },
    async ({ query, numResults, engine, timeRange, startDate, endDate }, extra) => {
      const r = await withRouterDiagnostics(deps.router.search({ query, numResults, timeRange, startDate, endDate }, { preferEngine: engine, signal: deps.requestSignal ? AbortSignal.any([extra.signal, deps.requestSignal]) : extra.signal }));
      const lines = r.items.map((it, i) => {
        const snip = it.snippet ? `\n   ${it.snippet.replace(/\s+/g, " ").slice(0, 400)}` : "";
        return `${i + 1}. ${it.title}\n   ${it.url}${it.published ? `\n   Published: ${it.published}` : ""}${snip}`;
      });
      const failover = r.attempts.filter((a) => !a.ok).map((a) => `${a.engine}: ${a.error}`);
      const head = [`Search "${query}" via ${r.engine} (${r.items.length} results)`];
      const period = describeSearchTime({ query, timeRange, startDate, endDate });
      if (period) head.push(`Time filter: ${period} (provider date semantics apply)`);
      if (r.answer) head.push(`Answer: ${r.answer}`);
      if (failover.length) head.push(`Failover after: ${failover.join("; ")}`);
      return { content: [{ type: "text", text: [...head, lines.join("\n")].join("\n\n") }] };
    },
  );

  server.registerTool(
    "fetch_url",
    {
      title: "Fetch URL",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Fetch one web page and return its main content as Markdown, rotating across extraction providers (Jina Reader, Firecrawl, Parallel, Tavily, Exa) with failover. Use it to read a URL the user or a previous search_web result already names; it does not discover links or crawl a site. Only http and https URLs are accepted. The result names the provider that succeeded, lists failed attempts and truncates content beyond 50,000 characters with a marker; if every provider fails, the tool returns an error listing each provider's reason.",
      inputSchema: {
        url: z.string().url().describe("Absolute http(s) URL of the page to fetch, including scheme and host"),
      },
    },
    async ({ url }, extra) => {
      const r = await withRouterDiagnostics(deps.router.fetchUrl({ url }, { signal: deps.requestSignal ? AbortSignal.any([extra.signal, deps.requestSignal]) : extra.signal }));
      const MAX = 50_000;
      const text =
        r.markdown.length > MAX
          ? `${r.markdown.slice(0, MAX)}\n\n[… truncated, ${r.markdown.length} chars total]`
          : r.markdown;
      const failover = r.attempts.filter((a) => !a.ok).map((a) => `${a.engine}: ${a.error}`);
      const head =
        `Fetched ${url} via ${r.engine}` + (failover.length ? ` (failover after: ${failover.join("; ")})` : "");
      return { content: [{ type: "text", text: `${head}\n\n${text}` }] };
    },
  );

  server.registerTool(
    "google_serp",
    {
      title: "Google SERP",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Get raw Google organic search rankings (position, title, URL, snippet) for one keyword in a chosen country and language, rotating across SERP providers (Serper, SerpApi, Apify, Jina) with failover. Use it for SEO rank checks and competitor research, where the exact Google order matters; use search_web for general research, because it is faster and returns better content snippets. SERP providers can take 10 to 90 seconds. The result names the provider that answered and every failed attempt; if every provider fails, the tool returns an error listing each provider's reason.",
      inputSchema: {
        query: z.string().min(1).describe("Keyword exactly as a user would type it into Google"),
        gl: z.string().min(2).max(5).optional().describe("Google country code, e.g. us, gb, de, cn. Default us."),
        hl: z.string().min(2).max(8).optional().describe("Google interface language, e.g. en, de, zh-cn. Default en."),
        num: z.number().int().min(1).max(100).optional().describe("Number of organic results wanted (1-100). Default 10."),
        page: z.number().int().min(1).max(10).optional().describe("Result page, starting at 1. Default 1."),
        tbs: z.string().max(80).optional().describe("Serper-style time filter: qdr:h, qdr:d, qdr:w, qdr:m, qdr:y, optionally with a number (qdr:d3). Unsupported parts are dropped with a warning."),
        location: z.string().max(120).optional().describe("Country ('Germany') or city/state ('Austin, Texas, United States'). Country-only providers (Searlo) are skipped for city/state locations."),
        rich: z.boolean().optional().describe("Full results page: local pack, People Also Ask, knowledge graph, related searches, AI Overview. Costs more (Searlo 3 credits/page)."),
        engine: z.string().optional().describe("Preferred SERP engine id from get_engine_status; only moves it to the front, failover stays active."),
      },
    },
    async ({ query, gl, hl, num, page, tbs, location, rich, engine }, extra) => {
      const country = (gl ?? "us").toLowerCase();
      const lang = (hl ?? "en").toLowerCase();
      const r = await withRouterDiagnostics(deps.router.serp({ query, gl: country, hl: lang, num: num ?? 10, page: page ?? 1, ...(tbs ? { tbs } : {}), ...(location ? { location } : {}), ...(rich ? { rich } : {}) }, { preferEngine: engine, signal: deps.requestSignal ? AbortSignal.any([extra.signal, deps.requestSignal]) : extra.signal }));
      const lines = r.organic.map((it) => {
        const snip = it.snippet ? `\n   ${it.snippet.replace(/\s+/g, " ").slice(0, 300)}` : "";
        return `${it.position}. ${it.title}\n   ${it.url}${it.date ? `\n   Date: ${it.date}` : ""}${snip}`;
      });
      const failover = r.attempts.filter((a) => !a.ok).map((a) => `${a.engine}: ${a.error}`);
      const head = [`Google SERP "${query}" [${country}/${lang}] via ${r.engine} (${r.organic.length} organic results${r.totalResults ? `, about ${r.totalResults} total` : ""})`];
      if (failover.length) head.push(`Failover after: ${failover.join("; ")}`);
      if (r.warnings?.length) head.push(`Warnings: ${r.warnings.join("; ")}`);
      const richParts: string[] = [];
      if (r.aiOverview?.text) richParts.push(`AI Overview: ${r.aiOverview.text.slice(0, 1200)}${r.aiOverview.references.length ? `\n${r.aiOverview.references.slice(0, 10).map((x, i) => `  [${i + 1}] ${x.title ? `${x.title} — ` : ""}${x.url}`).join("\n")}` : ""}`);
      if (r.places?.length) richParts.push(`Local pack:\n${r.places.map((p) => `  ${p.position}. ${p.title}${p.rating ? ` ★${p.rating}` : ""}${p.address ? ` — ${p.address}` : ""}`).join("\n")}`);
      if (r.peopleAlsoAsk?.length) richParts.push(`People also ask:\n${r.peopleAlsoAsk.map((q) => `  - ${q.question}`).join("\n")}`);
      if (r.relatedSearches?.length) richParts.push(`Related searches: ${r.relatedSearches.map((q) => q.query).join(" | ")}`);
      return {
        structuredContent: {
          engine: r.engine, query, gl: country, hl: lang, organic: r.organic,
          ...(r.warnings?.length ? { warnings: r.warnings } : {}),
          ...(rich ? { places: r.places ?? [], peopleAlsoAsk: r.peopleAlsoAsk ?? [], knowledgeGraph: r.knowledgeGraph ?? null, relatedSearches: r.relatedSearches ?? [], aiOverview: r.aiOverview ?? null, answerBox: r.answerBox ?? null } : {}),
        },
        content: [{ type: "text", text: [...head, lines.join("\n") || "No organic results.", ...richParts].join("\n\n") }],
      };
    },
  );

  const signalOf = (extra: { signal: AbortSignal }) => (deps.requestSignal ? AbortSignal.any([extra.signal, deps.requestSignal]) : extra.signal);
  const failoverLine = (attempts: { engine: string; ok: boolean; error?: string }[]) => {
    const failed = attempts.filter((a) => !a.ok).map((a) => `${a.engine}: ${a.error}`);
    return failed.length ? `Failover after: ${failed.join("; ")}` : "";
  };

  server.registerTool(
    "search_maps",
    {
      title: "Google Maps / Local Search",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Find local businesses and places on Google Maps (name, address, coordinates, rating, review count, category, phone, website, Google place id, opening state) through the maps provider rotation (Searlo, Serper) with failover. Use it for 'coffee shops near X', lead lists or checking a business listing; use search_web for general web pages. Pin the area with ll (\"@lat,lng,zoomz\") or give a free-text location, which is appended to the query (\"dentist in Austin, TX\"); without either the search covers the gl country (US-wide by default). Each call costs provider credits (Searlo 1, Serper 3). The result names the provider and every failed attempt.",
      inputSchema: {
        query: z.string().min(1).describe("What to look for, e.g. 'coffee shops' or 'Blue Bottle Coffee'"),
        ll: z.string().optional().describe("Map viewport as '@lat,lng,zoomz', e.g. '@37.3382,-121.8863,13z'. Takes precedence over location."),
        location: z.string().optional().describe("Free-text area such as 'San Jose, CA'; appended to the query when ll is not given."),
        gl: z.string().min(2).max(5).optional().describe("Country code, default us"),
        hl: z.string().min(2).max(8).optional().describe("Language code, default en"),
        num: z.number().int().min(1).max(20).optional().describe("Max places to return (1-20, default provider page size 20)"),
        page: z.number().int().min(1).max(100).optional().describe("Result page, starting at 1"),
        engine: z.string().optional().describe("Preferred maps engine id; failover stays active."),
      },
    },
    async ({ query, ll, location, gl, hl, num, page, engine }, extra) => {
      const r = await withRouterDiagnostics(deps.router.maps({ query, ll, location, gl, hl, num, page }, { preferEngine: engine, signal: signalOf(extra) }));
      const lines = r.places.map((p) => {
        const bits = [`${p.position}. ${p.title}${p.category ? ` (${p.category})` : ""}`];
        if (p.address) bits.push(`   ${p.address}`);
        const meta = [p.rating !== undefined ? `★${p.rating}${p.reviews !== undefined ? ` (${p.reviews})` : ""}` : "", p.phone ?? "", p.website ?? "", p.openState ?? ""].filter(Boolean);
        if (meta.length) bits.push(`   ${meta.join(" · ")}`);
        if (p.lat !== undefined && p.lng !== undefined) bits.push(`   ${p.lat},${p.lng}${p.placeId ? ` · placeId ${p.placeId}` : ""}`);
        return bits.join("\n");
      });
      const head = [`Maps "${query}"${ll ? ` ${ll}` : location ? ` in ${location}` : ""} via ${r.engine} (${r.places.length} places)`];
      const fo = failoverLine(r.attempts);
      if (fo) head.push(fo);
      return {
        structuredContent: { engine: r.engine, query, places: r.places },
        content: [{ type: "text", text: [...head, lines.join("\n") || "No places found."].join("\n\n") }],
      };
    },
  );

  server.registerTool(
    "ai_answer",
    {
      title: "AI Assistant Answer",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Ask a public AI assistant (ChatGPT, Microsoft Copilot or Google Gemini) a prompt and get the answer it shows its own users, with the sources it cited. Use it for AI-visibility / brand-mention tracking or to compare what each assistant says; it is not a general LLM call. Answers are generated live, take 15-60 seconds (Gemini sometimes ~120 s), vary between runs and cost provider credits (Searlo: Gemini 4, ChatGPT/Copilot 8; accounts that never bought credits get 20 Searlo AI answers per UTC day). ChatGPT falls back to Steel, which drives logged-out chatgpt.com in a cloud browser (~26 s, about $0.001 of browser time, no daily cap). A timed-out answer may still be billed and is never retried automatically. Platforms can be switched off in the dashboard; a disabled or unknown platform returns an error listing the valid ones.",
      inputSchema: {
        query: z.string().min(1).max(500).describe("The prompt, as a user would type it"),
        platform: z.string().optional().describe("chatgpt (default), copilot or gemini"),
        gl: z.string().min(2).max(5).optional().describe("Country code (best effort)"),
        hl: z.string().min(2).max(8).optional().describe("Language to ask in"),
        fresh: z.boolean().optional().describe("Skip the provider's ~1 h answer cache and force a new run (billed as usual)."),
        retryIncomplete: z.boolean().optional().describe("If the answer looks cut short, retry once with a fresh run (billed again). Default false."),
        engine: z.string().optional().describe("Preferred provider id; failover stays active."),
      },
    },
    async ({ query, platform, gl, hl, fresh, retryIncomplete, engine }, extra) => {
      const r = await withRouterDiagnostics(deps.router.aiAnswer({ query, platform: platform ?? "chatgpt", gl, hl, ...(fresh ? { fresh } : {}), ...(retryIncomplete ? { retryIncomplete } : {}) }, { preferEngine: engine, signal: signalOf(extra) }));
      const head = [`${r.platform} answer via ${r.engine}${r.model ? ` (model ${r.model})` : ""}${r.complete === false ? ` [may be cut short${r.truncatedReason ? `: ${r.truncatedReason}` : ""}]` : ""}${r.cached ? " [cached]" : ""}`];
      if (r.quota) head.push(`AI quota (${r.quota.engine}): ${r.quota.usedToday}/${r.quota.dailyLimit ?? "unlimited"} today, resets ${r.quota.resetAt}`);
      const fo = failoverLine(r.attempts);
      if (fo) head.push(fo);
      const cites = r.citations.map((c, i) => `[${i + 1}] ${c.title ? `${c.title} — ` : ""}${c.url}`).join("\n");
      return {
        structuredContent: {
          engine: r.engine, platform: r.platform, model: r.model ?? "", answer: r.answer, answerMarkdown: r.answerMarkdown, citations: r.citations,
          ...(r.sources ? { sources: r.sources } : {}),
          ...(r.related ? { related: r.related } : {}),
          ...(r.complete !== undefined ? { complete: r.complete } : {}),
          ...(r.truncated ? { truncated: true, truncatedReason: r.truncatedReason } : {}),
          ...(r.cached !== undefined ? { cached: r.cached } : {}),
          ...(r.creditsDeducted !== undefined ? { creditsDeducted: r.creditsDeducted } : {}),
          ...(r.quota ? { quota: r.quota } : {}),
          ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}),
        },
        content: [{ type: "text", text: [...head, r.answerMarkdown, cites ? `Sources:\n${cites}` : "No sources cited."].join("\n\n") }],
      };
    },
  );

  server.registerTool(
    "verify_email",
    {
      title: "Verify Email",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Check whether an email address can receive mail: status valid / invalid / catch_all / unknown / error plus score, reason, disposable, role account, catch-all, MX found and mail provider. Use it before outreach or to clean a list; pass emails for a batch (max 25). Each definite verdict costs provider credits (Searlo 5; unknown is free). It never sends an email.",
      inputSchema: {
        email: z.string().optional().describe("One address to verify"),
        emails: z.array(z.string()).max(25).optional().describe("Up to 25 addresses (use instead of email)"),
        engine: z.string().optional().describe("Preferred provider id; failover stays active."),
      },
    },
    async ({ email, emails, engine }, extra) => {
      const list = emails?.length ? emails : email ? [email] : [];
      if (!list.length) return { isError: true, content: [{ type: "text", text: "Provide email or emails." }] };
      const results = await withRouterDiagnostics(deps.router.verifyEmails(list, { preferEngine: engine, signal: signalOf(extra) }));
      const lines = results.map((r) =>
        r.ok
          ? `${r.email}: ${r.status}${r.score != null ? ` (score ${r.score})` : ""}${r.reason ? ` — ${r.reason}` : ""}${r.disposable ? " [disposable]" : ""}${r.roleAccount ? " [role]" : ""}${r.provider ? ` · ${r.provider}` : ""} via ${r.engine}`
          : `${r.email}: error — ${r.error}`,
      );
      return {
        structuredContent: { results },
        content: [{ type: "text", text: lines.join("\n") }],
      };
    },
  );

  server.registerTool(
    "browse_page",
    {
      title: "Browse Page (cloud browser)",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      description:
        "Open a URL in a real cloud browser (Steel) and return the rendered page: markdown (default), html, cleaned_html, readability text or the link list, plus title, HTTP status and final URL; or capture it as a hosted screenshot / PDF URL. Use it for JavaScript-heavy pages that fetch_url returns empty or broken; fetch_url is cheaper for static pages. Each call is billed by the provider (Steel /scrape about $0.005 plus a few seconds of browser time; screenshot / pdf only browser time). Bot walls (e.g. DataDome on G2) can still answer with a captcha page; the result then says blocked=true. useProxy needs a verified Steel account (else deposit_required, never retried); proxyUrl runs the page through your own proxy in a full session. This is a one-shot page read, not an interactive agent.",
      inputSchema: {
        url: z.string().min(1).describe("Page URL (https:// is assumed when the scheme is missing)"),
        format: z.enum(["markdown", "html", "cleaned_html", "readability", "links", "screenshot", "pdf"]).optional().describe("What to return; default markdown. screenshot / pdf return a hosted file URL."),
        screenshot: z.boolean().optional().describe("Also return a hosted screenshot URL with the content"),
        pdf: z.boolean().optional().describe("Also return a hosted PDF URL with the content"),
        fullPage: z.boolean().optional().describe("format=screenshot: capture the whole page"),
        delay: z.number().int().min(0).max(30000).optional().describe("Milliseconds to wait after load before reading (for late-rendering pages)"),
        maxChars: z.number().int().min(0).optional().describe("Cut content to this many characters (default 100000; 0 = no cut)"),
        includeLinks: z.boolean().optional().describe("Also return the page's links"),
        useProxy: z.boolean().optional().describe("Provider residential proxy (Steel: needs a $10 verified account). Default off."),
        proxyUrl: z.string().optional().describe("Your own proxy for the browser (http(s)://user:pass@host:port or socks5://); runs a full session"),
        region: z.string().optional().describe("Provider region, e.g. us-east"),
        engine: z.string().optional().describe("Preferred browse engine id; failover stays active."),
      },
    },
    async ({ url, format, screenshot, pdf, fullPage, delay, maxChars, includeLinks, useProxy, proxyUrl, region, engine }, extra) => {
      const r = await withRouterDiagnostics(
        deps.router.browse({ url, format, screenshot, pdf, fullPage, delay, maxChars, includeLinks, useProxy, proxyUrl, region }, { preferEngine: engine, signal: signalOf(extra) }),
      );
      const head = [`${r.title ? `${r.title} — ` : ""}${r.finalUrl ?? r.url} [HTTP ${r.statusCode ?? "?"}] via ${r.engine} (${r.format}${r.mode === "session" ? ", session" : ""})`];
      if (r.truncated) head.push(`Truncated to ${r.contentChars} of ${r.totalChars} chars (maxChars).`);
      if (r.blocked) head.push(`Blocked: ${r.blockedReason}`);
      for (const w of r.warnings ?? []) if (!r.blocked || !w.includes(r.blockedReason ?? "\u0000")) head.push(`Note: ${w}`);
      if (r.screenshotUrl) head.push(`Screenshot: ${r.screenshotUrl}`);
      if (r.pdfUrl) head.push(`PDF: ${r.pdfUrl}`);
      const fo = failoverLine(r.attempts);
      if (fo) head.push(fo);
      const { attempts, screenshotBase64, ...rest } = r;
      return {
        structuredContent: { ...rest },
        content: [{ type: "text", text: [...head, r.content].filter(Boolean).join("\n\n") }],
      };
    },
  );

  server.registerTool(
    "get_engine_status",
    {
      title: "Engine Status",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "Read this server's local engine configuration: enabled state, configured rotation order, per-capability access (keyless, configured key, or key/extra credentials still required), local usage counters and the quota source per engine. Use it before update_engine_config for valid engine ids, and as the machine-readable answer when you need to know which providers are active, how much quota is left or why a provider is skipped — the dashboard is the human-facing view of the same installation. The tool performs no search and no fetch: it is not a live health check, stored errors are historical observations, and a disabled engine is a configuration state, not proof that a key is missing. Provider balances can come from a cached lookup that the dashboard refreshes; unknown provider limits are reported as null rather than zero or unlimited.",
      inputSchema: {},
    },
    async () => {
      const status = engineStatus(await deps.status(), deps.month(), VERSION);
      return {
        structuredContent: status,
        content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
      };
    },
  );

  server.registerTool(
    "open_dashboard",
    {
      title: "Open Dashboard",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Open the local dashboard of this server in a browser on the machine running the server, for a human: it is the only place to enter API keys and provider credentials, strict-free mode, port and access token, and it shows the interactive usage, quota and request-history views. Use it for those credential and network settings and when a person should look at the data; read configuration with get_engine_status and change engines with update_engine_config instead, because their results are machine-readable and this call only launches a browser. The browser opens on the server host, not on the client's machine, and a server started with --no-dashboard returns an error.",
      inputSchema: {},
    },
    async () => {
      const url = deps.dashboardUrl();
      if (!url) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Dashboard ist deaktiviert (gestartet mit --no-dashboard). Ohne Dashboard-Flag neu starten, um Keys/Reihenfolge/Kontingente zu konfigurieren.",
            },
          ],
        };
      }
      deps.openDashboard();
      return { content: [{ type: "text", text: `Dashboard: ${url}` }] };
    },
  );

  server.registerTool(
    "update_engine_config",
    {
      title: "Update Engine Config",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "Change the local engine configuration: enable or disable engines, set the search and fetch rotation order, and set monthly or daily call limits per engine. Use it when the user wants a provider switched on or off, reordered or capped; call get_engine_status first for valid ids, current order and access modes. The tool writes the shared configuration file of this installation, so the change applies to later searches of every client without a restart. API keys are not accepted here: an engine that still needs a key or extra credentials cannot be enabled until they are set in the dashboard (open_dashboard). Returns the effective per-engine configuration, or an error naming the offending ids — on error nothing is written.",
      inputSchema: {
        enabled: z.record(z.string(), z.boolean()).optional().describe("Per engine id (see get_engine_status): true enables, false disables. Enabling an engine whose access mode is api_key_required or extra_configuration_required fails until the credential exists in the dashboard."),
        searchOrder: z.array(z.string()).optional().describe("Complete search rotation: every search-capable engine id exactly once, the first entry is queried first. Fetch-only engines are not part of this order and keep their place behind it."),
        fetchOrder: z.array(z.string()).optional().describe("Complete fetch rotation: every fetch-capable engine id exactly once, the first entry is tried first."),
        monthlyLimits: z.record(z.string(), z.number().int().min(0).nullable()).optional().describe("Per engine id: cap for locally counted calls per month, or null to remove the override and fall back to the provider default. The cap drives rotation and strict-free ordering; it does not change the provider account."),
        dailyLimits: z.record(z.string(), z.number().int().min(0).nullable()).optional().describe("Per engine id: cap for locally counted calls per day, or null to remove the override. Applies to providers whose quota period is counted per day."),
      },
    },
    async ({ enabled, searchOrder, fetchOrder, monthlyLimits, dailyLimits }) => {
      const rows = await deps.status();
      const applied = applyEngineConfigPatch(deps.getConfig(), rows, {
        enabled,
        searchOrder,
        fetchOrder,
        monthlyLimits,
        dailyLimits,
      });
      if (!applied.ok) {
        return { isError: true, content: [{ type: "text", text: applied.error }] };
      }
      if (applied.changed.length) deps.saveConfig(applied.config);
      const engines = engineRotationSummary(rows, deps.getConfig());
      const head = applied.changed.length
        ? "Local engine configuration updated (applies to later searches, no restart needed):"
        : "No change: the requested values already match the local configuration.";
      const lines = engines.map(engine => {
        const parts = [engine.enabled ? "enabled" : "disabled"];
        for (const capability of ["search", "fetch"] as const) {
          const state = engine[capability];
          if (state.mode === "unsupported") continue;
          parts.push(`${capability} ${state.configuredOrder === null ? "not in rotation" : `#${state.configuredOrder}`} (${state.mode})`);
        }
        if (engine.monthlyLimitOverride !== null) parts.push(`monthly limit ${engine.monthlyLimitOverride}`);
        if (engine.dailyLimitOverride !== null) parts.push(`daily limit ${engine.dailyLimitOverride}`);
        return `- ${engine.id}: ${parts.join(", ")}`;
      });
      const text = [
        head,
        ...applied.changed.map(change => `- ${change}`),
        "",
        "Effective configuration:",
        ...lines,
      ].join("\n");
      return {
        structuredContent: { ok: true, changed: applied.changed, engines },
        content: [{ type: "text", text }],
      };
    },
  );

  const proxy = deps.proxy;
  if (proxy) {
    server.registerTool(
      "get_proxy",
      {
        title: "Get Proxy",
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
        description:
          "Get a ready-to-use proxy. Call it with no arguments for a US proxy, or pass only country; every other argument is optional and rarely needed. The server picks the pool itself, opens a fresh session and self-checks the exit IP before answering (country, bad-IP list, not a datacenter IP). Use proxyUrl as an HTTP proxy (socks5Url also works). Default is one sticky IP for 30 minutes; the response field sticky says what you really got (sticky:false = the exit IP may change per connection). If the proxy fails or gets blocked, call report_proxy with ok=false, then call get_proxy again: the reported IP is never handed out again.",
        inputSchema: {
          country: z.string().optional().describe("2-letter ISO country code, e.g. us, de, gb. Default us; 'any' = no country restriction. Usually the only argument you need."),
          sticky: z.boolean().optional().describe("Optional. Default true (keep one IP). false = new IP per connection is fine."),
          minutes: z.number().int().min(1).max(1440).optional().describe("Optional. Sticky length in minutes, default 30."),
          protocol: z.enum(["http", "socks5"]).optional().describe("Optional. Which URL goes in proxyUrl; both are always returned."),
          target: z.string().optional().describe("Optional. URL or domain to test through the proxy before handing it out (costs a little traffic)."),
          exclude: z.array(z.string()).optional().describe("Optional. Exit IPs not to accept (reported IPs are already excluded)."),
        },
      },
      async (args) => {
        try {
          const r = await proxy.lease({ ...args, protocol: args.protocol ?? "http" });
          const text = [
            `proxyUrl: ${r.proxyUrl}`,
            `socks5Url: ${r.socks5Url}`,
            `leaseId: ${r.leaseId} (sticky=${r.sticky}, expires ${r.expiresAt})`,
            `exit: ${r.exitIp ?? "?"} ${r.country ?? ""} ${r.city ?? ""} — ${r.isp ?? ""}`,
            ...(r.stickyNote ? [String(r.stickyNote)] : []),
          ].join("\n");
          return { structuredContent: r, content: [{ type: "text", text }] };
        } catch (e) {
          const pe = e instanceof ProxyError ? e : null;
          const detail = pe?.attempts.length ? "\n" + pe.attempts.map((a) => `${a.poolLabel ?? a.poolId}: ${a.reason}${a.exitIp ? ` (${a.exitIp})` : ""}`).join("\n") : "";
          return { isError: true, content: [{ type: "text", text: `${(e as Error).message}${detail}` }] };
        }
      },
    );

    server.registerTool(
      "report_proxy",
      {
        title: "Report Proxy Outcome",
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        description:
          "Tell the server how a leased proxy worked. ok=false marks the exit IP bad for 24 h and ends the lease; then just call get_proxy again (that IP is excluded automatically). ok=true records a success for the stats.",
        inputSchema: {
          leaseId: z.string().describe("leaseId returned by get_proxy"),
          ok: z.boolean().describe("true = worked, false = blocked / captcha / failed"),
          reason: z.string().optional().describe("Short reason, e.g. 'captcha', '403', 'timeout'"),
          target: z.string().optional().describe("URL or domain the outcome applies to"),
        },
      },
      async ({ leaseId, ok, reason, target }) => {
        try {
          const r = proxy.report(leaseId, { ok, reason, target });
          return { structuredContent: r, content: [{ type: "text", text: `Recorded ${ok ? "success" : "failure"} for lease ${leaseId} (status ${r.status}${r.markedBad ? `, exit IP marked bad for ${r.scope}` : ""}).` }] };
        } catch (e) {
          return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
        }
      },
    );
  }

  return server;
}
