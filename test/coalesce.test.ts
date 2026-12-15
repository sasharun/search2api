import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchRouter, RouterError } from '../src/router.js';
import { UsageStore } from '../src/usage.js';
import type { EngineAdapter } from '../src/types.js';

function setup(t: any) {
  const dir = mkdtempSync(join(tmpdir(), 'sr-coalesce-'));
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

test('identical concurrent searches share one upstream call', async t => {
  const { router, calls, release } = setup(t);
  const p = [router.search({ query: 'same' }), router.search({ query: 'same' }), router.search({ query: 'other' })];
  await new Promise(r => setImmediate(r));
  release();
  const [a, b, c] = await Promise.all(p);
  assert.equal(calls(), 2);
  assert.equal(a.coalesced, undefined);
  assert.equal(b.coalesced, true);
  assert.equal(c.coalesced, undefined);
  assert.deepEqual(a.items, b.items);
});

test('sequential identical searches are not cached', async t => {
  const { router, calls, release } = setup(t);
  release();
  await router.search({ query: 'q' });
  await router.search({ query: 'q' });
  assert.equal(calls(), 2);
});

test('one waiter cancelling does not cancel the others; last one cancels upstream', async t => {
  const { router, calls, release } = setup(t);
  const c1 = new AbortController();
  const p1 = router.search({ query: 'q' }, { signal: c1.signal });
  const p2 = router.search({ query: 'q' });
  await new Promise(r => setImmediate(r));
  c1.abort();
  await assert.rejects(p1, (e: any) => e instanceof RouterError && e.code === 'TIMEOUT');
  release();
  const r2 = await p2;
  assert.equal(r2.items.length, 1);
  assert.equal(calls(), 1);
});

test('sole caller cancelling aborts the upstream call', async t => {
  const { router } = setup(t);
  const c = new AbortController();
  const p = router.search({ query: 'solo' }, { signal: c.signal });
  await new Promise(r => setImmediate(r));
  c.abort();
  await assert.rejects(p, (e: any) => e instanceof RouterError && e.code === 'TIMEOUT');
});

test('diagnostic onlyEngine calls are never shared', async t => {
  const { router, calls, release } = setup(t);
  const p = [router.search({ query: 'd' }, { onlyEngine: 'a' }), router.search({ query: 'd' }, { onlyEngine: 'a' })];
  await new Promise(r => setImmediate(r));
  release();
  await Promise.all(p);
  assert.equal(calls(), 2);
});
