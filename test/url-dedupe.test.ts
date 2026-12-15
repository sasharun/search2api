import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrlKey, collectPaginatedSerp } from '../src/engines/base.js';

test('normalizeUrlKey merges tracking/www/scheme/slash/order variants', () => {
  const k = normalizeUrlKey('https://example.com/a?x=1&y=2');
  assert.equal(normalizeUrlKey('http://www.Example.com/a/?y=2&x=1&utm_source=z#frag'), k);
  assert.equal(normalizeUrlKey('https://example.com:443/a?fbclid=q&x=1&y=2'), k);
  assert.notEqual(normalizeUrlKey('https://example.com/a?x=2&y=2'), k);
  assert.notEqual(normalizeUrlKey('https://example.com/b?x=1&y=2'), k);
  assert.equal(normalizeUrlKey('not a url'), 'not a url');
});

test('collectPaginatedSerp dedupes URL variants across pages', async () => {
  const pages: Record<number, string[]> = {
    1: ['https://a.com/x', 'https://b.com/'],
    2: ['https://www.a.com/x/?utm_medium=e', 'https://c.com/'],
  };
  const r = await collectPaginatedSerp(3, 1, async p => ({ organic: pages[p].map(url => ({ title: 't', url })) }), { perPage: 2 });
  assert.deepEqual(r.organic.map(o => o.url), ['https://a.com/x', 'https://b.com/', 'https://c.com/']);
});
