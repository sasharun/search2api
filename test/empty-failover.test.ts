import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchRouter } from '../src/router.js';
import { UsageStore } from '../src/usage.js';
import type { EngineAdapter } from '../src/types.js';

function mk(id: string, items: any[], calls: string[]): EngineAdapter {
  return {
    meta: { id, label: id, homepage: '', signupUrl: '', keyless: 'no', capabilities: ['search'], monthlyFree: 100, quotaEndpoint: false },
    search: async () => { calls.push(id); return { items } as any; },
  } as any;
}
function setup(t: any, a: any[], b: any[]) {
  const dir = mkdtempSync(join(tmpdir(), 'sr-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: string[] = [];
  const cfg: any = { version: 1, engines: [{ id: 'a', enabled: true, apiKey: 'fake' }, { id: 'b', enabled: true, apiKey: 'fake' }], searchOrder: ['a', 'b'],
    settings: { port: 6277, token: '', monthlyLimits: {}, strictFreeMode: false, searchTimeoutSec: 5 } };
  const router = new SearchRouter({ getConfig: () => cfg, usage: new UsageStore(dir), adapters: [mk('a', a, calls), mk('b', b, calls)] });
  return { router, calls };
}
const item = [{ title: 't', url: 'https://x.test', snippet: 's' }];

test('empty-result failover is off by default, on with S2A_EMPTY_FAILOVER=1', async t => {
  t.after(() => { delete process.env.S2A_EMPTY_FAILOVER; });
  delete process.env.S2A_EMPTY_FAILOVER;
  let s = setup(t, [], item);
  await s.router.search({ query: 'q' });
  assert.deepEqual(s.calls, ['a']);
  process.env.S2A_EMPTY_FAILOVER = '1';
  s = setup(t, [], item);
  const r: any = await s.router.search({ query: 'q' });
  assert.deepEqual(s.calls, ['a', 'b']);
  assert.equal(r.items.length, 1);
  s = setup(t, [], []);
  const e: any = await s.router.search({ query: 'q' });
  assert.deepEqual(s.calls, ['a', 'b']);
  assert.equal(e.items.length, 0);
});
