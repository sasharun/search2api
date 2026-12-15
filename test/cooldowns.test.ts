import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchRouter } from '../src/router.js';
import { UsageStore } from '../src/usage.js';
import { HttpError } from '../src/engines/base.js';

test('cooldowns() lists engines in cooldown after a 401', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sr-cd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const adapter: any = {
    meta: { id: 'a', label: 'a', homepage: '', signupUrl: '', keyless: 'no', capabilities: ['search'], monthlyFree: 100, quotaEndpoint: false },
    search: async () => { throw new HttpError(401, 'bad'); },
  };
  const cfg: any = { version: 1, engines: [{ id: 'a', enabled: true, apiKey: 'fake' }], fetchOrder: [],
    settings: { port: 6277, token: '', monthlyLimits: {}, strictFreeMode: false, searchTimeoutSec: 5, fetchTimeoutSec: 5 } };
  const router = new SearchRouter({ getConfig: () => cfg, usage: new UsageStore(dir), adapters: [adapter], now: () => now });
  assert.deepEqual(router.cooldowns(), []);
  await assert.rejects(router.search({ query: 'q' }));
  const cd = router.cooldowns();
  assert.equal(cd.length, 1);
  assert.equal(cd[0].engine, 'a');
  assert.equal(cd[0].retryInMs, 60000);
  now += 61000;
  assert.deepEqual(router.cooldowns(), []);
});
