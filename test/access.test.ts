import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { mountSecurity } from "../src/web/security.js";
import { mountMcpHttp } from "../src/mcp/http.js";
import { buildMcpServer, type McpDeps } from "../src/mcp/server.js";

const origin = "http://search.test:6277";

function app() {
  const server = new Hono();
  mountSecurity(server, { token: "admin-token", clientToken: "client-token", origin });
  server.all("*", (c) => c.text("ok"));
  return (path: string, token?: string, method = "GET") =>
    server.request(`${origin}${path}`, {
      method,
      headers: {
        host: "search.test:6277",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
}

test("the client token reaches only MCP and the search API", async () => {
  const request = app();
  for (const path of ["/mcp", "/api/v1/search", "/api/v1/fetch"]) assert.equal((await request(path, "client-token", "POST")).status, 200, path);
  for (const path of ["/api/config", "/api/status", "/api/history", "/api/v1/proxy/stats"]) {
    assert.equal((await request(path, "client-token")).status, 401, path);
    assert.equal((await request(path, "admin-token")).status, 200, path);
  }
});

test("requests without a valid token are refused", async () => {
  const request = app();
  assert.equal((await request("/mcp", undefined, "POST")).status, 401);
  assert.equal((await request("/mcp", "wrong", "POST")).status, 401);
  assert.equal((await request("/api/v1/search", "", "POST")).status, 401);
});

test("only the configured MCP tools are offered", () => {
  const names = (tools?: string[], clientOnly = false) => Object.keys((buildMcpServer({ tools, clientOnly, proxy: {} } as unknown as McpDeps) as unknown as { _registeredTools: object })._registeredTools);
  assert.deepEqual(names(["search_web", "fetch_url"]).sort(), ["fetch_url", "search_web"]);
  for (const tool of ["update_engine_config", "open_dashboard", "get_proxy", "report_proxy"]) {
    assert.ok(names().includes(tool), tool);
    assert.ok(!names([], true).includes(tool), tool);
    assert.ok(!names([tool], true).includes(tool), tool);
  }
  assert.ok(names([], true).includes("search_web"));
});

test("the MCP endpoint hides the admin tools from the client token", async () => {
  const server = new Hono();
  mountMcpHttp(server, {} as McpDeps, mountSecurity(server, { token: "admin-token", clientToken: "client-token", origin }));
  const tools = async (token: string) => {
    const response = await server.request(`${origin}/mcp`, {
      method: "POST",
      headers: { host: "search.test:6277", authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    return ((await response.json()) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
  };
  assert.ok((await tools("admin-token")).includes("update_engine_config"));
  const offered = await tools("client-token");
  assert.ok(offered.includes("search_web"));
  assert.ok(!offered.includes("update_engine_config") && !offered.includes("open_dashboard"));
});

test("Parallel uses the configured region and never the US keyless server", async () => {
  process.env.PARALLEL_BASE_URL = "https://eu.parallel.ai/";
  const { PARALLEL } = await import("../src/engines/parallel.js");
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return Response.json({ results: [{ title: "Hit", url: "https://example.com", excerpts: ["text"] }] });
  }) as typeof fetch;
  try {
    const keyed = await PARALLEL.search!({ query: "x" }, { apiKey: "key" } as never);
    assert.equal(keyed.items[0].title, "Hit");
    await assert.rejects(PARALLEL.search!({ query: "x" }, {} as never), /no|未配置/);
    assert.deepEqual(urls, ["https://eu.parallel.ai/v1/search"]);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.PARALLEL_BASE_URL;
  }
});
