import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseOfficialRows, parseScraperlinkRows, withRunSlot } from '../src/engines/apify.js';

test('apify scraperlink parser: orders pages, skips merged row, dedupes tracking variants, caps num', () => {
  const rows = [
    { page_number: 2, results: [{ url: 'https://b.com/x', title: 'B' }, { url: 'https://a.com/?srsltid=zz', title: 'A dup' }, { url: 'https://c.com', title: 'C' }] },
    { page_number: 'all', results: [{ url: 'https://z.com', title: 'merged' }] },
    { page_number: 1, results: [{ url: 'https://a.com/', title: 'A', description: ' d ', date: 'Jun 1' }] },
  ];
  const out = parseScraperlinkRows(rows, 3);
  assert.deepEqual(out.map((o) => o.url), ['https://a.com/', 'https://b.com/x', 'https://c.com']);
  assert.equal(out[0].position, 1);
  assert.equal(out[0].snippet, 'd');
  assert.equal(out[0].date, 'Jun 1');
  assert.equal(parseScraperlinkRows(rows, 2).length, 2);
});

test('apify official parser: reads organicResults across pages with dedupe', () => {
  const rows = [{ organicResults: [{ url: 'https://a.com', title: 'A' }] }, { organicResults: [{ url: 'http://www.a.com/', title: 'dup' }, { url: 'https://b.com', title: 'B' }] }];
  assert.deepEqual(parseOfficialRows(rows, 10).map((o) => o.url), ['https://a.com', 'https://b.com']);
});

test('apify withRunSlot caps concurrent runs per key', async () => {
  let active = 0, peak = 0;
  const job = () => withRunSlot('k', 2, async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 20)); active--; return 1; });
  const out = await Promise.all([job(), job(), job(), job(), job()]);
  assert.equal(out.length, 5);
  assert.equal(peak, 2);
});
