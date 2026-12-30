import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { AiOutcome, BrowseInput, Capability, EmailOutcome, EngineAdapter, KeyEntry, MapsPlace, SearchItem, SerpOrganicItem, TestResult } from "../types.js";
import { makeKeyId, syncEngineKeys, type EngineConfig, type PolyConfig } from "../config.js";
import type { HistoryEntry } from "../history.js";
import type { StatusRow } from "../status.js";
import { maskExtraValue, maskKey } from "../status.js";
import { clearKeyCooldown, splitKeys, validateProxyUrl } from "../engines/base.js";
import { MAX_EMAIL_BATCH, RouterError, type RouterErrorCode, type SearchRouter } from "../router.js";
import { VERSION } from "../version.js";

const staticDir = fileURLToPath(new URL("../../static/", import.meta.url));

const SVG_LOGOS: Record<string, string> = {
  keenable: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#10b981"/><stop offset="1" stop-color="#06b6d4"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><path d="M20 16h7v14l13-14h9L34 31l16 17h-9L27 33v15h-7V16z" fill="#fff"/></svg>`,
  serper: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2563eb"/><stop offset="1" stop-color="#38bdf8"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><text x="32" y="43" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="30" fill="#fff">S</text></svg>`,
  apify: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f97316"/><stop offset="1" stop-color="#ec4899"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><text x="32" y="43" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="28" fill="#fff">Ap</text></svg>`,
  searlo: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0f766e"/><stop offset="1" stop-color="#22c55e"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><text x="32" y="43" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="28" fill="#fff">Sl</text></svg>`,
  serpapi: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7c3aed"/><stop offset="1" stop-color="#0ea5e9"/></linearGradient></defs><rect width="64" height="64" rx="14" fill="url(#g)"/><text x="32" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="800" font-size="24" fill="#fff">SA</text></svg>`,
};

export interface WebDeps {
  configPath: string;
  getConfig(): PolyConfig;
  saveConfig(cfg: PolyConfig): void;
  adapters: EngineAdapter[];
  router: SearchRouter;
  status(): Promise<StatusRow[]>;
  month(): string;
  testEngine(id: string, kind: Capability, arg: string, signal?: AbortSignal, keyId?: string): Promise<TestResult>;
  historyList(limit: number): HistoryEntry[];
  historyClear(): void;
  monitor?(range: string, tzOffsetMin: number): unknown;
}

function routerStatus(code: RouterErrorCode): 400 | 429 | 502 | 503 | 504 {
  switch (code) {
    case "INVALID_INPUT":
    case "UNKNOWN_PROVIDER":
      return 400;
    case "NO_AVAILABLE_ENGINE":
      return 503;
    case "TIMEOUT":
      return 504;
    case "QUOTA_EXHAUSTED":
      return 429;
    default:
      return 502;
  }
}

function formatSearchMarkdown(engine: string, items: SearchItem[], attempts: { engine: string; ok: boolean; error?: string }[]): string {
  const failed = attempts.filter((a) => !a.ok).map((a) => `${a.engine}: ${a.error ?? "failed"}`);
  const note = failed.length ? ` (fallback after: ${failed.join(" | ")})` : "";
  const blocks = items.map((row) => {
    const parts = [`Title: ${row.title}`, `URL: ${row.url}`];
    if (row.snippet) parts.push(`Summary: ${row.snippet}`);
    return parts.join("\n");
  });
  return `<!-- searched via ${engine}${note} -->\n${blocks.join("\n\n---\n\n")}`;
}

function formatFetchMarkdown(engine: string, markdown: string, attempts: { engine: string; ok: boolean; error?: string }[]): string {
  const failed = attempts.filter((a) => !a.ok).map((a) => `${a.engine}: ${a.error ?? "failed"}`);
  const note = failed.length ? ` (fallback after: ${failed.join(" | ")})` : "";
  return `<!-- fetched via ${engine}${note} -->\n${markdown}`;
}

function formatSerpMarkdown(engine: string, organic: SerpOrganicItem[], attempts: { engine: string; ok: boolean; error?: string }[]): string {
  const failed = attempts.filter((a) => !a.ok).map((a) => `${a.engine}: ${a.error ?? "failed"}`);
  const note = failed.length ? ` (fallback after: ${failed.join(" | ")})` : "";
  const blocks = organic.map((r) => {
    const parts = [`#${r.position} ${r.title}`, `URL: ${r.url}`];
    if (r.snippet) parts.push(`Snippet: ${r.snippet}`);
    return parts.join("\n");
  });
  return `<!-- serp via ${engine}${note} -->\n${blocks.join("\n\n---\n\n")}`;
}

function failNote(attempts: { engine: string; ok: boolean; error?: string }[]): string {
  const failed = attempts.filter((a) => !a.ok).map((a) => `${a.engine}: ${a.error ?? "failed"}`);
  return failed.length ? ` (fallback after: ${failed.join(" | ")})` : "";
}

export function formatMapsMarkdown(engine: string, places: MapsPlace[], attempts: { engine: string; ok: boolean; error?: string }[]): string {
  const blocks = places.map((p) => {
    const parts = [`#${p.position} ${p.title}${p.category ? ` (${p.category})` : ""}`];
    if (p.address) parts.push(`Address: ${p.address}`);
    if (p.rating !== undefined) parts.push(`Rating: ${p.rating}${p.reviews !== undefined ? ` (${p.reviews} reviews)` : ""}`);
    if (p.phone) parts.push(`Phone: ${p.phone}`);
    if (p.website) parts.push(`Website: ${p.website}`);
    if (p.openState) parts.push(`Hours: ${p.openState}`);
    else if (typeof p.openNow === "boolean") parts.push(`Open now: ${p.openNow ? "yes" : "no"}`);
    if (p.lat !== undefined && p.lng !== undefined) parts.push(`Location: ${p.lat},${p.lng}`);
    return parts.join("\n");
  });
  return `<!-- maps via ${engine}${failNote(attempts)} -->\n${blocks.join("\n\n---\n\n")}`;
}

export function formatAiMarkdown(engine: string, r: AiOutcome, attempts: { engine: string; ok: boolean; error?: string }[]): string {
  const cites = r.citations.map((c, i) => `[${i + 1}] ${c.title ? `${c.title} — ` : ""}${c.url}`);
  return `<!-- ai answer from ${r.platform} via ${engine}${failNote(attempts)}${r.truncated ? ` [may be cut short: ${r.truncatedReason ?? ""}]` : ""} -->\n${r.answerMarkdown}${cites.length ? `\n\nSources:\n${cites.join("\n")}` : ""}`;
}

function parseNum(v: unknown, min: number, max: number): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : undefined;
}

function publicConfig(cfg: PolyConfig, adapters: EngineAdapter[]) {
  return {
    version: 1,
    engines: cfg.engines.map((e) => {
      const meta = adapters.find((a) => a.meta.id === e.id)?.meta;
      const keys = e.keys ?? [];
      const enabledCount = keys.filter((k) => k.enabled).length;
      return {
        id: e.id,
        enabled: e.enabled,
        searchEnabled: e.searchEnabled !== false,
        fetchEnabled: e.fetchEnabled !== false,
        serpEnabled: e.serpEnabled !== false,
        mapsEnabled: e.mapsEnabled === true,
        aiEnabled: e.aiEnabled === true,
        emailEnabled: e.emailEnabled === true,
        browseEnabled: e.browseEnabled === true,
        hasKey: enabledCount > 0,
        keyCount: keys.length,
        enabledKeyCount: enabledCount,
        keyMasked: maskKey(e.apiKey),
        extrasSet: Object.fromEntries(
          (meta?.extraFields ?? []).map((f) => [f.key, Boolean(e.extra?.[f.key])]),
        ),
        extrasPreview: Object.fromEntries(
          (meta?.extraFields ?? [])
            .filter((f) => Boolean(e.extra?.[f.key]))
            .map((f) => [f.key, maskExtraValue(f.key, e.extra?.[f.key])]),
        ),
      };
    }),
    fetchOrder: cfg.fetchOrder,
    serpOrder: cfg.serpOrder ?? [],
    mapsOrder: cfg.mapsOrder ?? [],
    aiOrder: cfg.aiOrder ?? [],
    emailOrder: cfg.emailOrder ?? [],
    browseOrder: cfg.browseOrder ?? [],
    aiPlatformOrder: cfg.aiPlatformOrder ?? {},
    aiPlatforms: [...new Set(adapters.flatMap((a) => a.meta.aiPlatforms ?? []))].map((id) => ({
      id,
      enabled: cfg.settings.aiPlatforms?.[id] !== false,
      engines: adapters.filter((a) => a.meta.aiPlatforms?.includes(id)).map((a) => a.meta.id),
    })),
    settings: {
      port: cfg.settings.port,
      tokenSet: Boolean(process.env.SEARCH2API_TOKEN || cfg.settings.token),
      routingMode: cfg.settings.routingMode ?? "priority",
      defaultNumResults: cfg.settings.defaultNumResults === undefined ? 5 : cfg.settings.defaultNumResults,
      strictFreeMode: cfg.settings.strictFreeMode ?? false,
      requestTimeoutMs: cfg.settings.requestTimeoutMs ?? 45_000,
      searchTimeoutSec: cfg.settings.searchTimeoutSec ?? 20,
      fetchTimeoutSec: cfg.settings.fetchTimeoutSec ?? 45,
      serpTimeoutSec: cfg.settings.serpTimeoutSec ?? 90,
      mapsTimeoutSec: cfg.settings.mapsTimeoutSec ?? 30,
      aiTimeoutSec: cfg.settings.aiTimeoutSec ?? 200,
      emailTimeoutSec: cfg.settings.emailTimeoutSec ?? 60,
      browseTimeoutSec: cfg.settings.browseTimeoutSec ?? 90,
      aiPlatforms: cfg.settings.aiPlatforms ?? {},
      monthlyLimits: cfg.settings.monthlyLimits,
      dailyLimits: cfg.settings.dailyLimits ?? {},
    },
    enginesMeta: adapters.map((a) => a.meta),
  };
}

function defaultTestArg(kind: Capability): string {
  switch (kind) {
    case "fetch": return "https://example.com";
    case "maps": return "coffee";
    case "ai": return "gemini:What is the capital of France?";
    case "email": return "support@github.com";
    case "browse": return "https://example.com";
    default: return "Python 3.13 release notes";
  }
}

/** Proxy for the cloud browser itself (Steel session proxyUrl): http, https or socks5. */
function browserProxyError(value: string): string | null {
  try {
    const u = new URL(value.trim());
    return ["http:", "https:", "socks5:"].includes(u.protocol) ? null : `浏览器代理仅支持 http/https/socks5，收到: ${u.protocol}`;
  } catch {
    return "无效的浏览器代理地址（应为 http://user:pass@host:port）";
  }
}

function cloneConfig(cfg: PolyConfig): PolyConfig {
  return JSON.parse(JSON.stringify(cfg)) as PolyConfig;
}

export function buildWebApp(deps: WebDeps) {
  const app = new Hono();

  const serve =
    (file: string, type: string) =>
    (c: any) =>
      c.body(readFileSync(path.join(staticDir, file), "utf8"), 200, {
        "content-type": type,
        "cache-control": "no-cache",
      });

  app.get("/", serve("index.html", "text/html; charset=utf-8"));
  app.get("/app.js", serve("app.js", "text/javascript; charset=utf-8"));
  app.get("/i18n.js", serve("i18n.js", "text/javascript; charset=utf-8"));
  app.get("/style.css", serve("style.css", "text/css; charset=utf-8"));
  app.get("/research-data.json", serve("research-data.json", "application/json; charset=utf-8"));

  for (const [id, svg] of Object.entries(SVG_LOGOS)) {
    app.get(`/engine-logos/${id}.png`, (c) =>
      c.body(svg, 200, { "content-type": "image/svg+xml", "cache-control": "no-cache" }),
    );
  }
  for (const id of ["tavily", "firecrawl", "parallel", "exa", "you", "google-cse", "jina", "duckduckgo"]) {
    app.get(`/engine-logos/${id}.png`, (c) =>
      c.body(readFileSync(path.join(staticDir, "engine-logos", `${id}.png`)), 200, {
        "content-type": "image/png",
        "cache-control": "no-cache",
      }),
    );
  }

  app.get("/healthz", (c) => c.json({ ok: true, version: VERSION }));

  app.get("/api/meta", (c) =>
    c.json({ version: VERSION, configPath: deps.configPath, month: deps.month() }),
  );

  // --- Unified REST API for clients & Chat Playground ---
  app.post("/api/v1/search", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const query = typeof body?.query === "string" ? body.query.trim() : "";
    if (!query) return c.json({ ok: false, code: "INVALID_INPUT", error: "query 不能为空" }, 400);
    const numResults =
      typeof body?.numResults === "number" && Number.isFinite(body.numResults)
        ? Math.max(1, Math.min(20, Math.round(body.numResults)))
        : undefined;
    const provider =
      typeof body?.provider === "string"
        ? body.provider.trim()
        : typeof body?.engine === "string"
          ? body.engine.trim()
          : "";
    const onlyEngine = provider && provider !== "auto" ? provider : undefined;
    const started = Date.now();
    try {
      const res = await deps.router.search(
        {
          query,
          numResults,
          timeRange: body?.timeRange,
          startDate: body?.startDate,
          endDate: body?.endDate,
        },
        { onlyEngine, signal: c.req.raw.signal },
      );
      return c.json({
        ok: true,
        engine: res.engine,
        items: res.items,
        answer: res.answer,
        markdown: formatSearchMarkdown(res.engine, res.items, res.attempts),
        attempts: res.attempts,
        ms: Date.now() - started,
      });
    } catch (err) {
      const code: RouterErrorCode = err instanceof RouterError ? err.code : "UPSTREAM_FAILURE";
      const attempts = err instanceof RouterError ? err.attempts : [];
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, code, error: message, attempts, ms: Date.now() - started }, routerStatus(code));
    }
  });

  app.post("/api/v1/fetch", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const url = typeof body?.url === "string" ? body.url.trim() : "";
    if (!url) return c.json({ ok: false, code: "INVALID_INPUT", error: "url 不能为空" }, 400);
    const provider =
      typeof body?.provider === "string"
        ? body.provider.trim()
        : typeof body?.engine === "string"
          ? body.engine.trim()
          : "";
    const onlyEngine = provider && provider !== "auto" ? provider : undefined;
    const started = Date.now();
    try {
      const res = await deps.router.fetchUrl({ url }, { onlyEngine, signal: c.req.raw.signal });
      return c.json({
        ok: true,
        engine: res.engine,
        url,
        markdown: formatFetchMarkdown(res.engine, res.markdown, res.attempts),
        rawMarkdown: res.markdown,
        attempts: res.attempts,
        ms: Date.now() - started,
      });
    } catch (err) {
      const code: RouterErrorCode = err instanceof RouterError ? err.code : "UPSTREAM_FAILURE";
      const attempts = err instanceof RouterError ? err.attempts : [];
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ ok: false, code, error: message, attempts, ms: Date.now() - started }, routerStatus(code));
    }
  });

  app.post("/api/v1/serp", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const query = typeof body?.query === "string" ? body.query.trim() : typeof body?.q === "string" ? body.q.trim() : "";
    if (!query) return c.json({ ok: false, code: "INVALID_INPUT", error: "query 不能为空" }, 400);
    const gl = typeof body?.gl === "string" && body.gl.trim() ? body.gl.trim().toLowerCase() : "us";
    const hl = typeof body?.hl === "string" && body.hl.trim() ? body.hl.trim().toLowerCase() : "en";
    const num =
      typeof body?.num === "number" && Number.isFinite(body.num)
        ? Math.max(1, Math.min(100, Math.round(body.num)))
        : 10;
    const page =
      typeof body?.page === "number" && Number.isFinite(body.page) && body.page >= 1
        ? Math.round(body.page)
        : 1;
    const provider =
      typeof body?.provider === "string"
        ? body.provider.trim()
        : typeof body?.engine === "string"
          ? body.engine.trim()
          : "";
    const onlyEngine = provider && provider !== "auto" ? provider : undefined;
    // Serper-compatible extras: tbs (qdr:h/d/w/m/y[N]), location (country or city), rich full SERP.
    const tbs = typeof body?.tbs === "string" && body.tbs.trim() ? body.tbs.trim() : undefined;
    const location = typeof body?.location === "string" && body.location.trim() ? body.location.trim() : undefined;
    const rich = body?.rich === true;
    const aiOverview = typeof body?.aiOverview === "boolean" ? body.aiOverview : undefined;
    const started = Date.now();
    try {
      const res = await deps.router.serp(
        { query, gl, hl, num, page, ...(tbs ? { tbs } : {}), ...(location ? { location } : {}), ...(rich ? { rich } : {}), ...(rich && aiOverview !== undefined ? { aiOverview } : {}) },
        { onlyEngine, signal: c.req.raw.signal },
      );
      return c.json({
        ok: true,
        engine: res.engine,
        query,
        gl,
        hl,
        page,
        requestedNum: num,
        pagesFetched: res.pagesFetched ?? 1,
        ...(tbs ? { tbs } : {}),
        ...(location ? { location } : {}),
        totalResults: res.totalResults ?? null,
        organic: res.organic,
        ...(res.warnings?.length ? { warnings: res.warnings } : {}),
        ...(res.places !== undefined ? { places: res.places } : {}),
        ...(res.peopleAlsoAsk !== undefined ? { peopleAlsoAsk: res.peopleAlsoAsk } : {}),
        ...(res.knowledgeGraph !== undefined ? { knowledgeGraph: res.knowledgeGraph } : {}),
        ...(res.relatedSearches !== undefined ? { relatedSearches: res.relatedSearches } : {}),
        ...(res.aiOverview !== undefined ? { aiOverview: res.aiOverview } : {}),
        ...(rich || res.answerBox !== undefined ? { answerBox: res.answerBox ?? null } : {}),
        ...(res.creditsDeducted !== undefined ? { creditsDeducted: res.creditsDeducted } : {}),
        markdown: formatSerpMarkdown(res.engine, res.organic, res.attempts),
        attempts: res.attempts,
        ms: Date.now() - started,
      });
    } catch (err) {
      return routerFail(c, err, started);
    }
  });

  const providerOf = (body: any): string | undefined => {
    const provider = typeof body?.provider === "string" ? body.provider.trim() : typeof body?.engine === "string" ? body.engine.trim() : "";
    return provider && provider !== "auto" ? provider : undefined;
  };
  const routerFail = (c: any, err: unknown, started: number, extra: Record<string, unknown> = {}) => {
    const code: RouterErrorCode = err instanceof RouterError ? err.code : "UPSTREAM_FAILURE";
    const attempts = err instanceof RouterError ? err.attempts : [];
    const message = err instanceof Error ? err.message : String(err);
    const details = err instanceof RouterError && err.details ? err.details : {};
    return c.json({ ok: false, code, error: message, attempts, ms: Date.now() - started, ...details, ...extra }, routerStatus(code));
  };

  // Google Maps / local business search: normalized places list.
  app.post("/api/v1/maps", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const query = typeof body?.query === "string" ? body.query.trim() : typeof body?.q === "string" ? body.q.trim() : "";
    if (!query) return c.json({ ok: false, code: "INVALID_INPUT", error: "query 不能为空" }, 400);
    const gl = typeof body?.gl === "string" && body.gl.trim() ? body.gl.trim().toLowerCase() : "us";
    const hl = typeof body?.hl === "string" && body.hl.trim() ? body.hl.trim().toLowerCase() : "en";
    const ll = typeof body?.ll === "string" && body.ll.trim() ? body.ll.trim() : undefined;
    const location = typeof body?.location === "string" && body.location.trim() ? body.location.trim() : undefined;
    const num = parseNum(body?.num, 1, 20);
    const page = parseNum(body?.page, 1, 100) ?? 1;
    const started = Date.now();
    try {
      const res = await deps.router.maps({ query, ll, location, gl, hl, num, page }, { onlyEngine: providerOf(body), signal: c.req.raw.signal });
      return c.json({
        ok: true,
        engine: res.engine,
        query,
        ...(ll ? { ll } : {}),
        ...(res.ll ? { searchedLl: res.ll } : {}),
        ...(location ? { location } : {}),
        gl,
        hl,
        page,
        places: res.places,
        markdown: formatMapsMarkdown(res.engine, res.places, res.attempts),
        attempts: res.attempts,
        ms: Date.now() - started,
      });
    } catch (err) {
      return routerFail(c, err, started);
    }
  });

  // AI assistant answers (ChatGPT / Copilot / Gemini ...), ~15-60 s each.
  app.post("/api/v1/ai", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const query = typeof body?.query === "string" ? body.query.trim() : typeof body?.q === "string" ? body.q.trim() : typeof body?.prompt === "string" ? body.prompt.trim() : "";
    if (!query) return c.json({ ok: false, code: "INVALID_INPUT", error: "query 不能为空" }, 400);
    const platform = typeof body?.platform === "string" && body.platform.trim() ? body.platform.trim().toLowerCase() : "chatgpt";
    const gl = typeof body?.gl === "string" && body.gl.trim() ? body.gl.trim().toLowerCase() : undefined;
    const hl = typeof body?.hl === "string" && body.hl.trim() ? body.hl.trim().toLowerCase() : undefined;
    // fresh: skip the provider's answer cache (Searlo cache=false, billed). retryIncomplete: one fresh retry of a cut-short answer.
    const fresh = body?.fresh === true || body?.cache === false;
    const retryIncomplete = body?.retryIncomplete === true;
    const started = Date.now();
    try {
      const res = await deps.router.aiAnswer(
        { query, platform, gl, hl, ...(fresh ? { fresh } : {}), ...(retryIncomplete ? { retryIncomplete } : {}) },
        { onlyEngine: providerOf(body), signal: c.req.raw.signal },
      );
      return c.json({
        ok: true,
        engine: res.engine,
        query,
        platform: res.platform,
        model: res.model ?? "",
        answer: res.answer,
        answerMarkdown: res.answerMarkdown,
        citations: res.citations,
        ...(res.related ? { related: res.related } : {}),
        ...(res.sources ? { sources: res.sources } : {}),
        ...(res.complete !== undefined ? { complete: res.complete } : {}),
        ...(res.truncated ? { truncated: true, truncatedReason: res.truncatedReason } : {}),
        ...(res.retried ? { retried: true } : {}),
        ...(res.cached !== undefined ? { cached: res.cached } : {}),
        ...(res.coalesced ? { coalesced: true } : {}),
        ...(res.upstreamCoalesced !== undefined ? { upstreamCoalesced: res.upstreamCoalesced } : {}),
        ...(res.creditsDeducted !== undefined ? { creditsDeducted: res.creditsDeducted } : {}),
        ...(res.threadUrl !== undefined ? { threadUrl: res.threadUrl } : {}),
        ...(res.fetchedAt ? { fetchedAt: res.fetchedAt } : {}),
        ...(res.quota ? { quota: res.quota } : {}),
        ...(res.headings ? { headings: res.headings } : {}),
        ...(res.costUsd !== undefined ? { costUsd: res.costUsd } : {}),
        markdown: formatAiMarkdown(res.engine, res, res.attempts),
        attempts: res.attempts,
        ms: Date.now() - started,
      });
    } catch (err) {
      return routerFail(c, err, started, { platform });
    }
  });

  app.get("/api/v1/ai/platforms", (c) => c.json({ ok: true, platforms: deps.router.aiPlatforms() }));

  // Browse: rendered page through a cloud browser (Steel). format markdown|html|cleaned_html|readability|links|screenshot|pdf.
  app.post("/api/v1/browse", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const url = typeof body?.url === "string" ? body.url.trim() : "";
    if (!url) return c.json({ ok: false, code: "INVALID_INPUT", error: "url 不能为空" }, 400);
    const started = Date.now();
    const bool = (v: unknown) => v === true || v === "true" || v === 1;
    try {
      const res = await deps.router.browse(
        {
          url,
          ...(typeof body?.format === "string" && body.format.trim() ? { format: body.format.trim().toLowerCase() } : {}),
          ...(bool(body?.screenshot) ? { screenshot: true } : {}),
          ...(bool(body?.pdf) ? { pdf: true } : {}),
          ...(bool(body?.fullPage) ? { fullPage: true } : {}),
          ...(bool(body?.useProxy) ? { useProxy: true } : {}),
          ...(typeof body?.proxyUrl === "string" && body.proxyUrl.trim() ? { proxyUrl: body.proxyUrl.trim() } : {}),
          ...(body?.delay ?? body?.waitFor ?? undefined) !== undefined ? { delay: body.delay ?? body.waitFor } : {},
          ...(typeof body?.region === "string" && body.region.trim() ? { region: body.region } : {}),
          ...(body?.timeout !== undefined ? { timeout: body.timeout } : {}),
          ...(body?.maxChars !== undefined ? { maxChars: body.maxChars } : {}),
          ...(bool(body?.includeLinks) ? { includeLinks: true } : {}),
          ...(bool(body?.base64) ? { base64: true } : {}),
        } as BrowseInput,
        { onlyEngine: providerOf(body), signal: c.req.raw.signal },
      );
      const { engine, attempts, coalesced, ...rest } = res;
      return c.json({ ok: true, engine, ...rest, ...(coalesced ? { coalesced } : {}), attempts, ms: Date.now() - started });
    } catch (err) {
      return routerFail(c, err, started, { url });
    }
  });

  // Email verification: {email} or {emails:[...]} (batch up to MAX_EMAIL_BATCH).
  app.post("/api/v1/email/verify", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const started = Date.now();
    const onlyEngine = providerOf(body);
    if (Array.isArray(body?.emails)) {
      if (body.emails.length > MAX_EMAIL_BATCH) return c.json({ ok: false, code: "INVALID_INPUT", error: `一次最多验证 ${MAX_EMAIL_BATCH} 个邮箱` }, 400);
      try {
        const results = await deps.router.verifyEmails(body.emails, { onlyEngine, signal: c.req.raw.signal });
        const summary: Record<string, number> = {};
        for (const r of results) {
          const k = r.ok ? r.status : "failed";
          summary[k] = (summary[k] ?? 0) + 1;
        }
        return c.json({ ok: results.some((r) => r.ok), count: results.length, summary, results, ms: Date.now() - started });
      } catch (err) {
        return routerFail(c, err, started);
      }
    }
    const email = typeof body?.email === "string" ? body.email.trim() : "";
    if (!email) return c.json({ ok: false, code: "INVALID_INPUT", error: "email 不能为空（批量请用 emails 数组）" }, 400);
    try {
      const res = await deps.router.verifyEmail({ email }, { onlyEngine, signal: c.req.raw.signal });
      const { engine, attempts, coalesced, ...result } = res;
      return c.json({ ok: true, engine, ...(result as EmailOutcome), attempts, ms: Date.now() - started });
    } catch (err) {
      return routerFail(c, err, started, { email });
    }
  });

  // --- Fine-grained Routing API (separate Search / Fetch / SERP panels, no cross-tab overwrite) ---
  app.put("/api/routing", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "invalid JSON body" }, 400);
    const next = cloneConfig(deps.getConfig());
    const byId = new Map(next.engines.map((e) => [e.id, e]));
    const adapterById = new Map(deps.adapters.map((a) => [a.meta.id, a]));

    if (Array.isArray(body.searchOrder)) {
      const order: string[] = body.searchOrder.filter((id: unknown): id is string => typeof id === "string" && byId.has(id));
      const reordered: EngineConfig[] = [];
      for (const id of new Set(order)) reordered.push(byId.get(id)!);
      for (const e of next.engines) if (!reordered.includes(e)) reordered.push(e);
      next.engines = reordered;
    }

    if (Array.isArray(body.fetchOrder)) {
      const fetchCapable = new Set(deps.adapters.filter((a) => a.meta.capabilities.includes("fetch")).map((a) => a.meta.id));
      const fo: string[] = body.fetchOrder.filter((id: unknown): id is string => typeof id === "string" && fetchCapable.has(id));
      for (const id of next.fetchOrder) if (!fo.includes(id)) fo.push(id);
      next.fetchOrder = [...new Set(fo)];
    }

    if (Array.isArray(body.serpOrder)) {
      const serpCapable = new Set(deps.adapters.filter((a) => a.meta.capabilities.includes("serp")).map((a) => a.meta.id));
      const so: string[] = body.serpOrder.filter((id: unknown): id is string => typeof id === "string" && serpCapable.has(id));
      for (const id of next.serpOrder ?? []) if (!so.includes(id)) so.push(id);
      next.serpOrder = [...new Set(so)];
    }

    for (const [field, cap] of [["mapsOrder", "maps"], ["aiOrder", "ai"], ["emailOrder", "email"], ["browseOrder", "browse"]] as const) {
      if (!Array.isArray(body[field])) continue;
      const capable = new Set(deps.adapters.filter((a) => a.meta.capabilities.includes(cap)).map((a) => a.meta.id));
      const list: string[] = body[field].filter((id: unknown): id is string => typeof id === "string" && capable.has(id));
      for (const id of next[field] ?? []) if (!list.includes(id)) list.push(id);
      next[field] = [...new Set(list)];
    }

    if (body.aiPlatformOrder && typeof body.aiPlatformOrder === "object" && !Array.isArray(body.aiPlatformOrder)) {
      const map = { ...(next.aiPlatformOrder ?? {}) };
      for (const [platform, list] of Object.entries(body.aiPlatformOrder as Record<string, unknown>)) {
        const serving = new Set(deps.adapters.filter((a) => a.meta.aiPlatforms?.includes(platform)).map((a) => a.meta.id));
        if (!serving.size) return c.json({ error: `未知 AI 平台: ${platform}` }, 400);
        if (list === null || (Array.isArray(list) && list.length === 0)) delete map[platform];
        else if (Array.isArray(list)) map[platform] = [...new Set(list.filter((id): id is string => typeof id === "string" && serving.has(id)))];
      }
      if (Object.keys(map).length) next.aiPlatformOrder = map;
      else delete next.aiPlatformOrder;
    }

    if (body.aiPlatform && typeof body.aiPlatform === "object") {
      const { platform, enabled } = body.aiPlatform;
      if (typeof platform !== "string" || typeof enabled !== "boolean" || !deps.adapters.some((a) => a.meta.aiPlatforms?.includes(platform))) {
        return c.json({ error: "无效的 AI 平台开关参数" }, 400);
      }
      next.settings.aiPlatforms = { ...(next.settings.aiPlatforms ?? {}), [platform]: enabled };
    }

    if (body.toggle && typeof body.toggle === "object") {
      const { id, kind, enabled } = body.toggle;
      const eng = byId.get(id);
      const adapter = adapterById.get(id);
      if (!eng || !adapter || typeof enabled !== "boolean") {
        return c.json({ error: "无效的开关参数" }, 400);
      }
      if (kind === "search") {
        eng.searchEnabled = enabled;
        if (enabled) eng.enabled = true;
      } else if (kind === "fetch") {
        eng.fetchEnabled = enabled;
        if (enabled) eng.enabled = true;
      } else if (kind === "serp") {
        eng.serpEnabled = enabled;
        if (enabled) eng.enabled = true;
      } else if (kind === "maps" || kind === "ai" || kind === "email" || kind === "browse") {
        eng[`${kind}Enabled` as "mapsEnabled" | "aiEnabled" | "emailEnabled" | "browseEnabled"] = enabled;
        if (enabled) eng.enabled = true;
      } else {
        eng.enabled = enabled;
      }
      if (!eng.searchEnabled && !eng.fetchEnabled && !eng.serpEnabled && !eng.mapsEnabled && !eng.aiEnabled && !eng.emailEnabled && !eng.browseEnabled) {
        eng.enabled = false;
      }
    }

    if (body.extra && typeof body.extra === "object") {
      const { id, key, value } = body.extra;
      const eng = byId.get(id);
      if (!eng || typeof key !== "string") return c.json({ error: "无效的引擎选项" }, 400);
      if (key === "proxyUrl" && typeof value === "string" && value.trim()) {
        try {
          validateProxyUrl(value);
        } catch (err) {
          return c.json({ error: (err as Error).message }, 400);
        }
      }
      if (key === "browserProxyUrl" && typeof value === "string" && value.trim()) {
        const err = browserProxyError(value);
        if (err) return c.json({ error: err }, 400);
      }
      eng.extra = { ...(eng.extra ?? {}) };
      if (value === null || (typeof value === "string" && !value.trim())) {
        delete eng.extra[key];
      } else if (typeof value === "string") {
        eng.extra[key] = value.trim();
      }
      if (Object.keys(eng.extra).length === 0) delete eng.extra;
    }

    if (body.routingMode === "priority" || body.routingMode === "round-robin") {
      next.settings.routingMode = body.routingMode;
    }

    deps.saveConfig(next);
    return c.json({ ok: true, config: publicConfig(deps.getConfig(), deps.adapters) });
  });

  // --- Settings partial update ---
  app.put("/api/settings", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "invalid JSON body" }, 400);
    const next = cloneConfig(deps.getConfig());
    if (body.routingMode === "priority" || body.routingMode === "round-robin") {
      next.settings.routingMode = body.routingMode;
    }
    if (typeof body.strictFreeMode === "boolean") {
      next.settings.strictFreeMode = body.strictFreeMode;
    }
    if (Object.hasOwn(body, "defaultNumResults")) {
      const v = body.defaultNumResults;
      if (v !== null && !(Number.isInteger(v) && v >= 1 && v <= 20)) {
        return c.json({ error: "默认结果数需为 1-20 整数或 null" }, 400);
      }
      next.settings.defaultNumResults = v;
    }
    if (Object.hasOwn(body, "requestTimeoutMs")) {
      const v = Number(body.requestTimeoutMs);
      if (!Number.isInteger(v) || v < 1000 || v > 300_000) {
        return c.json({ error: "超时时间需在 1000 - 300000 毫秒之间" }, 400);
      }
      next.settings.requestTimeoutMs = v;
    }
    if (body.aiPlatforms && typeof body.aiPlatforms === "object" && !Array.isArray(body.aiPlatforms)) {
      const merged = { ...(next.settings.aiPlatforms ?? {}) };
      for (const [k, v] of Object.entries(body.aiPlatforms)) if (/^[a-z0-9_-]{1,32}$/.test(k) && typeof v === "boolean") merged[k] = v;
      next.settings.aiPlatforms = merged;
    }
    for (const field of ["searchTimeoutSec", "fetchTimeoutSec", "serpTimeoutSec", "mapsTimeoutSec", "aiTimeoutSec", "emailTimeoutSec", "browseTimeoutSec"] as const) {
      if (Object.hasOwn(body, field)) {
        const v = Number(body[field]);
        if (!Number.isInteger(v) || v < 5 || v > 300) {
          return c.json({ error: `${field} 需为 5 - 300 之间的整数秒` }, 400);
        }
        next.settings[field] = v;
      }
    }
    deps.saveConfig(next);
    return c.json({ ok: true, config: publicConfig(deps.getConfig(), deps.adapters) });
  });

  // --- Per-Key Pool CRUD, Single-Key Test & Balance Query ---
  app.post("/api/keys/:engineId", async (c) => {
    const engineId = c.req.param("engineId");
    const adapter = deps.adapters.find((a) => a.meta.id === engineId);
    if (!adapter) return c.json({ error: `未知平台: ${engineId}` }, 404);
    const body: any = await c.req.json().catch(() => null);
    const rawKeys = splitKeys(typeof body?.keys === "string" ? body.keys : typeof body?.key === "string" ? body.key : "");
    if (!rawKeys.length) return c.json({ error: "请输入至少一把 API Key" }, 400);

    let proxyUrl: string | undefined;
    if (typeof body?.proxyUrl === "string" && body.proxyUrl.trim()) {
      try {
        proxyUrl = validateProxyUrl(body.proxyUrl);
      } catch (err) {
        return c.json({ error: (err as Error).message }, 400);
      }
    }
    let baseUrl: string | undefined;
    if (typeof body?.baseUrl === "string" && body.baseUrl.trim()) {
      try {
        const u = new URL(body.baseUrl.trim());
        if (!["http:", "https:"].includes(u.protocol)) throw new Error("Base URL 仅支持 http/https");
        baseUrl = u.toString().replace(/\/+$/, "");
      } catch (err) {
        return c.json({ error: `无效的 Base URL: ${(err as Error).message}` }, 400);
      }
    }

    const next = cloneConfig(deps.getConfig());
    const eng = next.engines.find((e) => e.id === engineId);
    if (!eng) return c.json({ error: `平台未注册: ${engineId}` }, 404);
    eng.keys = eng.keys ?? [];
    const existingSet = new Set(eng.keys.map((k) => k.key));
    const baseLabel = typeof body?.label === "string" ? body.label.trim() : "";
    let added = 0;
    let skipped = 0;
    for (const rawKey of rawKeys) {
      if (existingSet.has(rawKey)) {
        skipped++;
        continue;
      }
      existingSet.add(rawKey);
      const idx = eng.keys.length + 1;
      const entry: KeyEntry = {
        id: makeKeyId(engineId, rawKey),
        label: baseLabel ? (rawKeys.length > 1 ? `${baseLabel} #${added + 1}` : baseLabel) : `Key #${idx}`,
        key: rawKey,
        enabled: true,
        proxyUrl,
        baseUrl,
      };
      eng.keys.push(entry);
      added++;
    }
    if (added > 0 && !eng.enabled) eng.enabled = true;
    syncEngineKeys(eng);
    deps.saveConfig(next);
    return c.json({ ok: true, added, skipped });
  });

  app.patch("/api/keys/:engineId/:keyId", async (c) => {
    const engineId = c.req.param("engineId");
    const keyId = c.req.param("keyId");
    const body: any = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object") return c.json({ error: "invalid JSON" }, 400);

    const next = cloneConfig(deps.getConfig());
    const eng = next.engines.find((e) => e.id === engineId);
    const entry = eng?.keys?.find((k) => k.id === keyId);
    if (!eng || !entry) return c.json({ error: "找不到对应 Key" }, 404);

    if (typeof body.label === "string") entry.label = body.label.trim() || undefined;
    if (typeof body.enabled === "boolean") entry.enabled = body.enabled;
    if (Object.hasOwn(body, "proxyUrl")) {
      if (!body.proxyUrl || !String(body.proxyUrl).trim()) {
        delete entry.proxyUrl;
      } else {
        try {
          entry.proxyUrl = validateProxyUrl(String(body.proxyUrl));
        } catch (err) {
          return c.json({ error: (err as Error).message }, 400);
        }
      }
    }
    if (Object.hasOwn(body, "baseUrl")) {
      if (!body.baseUrl || !String(body.baseUrl).trim()) {
        delete entry.baseUrl;
      } else {
        try {
          const u = new URL(String(body.baseUrl).trim());
          if (!["http:", "https:"].includes(u.protocol)) throw new Error("仅支持 http/https");
          entry.baseUrl = u.toString().replace(/\/+$/, "");
        } catch (err) {
          return c.json({ error: `无效的 Base URL: ${(err as Error).message}` }, 400);
        }
      }
    }
    if (Object.hasOwn(body, "browserProxyUrl")) {
      const v = typeof body.browserProxyUrl === "string" ? body.browserProxyUrl.trim() : "";
      if (!v) delete entry.browserProxyUrl;
      else {
        const err = browserProxyError(v);
        if (err) return c.json({ error: err }, 400);
        entry.browserProxyUrl = v;
      }
    }
    if (Object.hasOwn(body, "aiDailyLimit")) {
      const v = body.aiDailyLimit;
      if (v === null || v === "" || v === 0 || v === "0") entry.aiDailyLimit = v === null || v === "" ? null : 0;
      else if (v === undefined || v === "default") delete entry.aiDailyLimit;
      else {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 100_000) return c.json({ error: "aiDailyLimit 须为 0-100000 的整数（0 或 null 表示不限）" }, 400);
        entry.aiDailyLimit = n;
      }
    }
    if (body.clearCooldown === true) {
      clearKeyCooldown(engineId, entry.key);
    }

    syncEngineKeys(eng);
    deps.saveConfig(next);
    return c.json({ ok: true });
  });

  app.delete("/api/keys/:engineId/:keyId", async (c) => {
    const engineId = c.req.param("engineId");
    const keyId = c.req.param("keyId");
    const next = cloneConfig(deps.getConfig());
    const eng = next.engines.find((e) => e.id === engineId);
    if (!eng?.keys) return c.json({ error: "找不到对应 Key" }, 404);
    const idx = eng.keys.findIndex((k) => k.id === keyId);
    if (idx < 0) return c.json({ error: "找不到对应 Key" }, 404);
    const [removed] = eng.keys.splice(idx, 1);
    clearKeyCooldown(engineId, removed.key);
    // apiKey is a derived mirror of keys; drop it so syncEngineKeys does not
    // resurrect the deleted key through its legacy apiKey branch when keys is empty.
    eng.apiKey = undefined;
    syncEngineKeys(eng);
    deps.saveConfig(next);
    return c.json({ ok: true });
  });

  app.post("/api/keys/:engineId/:keyId/test", async (c) => {
    const engineId = c.req.param("engineId");
    const keyId = c.req.param("keyId");
    const body: any = await c.req.json().catch(() => ({}));
    const adapter = deps.adapters.find((a) => a.meta.id === engineId);
    if (!adapter) return c.json({ error: "未知平台" }, 404);
    const kind: Capability =
      ["fetch", "serp", "maps", "ai", "email", "browse", "search"].includes(body?.kind)
        ? body.kind
        : adapter.search
          ? "search"
          : adapter.serp
            ? "serp"
            : adapter.maps
              ? "maps"
              : adapter.browse && !adapter.fetchUrl
                ? "browse"
                : "fetch";
    const arg = String(body?.arg ?? defaultTestArg(kind));
    const res = await deps.testEngine(engineId, kind, arg, c.req.raw.signal, keyId);
    return c.json(res);
  });

  app.post("/api/keys/:engineId/balance", async (c) => {
    const engineId = c.req.param("engineId");
    const body: any = await c.req.json().catch(() => ({}));
    const adapter = deps.adapters.find((a) => a.meta.id === engineId);
    if (!adapter) return c.json({ error: "未知平台" }, 404);
    if (!adapter.checkKeyBalance) return c.json({ error: `${adapter.meta.label} 暂不支持余额查询` }, 400);

    const next = cloneConfig(deps.getConfig());
    const eng = next.engines.find((e) => e.id === engineId);
    if (!eng?.keys?.length) return c.json({ ok: true, results: [] });

    const targets = body?.keyId ? eng.keys.filter((k) => k.id === body.keyId) : eng.keys.filter((k) => k.enabled);
    const results = await Promise.all(
      targets.map(async (entry) => {
        const balance = await adapter.checkKeyBalance!(entry, { extra: eng.extra, signal: c.req.raw.signal });
        entry.balance = balance;
        return { keyId: entry.id, balance };
      }),
    );
    deps.saveConfig(next);
    return c.json({ ok: true, results });
  });

  app.post("/api/balance/refresh", async (c) => {
    const next = cloneConfig(deps.getConfig());
    const summary: Record<string, number> = {};
    for (const adapter of deps.adapters) {
      if (!adapter.checkKeyBalance) continue;
      const eng = next.engines.find((e) => e.id === adapter.meta.id);
      if (!eng?.keys?.length) continue;
      // Auto-refresh free balance endpoints (skip Jina/Exa/Parallel whose probes consume a call).
      if (["jina", "exa", "parallel"].includes(adapter.meta.id)) continue;
      const targets = eng.keys.filter((k) => k.enabled);
      await Promise.all(
        targets.map(async (entry) => {
          entry.balance = await adapter.checkKeyBalance!(entry, { extra: eng.extra, signal: c.req.raw.signal });
        }),
      );
      summary[adapter.meta.id] = targets.length;
    }
    deps.saveConfig(next);
    return c.json({ ok: true, refreshed: summary });
  });

  // --- Legacy full-config endpoints (kept for backward compatibility) ---
  app.get("/api/config", (c) => c.json(publicConfig(deps.getConfig(), deps.adapters)));

  app.put("/api/config", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    if (!body || !Array.isArray(body.engines)) return c.json({ error: "engines[] required" }, 400);

    const cfg = deps.getConfig();
    const known = new Map(deps.adapters.map((a) => [a.meta.id, a] as const));

    const merged: EngineConfig[] = body.engines
      .filter((e: any) => known.has(e?.id))
      .map((e: any): EngineConfig => {
        const prev = cfg.engines.find((x) => x.id === e.id);
        const enabled = typeof e.enabled === "boolean" ? e.enabled : prev?.enabled ?? true;
        const next: EngineConfig = {
          id: e.id,
          enabled,
          searchEnabled:
            typeof e.searchEnabled === "boolean" ? e.searchEnabled : prev?.searchEnabled ?? enabled,
          fetchEnabled:
            typeof e.fetchEnabled === "boolean" ? e.fetchEnabled : prev?.fetchEnabled ?? enabled,
          serpEnabled: typeof e.serpEnabled === "boolean" ? e.serpEnabled : prev?.serpEnabled,
          mapsEnabled: typeof e.mapsEnabled === "boolean" ? e.mapsEnabled : prev?.mapsEnabled,
          aiEnabled: typeof e.aiEnabled === "boolean" ? e.aiEnabled : prev?.aiEnabled,
          emailEnabled: typeof e.emailEnabled === "boolean" ? e.emailEnabled : prev?.emailEnabled,
          browseEnabled: typeof e.browseEnabled === "boolean" ? e.browseEnabled : prev?.browseEnabled,
          apiKey:
            e.apiKey === null
              ? undefined
              : typeof e.apiKey === "string" && e.apiKey.trim()
                ? e.apiKey.trim()
                : prev?.apiKey,
          keys: e.apiKey === null ? [] : typeof e.apiKey === "string" && e.apiKey.trim() ? undefined : prev?.keys,
        };
        const meta = known.get(e.id)!.meta;
        if (meta.extraFields?.length) {
          const extra: Record<string, string> = { ...(prev?.extra ?? {}) };
          for (const f of meta.extraFields) {
            const v = e.extra?.[f.key];
            if (v === null) delete extra[f.key];
            else if (typeof v === "string" && v.trim()) extra[f.key] = v.trim();
          }
          if (Object.keys(extra).length > 0) next.extra = extra;
        }
        syncEngineKeys(next);
        if (meta.keyless === "no" && !(next.keys ?? []).some((k) => k.enabled)) next.enabled = false;
        return next;
      });
    for (const a of deps.adapters) {
      if (!merged.some((m) => m.id === a.meta.id)) {
        const prev = cfg.engines.find((x) => x.id === a.meta.id);
        merged.push(prev ?? syncEngineKeys({ id: a.meta.id, enabled: a.meta.defaultEnabled ?? a.meta.keyless === "ip" }));
      }
    }

    const fetchCapable = new Set(
      deps.adapters.filter((a) => a.meta.capabilities.includes("fetch")).map((a) => a.meta.id),
    );
    const fo: string[] = Array.isArray(body.fetchOrder)
      ? body.fetchOrder.filter((id: unknown) => typeof id === "string" && fetchCapable.has(id as string))
      : [];
    for (const id of cfg.fetchOrder) {
      if (!fo.includes(id)) fo.push(id);
    }

    const settings = { ...cfg.settings };
    if (typeof body.settings?.port === "number" && body.settings.port >= 1024 && body.settings.port <= 65535) {
      settings.port = body.settings.port;
    }
    if (body.settings?.routingMode === "priority" || body.settings?.routingMode === "round-robin") {
      settings.routingMode = body.settings.routingMode;
    }
    if (typeof body.settings?.strictFreeMode === "boolean") settings.strictFreeMode = body.settings.strictFreeMode;
    if (body.settings && Object.hasOwn(body.settings, "defaultNumResults")) {
      const value = body.settings.defaultNumResults;
      if (value !== null && !(Number.isInteger(value) && value >= 1 && value <= 20))
        return c.json({ error: "defaultNumResults must be null or an integer from 1 to 20" }, 400);
      settings.defaultNumResults = value;
    }
    if (
      Number.isInteger(body.settings?.requestTimeoutMs) &&
      body.settings.requestTimeoutMs >= 1000 &&
      body.settings.requestTimeoutMs <= 300_000
    ) {
      settings.requestTimeoutMs = body.settings.requestTimeoutMs;
    }
    for (const field of ["dailyLimits", "monthlyLimits"] as const) {
      const limits = body.settings?.[field];
      if (limits && typeof limits === "object" && !Array.isArray(limits)) {
        settings[field] = Object.fromEntries(
          Object.entries(limits).filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v >= 0),
        ) as Record<string, number>;
      }
    }
    if (body.settings?.token === null) settings.token = "";
    else if (typeof body.settings?.token === "string") settings.token = body.settings.token.trim();

    const requiresRestart = settings.token !== cfg.settings.token || settings.port !== cfg.settings.port;
    deps.saveConfig({
      version: 1,
      engines: merged,
      fetchOrder: [...new Set(fo)],
      serpOrder: cfg.serpOrder,
      mapsOrder: cfg.mapsOrder,
      aiOrder: cfg.aiOrder,
      emailOrder: cfg.emailOrder,
      browseOrder: cfg.browseOrder,
      ...(cfg.aiPlatformOrder ? { aiPlatformOrder: cfg.aiPlatformOrder } : {}),
      ...(cfg.proxyPools ? { proxyPools: cfg.proxyPools } : {}),
      ...(cfg.proxy ? { proxy: cfg.proxy } : {}),
      settings,
    });
    return c.json({ ok: true, requiresRestart, config: publicConfig(deps.getConfig(), deps.adapters) });
  });

  app.get("/api/status", async (c) =>
    c.json({
      version: VERSION,
      month: deps.month(),
      configPath: deps.configPath,
      engines: await deps.status(),
      cooldowns: deps.router.cooldowns(),
    }),
  );

  app.get("/api/history", (c) => {
    const n = Number(c.req.query("limit") ?? 50);
    const limit = Number.isFinite(n) && n > 0 ? n : 50;
    return c.json({ entries: deps.historyList(limit) });
  });

  app.get("/api/monitor", (c) => {
    if (!deps.monitor) return c.json({ error: "monitor unavailable" }, 404);
    const range = ["24h", "7d", "30d"].includes(c.req.query("range") ?? "") ? c.req.query("range")! : "24h";
    const tz = Number(c.req.query("tz") ?? 0);
    return c.json(deps.monitor(range, Number.isFinite(tz) && Math.abs(tz) <= 840 ? tz : 0) as object);
  });

  app.delete("/api/history", (c) => {
    deps.historyClear();
    return c.json({ ok: true });
  });

  app.post("/api/test", async (c) => {
    const body: any = await c.req.json().catch(() => null);
    const id = body?.id;
    const kind: Capability = ["fetch", "serp", "maps", "ai", "email", "browse"].includes(body?.kind) ? body.kind : "search";
    if (typeof id !== "string" || !deps.adapters.some((a) => a.meta.id === id)) {
      return c.json({ error: "未知引擎" }, 400);
    }
    const arg = String(body?.arg ?? defaultTestArg(kind));
    return c.json(await deps.testEngine(id, kind, arg, c.req.raw.signal, typeof body?.keyId === "string" ? body.keyId : undefined));
  });

  return app;
}
