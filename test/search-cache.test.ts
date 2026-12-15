import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchRouter, RouterError } from '../src/router.js';
import { UsageStore } from '../src/usage.js';
import type { EngineAdapter } from '../src/types.js';

function setup(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'sr-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const usage = new UsageStore(dir);
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const adapter: EngineAdapter = {
    meta: { id: 'a', label: 'a', homepage: '', signupUrl: '', keyless: 'no', capabilities: ['search', 'fetch'], monthlyFree: 100, quotaEndpoint: false },
    search: async (_i, ctx) => { calls++; await Promise.race([gate, new Promise((_, rej) => ctx.signal?.addEventListener('abort', () => rej(ctx.signal!.reason)))]); return { items: [{ title: 't', url: 'https://x.test', snippet: 's' }] } as any; },
    fetchUrl: async () => { calls++; await gate; return 'page'; },
  } as any;
  const cfg: any = { version: 1, engines: [{ id: 'a', enabled: true, apiKey: 'fake' }], fetchOrder: ['a'],
    settings: { port: 6277, token: '', monthlyLimits: {}, strictFreeMode: false, searchTimeoutSec: 5, fetchTimeoutSec: 5 } };
  const router = new SearchRouter({ getConfig: () => cfg, usage, adapters: [adapter] });
  return { router, calls: () => calls, release };
}

test('search TTL cache is off by default and works when enabled; fetch never cached', async t => {
  const { router, calls, release } = setup(t);
  release();
  delete process.env.S2A_SEARCH_CACHE_TTL;
  await router.search({ query: 'q' }); await router.search({ query: 'q' });
  assert.equal(calls(), 2);
  process.env.S2A_SEARCH_CACHE_TTL = '60';
  t.after(() => { delete process.env.S2A_SEARCH_CACHE_TTL; });
  const a = await router.search({ query: 'z' });
  const b = await router.search({ query: 'z' });
  const c = await router.search({ query: 'y' });
  assert.equal(calls(), 4);
  assert.equal(a.cached, undefined);
  assert.equal(b.cached, true);
  assert.equal(c.cached, undefined);
  await router.fetchUrl({ url: 'https://x.test' }); await router.fetchUrl({ url: 'https://x.test' });
  assert.equal(calls(), 6);
});
