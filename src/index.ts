#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigStore, configDir, syncEngineKeys, type PolyConfig } from "./config.js";
import { initSearloState } from "./engines/searlo-state.js";
import {
  ADAPTERS,
  SEARCH_ORDER,
  FETCH_ORDER,
  SERP_ORDER,
  DEFAULT_ENABLED,
  DEFAULT_SEARCH_ENABLED,
  DEFAULT_FETCH_ENABLED,
  DEFAULT_SERP_ENABLED,
  DEFAULT_MAPS_ENABLED,
  DEFAULT_AI_ENABLED,
  DEFAULT_EMAIL_ENABLED,
  DEFAULT_BROWSE_ENABLED,
  MAPS_ORDER,
  AI_ORDER,
  EMAIL_ORDER,
  BROWSE_ORDER,
  KNOWN_IDS,
} from "./engines/index.js";
import { UsageStore } from "./usage.js";
import { HistoryStore } from "./history.js";
import { MetricsStore, type MonitorRange } from "./metrics.js";
import { SearchRouter, RouterError } from "./router.js";
import { buildStatus, clearRemoteQuotaCache } from "./status.js";
import { buildMcpServer } from "./mcp/server.js";
import { mountMcpHttp } from "./mcp/http.js";
import { buildWebApp } from "./web/app.js";
import type { Capability, TestResult } from "./types.js";
import { VERSION } from "./version.js";
import { mountSecurity } from "./web/security.js";
import { ProxyStore } from "./proxy/store.js";
import { ProxyService } from "./proxy/service.js";
import { mountProxyRoutes } from "./proxy/routes.js";
import { startRelay } from "./proxy/relay.js";
import { PROXY_DEFAULTS } from "./proxy/config.js";

function findFreePort(start: number, host: string, tries = 20): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = (port: number) => {
      if (port > start + tries) {
        reject(new Error(`No free port found starting at ${start}`));
        return;
      }
      const srv = createServer();
      srv.unref();
      srv.on("error", () => attempt(port + 1));
      srv.listen(port, host, () => {
        srv.close(() => resolve(port));
      });
    };
    attempt(start);
  });
}

function openBrowser(url: string): void {
  try {
    const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => console.error("[search2api] Could not open browser automatically."));
    child.unref();
  } catch {
    console.error("[search2api] Could not open browser automatically.");
  }
}

/**
 * Optionally bootstrap empty engine keys from an existing ~/.config/web-research.env file
 * (only fills missing keys, never overwrites edits saved in the Dashboard).
 */
function seedFromEnvFile(cfg: PolyConfig, envFile: string | undefined): boolean {
  if (!envFile || !fs.existsSync(envFile)) return false;
  const env: Record<string, string> = {};
  for (const rawLine of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const idx = line.indexOf("=");
    env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  let dirty = false;
  const setEngine = (id: string, key?: string, extra?: Record<string, string>) => {
    const eng = cfg.engines.find((e) => e.id === id);
    if (!eng) return;
    if (extra) {
      eng.extra = { ...(eng.extra ?? {}) };
      for (const [k, v] of Object.entries(extra)) {
        if (v && !eng.extra[k]) {
          eng.extra[k] = v;
          dirty = true;
        }
      }
      if (Object.keys(eng.extra).length === 0) delete eng.extra;
    }
    if (key && !(eng.keys?.length) && !eng.apiKey) {
      eng.apiKey = key;
      eng.enabled = true;
      syncEngineKeys(eng);
      dirty = true;
    }
  };
  if (env.KEENABLE_API_KEY) setEngine("keenable", env.KEENABLE_API_KEY);
  if (env.TAVILY_API_KEY) {
    setEngine("tavily", env.TAVILY_API_KEY, {
      ...(env.TAVILY_API_URL ? { baseUrl: env.TAVILY_API_URL } : {}),
      extractDepth: "advanced",
    });
  }
  if (env.JINA_API_KEY) setEngine("jina", env.JINA_API_KEY);
  if (env.SERPER_API_KEY) setEngine("serper", env.SERPER_API_KEY);
  if (env.PARALLEL_API_KEY) setEngine("parallel", env.PARALLEL_API_KEY);
  if (env.FIRECRAWL_API_KEY) setEngine("firecrawl", env.FIRECRAWL_API_KEY);
  if (env.APIFY_API_KEY) setEngine("apify", env.APIFY_API_KEY);
  if (env.SERPAPI_API_KEY) setEngine("serpapi", env.SERPAPI_API_KEY);
  return dirty;
}

async function main(): Promise<void> {
  const args = parseArgs({
    options: {
      http: { type: "boolean", default: false },
      port: { type: "string" },
      host: { type: "string" },
      "public-origin": { type: "string" },
      token: { type: "string" },
      open: { type: "boolean", default: false },
      "no-dashboard": { type: "boolean", default: false },
    },
  }).values;

  const store = new ConfigStore();
  const defaults = {
    knownIds: KNOWN_IDS,
    searchOrder: SEARCH_ORDER,
    fetchOrder: FETCH_ORDER,
    serpOrder: SERP_ORDER,
    mapsOrder: MAPS_ORDER,
    aiOrder: AI_ORDER,
    emailOrder: EMAIL_ORDER,
    browseOrder: BROWSE_ORDER,
    defaultEnabled: DEFAULT_ENABLED,
    defaultSearchEnabled: DEFAULT_SEARCH_ENABLED,
    defaultFetchEnabled: DEFAULT_FETCH_ENABLED,
    defaultSerpEnabled: DEFAULT_SERP_ENABLED,
    defaultMapsEnabled: DEFAULT_MAPS_ENABLED,
    defaultAiEnabled: DEFAULT_AI_ENABLED,
    defaultEmailEnabled: DEFAULT_EMAIL_ENABLED,
    defaultBrowseEnabled: DEFAULT_BROWSE_ENABLED,
    requiredKeyIds: ADAPTERS.filter((a) => a.meta.keyless === "no").map((a) => a.meta.id),
  };
  let cfg = store.load(defaults);
  if (seedFromEnvFile(cfg, process.env.SEARCH2API_SEED_ENV ?? process.env.WEB_RESEARCH_SEED_ENV)) {
    store.save(cfg);
  }
  const getConfig = () => (cfg = store.load(defaults));
  initSearloState(path.join(configDir(), "searlo-state.json"));
  const usage = new UsageStore(configDir());
  const history = new HistoryStore(path.join(configDir(), "history.json"));
  const metrics = new MetricsStore(path.join(configDir(), "metrics.json"), path.join(configDir(), "history.json"));
  const recorder = { record: (e: Parameters<HistoryStore["record"]>[0]) => { history.record(e); metrics.record(e); } };
  const router = new SearchRouter({ getConfig, usage, adapters: ADAPTERS, history: recorder });

  const proxyStore = new ProxyStore(configDir());
  const flushProxy = () => proxyStore.flush();
  process.on("exit", flushProxy);
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => {
      flushProxy();
      process.exit(0);
    });
  }

  const month = () => usage.monthKey();
  const status = () => buildStatus(getConfig(), usage, ADAPTERS);
  const saveConfig = (next: PolyConfig): void => {
    store.save(next);
    cfg = next;
    clearRemoteQuotaCache();
  };

  const proxy = new ProxyService({ getConfig, saveConfig: (next) => saveConfig(next), store: proxyStore });
  const relayState: { listening: boolean; host?: string; port?: number; error?: string } = { listening: false };
  /** Start the relay once there is a pool (or relayEnabled:true); called at boot and after pools are added. */
  let relayStarting: Promise<void> | null = null;
  const ensureRelay = (): Promise<void> => {
    if (relayState.listening || relayStarting) return relayStarting ?? Promise.resolve();
    const current = getConfig();
    const pc = current.proxy ?? {};
    if (!(pc.relayEnabled === true || (pc.relayEnabled !== false && (current.proxyPools?.length ?? 0) > 0))) return Promise.resolve();
    const relayHost = pc.relayHost ?? PROXY_DEFAULTS.relayHost;
    const relayPort = pc.relayPort ?? PROXY_DEFAULTS.relayPort;
    relayStarting = startRelay(proxy, { host: relayHost, port: relayPort })
      .then(() => {
        Object.assign(relayState, { listening: true, host: relayHost, port: relayPort, error: undefined });
        console.error(`[search2api] Proxy relay (HTTP + SOCKS5) listening on ${relayHost}:${relayPort}`);
      })
      .catch((err: Error) => {
        Object.assign(relayState, { listening: false, host: relayHost, port: relayPort, error: err.message });
        console.error(`[search2api] Proxy relay failed to start on ${relayHost}:${relayPort}: ${err.message}`);
      })
      .finally(() => {
        relayStarting = null;
      });
    return relayStarting;
  };

  const testEngine = async (id: string, kind: Capability, arg: string, signal?: AbortSignal, keyId?: string): Promise<TestResult> => {
    const adapter = ADAPTERS.find((a) => a.meta.id === id);
    if (!adapter) return { ok: false, ms: 0, error: "未知引擎" };
    if (kind === "search" && !adapter.search) return { ok: false, ms: 0, error: "该引擎不支持 Search" };
    if (kind === "fetch" && !adapter.fetchUrl) return { ok: false, ms: 0, error: "该引擎不支持 Fetch" };
    if (kind === "serp" && !adapter.serp) return { ok: false, ms: 0, error: "该引擎不支持 SERP" };
    if (kind === "maps" && !adapter.maps) return { ok: false, ms: 0, error: "该引擎不支持 Maps" };
    if (kind === "ai" && !adapter.aiAnswer) return { ok: false, ms: 0, error: "该引擎不支持 AI 答案" };
    if (kind === "email" && !adapter.verifyEmail) return { ok: false, ms: 0, error: "该引擎不支持邮箱验证" };
    if (kind === "browse" && !adapter.browse) return { ok: false, ms: 0, error: "该引擎不支持 Browse" };
    const start = Date.now();
    try {
      if (kind === "maps") {
        const out = await router.maps({ query: arg || "coffee", ll: "@37.3382,-121.8863,13z", num: 5 }, { onlyEngine: id, onlyKeyId: keyId, signal });
        return {
          ok: true,
          ms: Date.now() - start,
          count: out.places.length,
          preview: out.places.slice(0, 5).map((p) => `#${p.position} ${p.title}${p.rating ? ` ★${p.rating}` : ""} — ${p.address ?? ""}`).join("\n"),
        };
      }
      if (kind === "ai") {
        // arg may be "platform:prompt"; default Gemini (cheapest AI answer).
        const m = /^(chatgpt|copilot|gemini|perplexity|google_ai_mode):(.*)$/i.exec(arg || "");
        const platform = m ? m[1].toLowerCase() : adapter.meta.aiPlatforms?.includes("gemini") ? "gemini" : adapter.meta.aiPlatforms?.[0] ?? "chatgpt";
        const out = await router.aiAnswer({ query: (m ? m[2] : arg).trim() || "What is the capital of France?", platform }, { onlyEngine: id, onlyKeyId: keyId, signal });
        return { ok: true, ms: Date.now() - start, chars: out.answerMarkdown.length, count: out.citations.length, preview: `[${out.platform}] ${out.answerMarkdown.slice(0, 400)}` };
      }
      if (kind === "email") {
        const out = await router.verifyEmail({ email: arg || "support@github.com" }, { onlyEngine: id, onlyKeyId: keyId, signal });
        return { ok: true, ms: Date.now() - start, count: 1, preview: `${out.email}: ${out.status}${out.score != null ? ` (score ${out.score})` : ""}${out.reason ? ` — ${out.reason}` : ""}` };
      }
      if (kind === "browse") {
        const out = await router.browse({ url: arg || "https://example.com", format: "markdown", maxChars: 2000 }, { onlyEngine: id, onlyKeyId: keyId, signal });
        return { ok: true, ms: Date.now() - start, chars: out.contentChars, count: out.linksCount, preview: `${out.statusCode ?? ""} ${out.title ?? ""} — ${out.finalUrl ?? out.url}\n${out.content.slice(0, 400)}` };
      }
      if (kind === "search") {
        const out = await router.search({ query: arg || "Python 3.13 release notes", numResults: 3 }, { onlyEngine: id, onlyKeyId: keyId, signal });
        return {
          ok: true,
          ms: Date.now() - start,
          count: out.items.length,
          preview: out.items.slice(0, 3).map((item) => `${item.title} — ${item.url}`).join("\n"),
        };
      }
      if (kind === "serp") {
        const out = await router.serp({ query: arg || "Python 3.13 release notes", gl: "us", hl: "en", num: 5 }, { onlyEngine: id, onlyKeyId: keyId, signal });
        return {
          ok: true,
          ms: Date.now() - start,
          count: out.organic.length,
          preview: out.organic.slice(0, 5).map((item) => `#${item.position} ${item.title} — ${item.url}`).join("\n"),
        };
      }
      const out = await router.fetchUrl({ url: arg || "https://example.com" }, { onlyEngine: id, onlyKeyId: keyId, signal });
      return { ok: true, ms: Date.now() - start, chars: out.markdown.length, preview: out.markdown.slice(0, 400) };
    } catch (err) {
      const detail = err instanceof RouterError ? err.attempts.map((a) => a.error).filter(Boolean).join("; ") : "";
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, ms: Date.now() - start, error: detail || message };
    }
  };

  const token = args.token ?? process.env.SEARCH2API_TOKEN ?? process.env.SEARCH_ROTATION_TOKEN ?? cfg.settings.token;
  const clientToken = process.env.SEARCH2API_CLIENT_TOKEN;
  const host = args.host ?? "127.0.0.1";
  const dashboardEnabled = !args["no-dashboard"];
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(host);
  if (!loopback && !token) throw new Error("Remote bind requires --token or SEARCH2API_TOKEN");
  const httpNeeded = dashboardEnabled || args.http;
  const wantedPort = args.port !== undefined ? Number(args.port) : cfg.settings.port;
  const basePort =
    Number.isInteger(wantedPort) && wantedPort >= 1024 && wantedPort <= 65535
      ? wantedPort
      : cfg.settings.port;
  const port = httpNeeded ? await findFreePort(basePort, host) : 0;

  const browserHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const localOrigin = `http://${browserHost.includes(":") ? `[${browserHost}]` : browserHost}:${port}`;
  const publicOrigin = args["public-origin"] ? new URL(args["public-origin"]) : new URL(localOrigin);
  if (
    !["http:", "https:"].includes(publicOrigin.protocol) ||
    publicOrigin.username ||
    publicOrigin.password ||
    publicOrigin.search ||
    publicOrigin.hash ||
    publicOrigin.pathname !== "/"
  ) {
    throw new Error("--public-origin must be an HTTP(S) origin without path, credentials, or query");
  }
  const origin = publicOrigin.origin;
  const additionalOrigins = [
    localOrigin,
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
  ];
  const dashboardUrl = (): string | null => (dashboardEnabled ? `${origin}/` : null);
  const app = new Hono();
  const security = mountSecurity(app, { token, clientToken, origin, additionalOrigins, dashboardEnabled });
  const mcpDeps = {
    router,
    status,
    month,
    dashboardUrl,
    getConfig,
    saveConfig,
    proxy,
    tools: process.env.SEARCH2API_MCP_TOOLS?.split(",").map((name) => name.trim()).filter(Boolean),
    openDashboard: () => {
      if (dashboardEnabled) openBrowser(security.browserUrl());
    },
  };

  app.route(
    "/",
    buildWebApp({
      configPath: store.file,
      getConfig,
      saveConfig,
      adapters: ADAPTERS,
      router,
      status,
      month,
      testEngine,
      historyList: (limit) => history.list(limit),
      historyClear: () => history.clear(),
      monitor: (range, tz) => metrics.summary(range as MonitorRange, tz),
    }),
  );
  mountProxyRoutes(app, { service: proxy, getConfig, saveConfig, relayStatus: () => relayState, ensureRelay: args.http ? ensureRelay : undefined });
  mountMcpHttp(app, mcpDeps, security);

  if (httpNeeded) {
    const srv = serve({ fetch: app.fetch, port, hostname: host });
    srv.on("error", (err: NodeJS.ErrnoException) => {
      console.error(`[search2api] fatal: HTTP server on ${host}:${port} failed (${err.code ?? err.message})`);
      process.exit(1);
    });
    if (dashboardEnabled) console.error(`[search2api] Dashboard: ${dashboardUrl()}`);
  }

  if (args.http) await ensureRelay();

  if (args.http) {
    console.error(
      `[search2api] v${VERSION} — REST: http://${host}:${port}/api/v1/{search,fetch,serp,maps,ai,email/verify,browse} | MCP: http://${host}:${port}/mcp` +
        (token ? " (Bearer token required)" : ""),
    );
  } else {
    const exit = () => process.exit(0);
    process.stdin.on("end", exit);
    process.stdin.on("close", exit);
    process.stdin.on("error", exit);
    const mcp = buildMcpServer(mcpDeps);
    await mcp.connect(new StdioServerTransport());
    console.error(
      `[search2api] v${VERSION} — MCP stdio active.` +
        (dashboardEnabled ? ` Dashboard: ${dashboardUrl()}` : ""),
    );
  }

  if (args.open && dashboardEnabled) mcpDeps.openDashboard();
}

main().catch((err: unknown) => {
  console.error(`[search2api] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
