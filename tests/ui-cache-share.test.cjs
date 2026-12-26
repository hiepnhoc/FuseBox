'use strict';

// The share of the input that came from the providers' prompt caches, on the whole Usage
// page (tests/support/dashboard.cjs): for each model and client, in each language.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('./support/dashboard.cjs');

const row = (id, provider, cost, calls, input, cacheRead, cache) => ({
  id, provider, accounts: 1, observations: calls, estimated_cost_nanos: cost * 1e9, known_cost_nanos: cost * 1e9, unpriced: 0, partial: 0, missing_usage: 0, models: [],
  tokens: { input, output: 4000, cache_read: cacheRead, cache_write: 0 }, ...(cache ? { cache } : {}),
});
// As GET /api/usage/dashboard answers (src/usage/store/dashboard.rs): Kiro says nothing
// about a cache, so its row has no `cache`, and the laptop's leaves Kiro's tokens out.
const summary = () => ({
  range: { start: '2026-12-20', end: '2026-12-27', timezone: 'UTC' }, pricing: { version: 'test' }, facets: { models: [], providers: [], accounts: [], clients: [{ id: 'laptop', label: 'Laptop' }] },
  combined: {
    totals: { observations: 60, estimated_cost_nanos: 6e9, unpriced: 0, partial: 0, tokens: { input: 71000, output: 12000, cache_read: 29000, cache_write: 0 }, cache: { read: 29000, input: 50000 } },
    trend: [], trends: { provider: [], model: [] }, summarized_before_ms: null, proxy_first_event_at_ms: null, stack: 'provider',
    breakdowns: {
      model: [row('gpt-6-luna', 'openai', 3, 30, 1000, 29000, { read: 29000, input: 30000 }), row('gpt-6-astra', 'openai', 2, 10, 20000, 0, { read: 0, input: 20000 }), row('claude-sonnet-5-6', 'kiro', 1, 20, 50000, 0)],
      provider: [], account: [], client: [row('laptop', 'kiro', 6, 60, 71000, 29000, { read: 29000, input: 50000 })],
    },
  },
});
const server = { 'GET /usage/dashboard': summary, 'GET /usage/entrypoints': () => ({ breakdown: [], trend: [] }), 'GET /usage/speed': () => ({ breakdown: [], trend: [] }) };

test('each model and client shows its share, and Kiro shows none rather than 0%', async () => {
  const page = await open('#/usage', { server });
  const model = (name) => page.all('#usage-results .u-bd-row').find((el) => el.textContent.includes(name)).textContent;
  assert.match(model('gpt-6-luna'), /97%/);
  assert.match(model('gpt-6-astra'), /0%/);
  assert.match(model('claude-sonnet-5-6'), /—/);
  assert.match(page.text('.u-tc-row'), /58%/, 'the laptop: 29,000 of the 50,000 tokens that could tell');
  assert.match(page.text('.u-stats'), /58%\s*From cache/);
  assert.equal(page.document.markupErrors.length, 0);
});

test('a phone shows the share beside the calls, and says nothing for Kiro', async () => {
  const page = await open('#/usage', { server, phone: true });
  const model = (name) => page.all('.u-bd-item').find((el) => el.textContent.includes(name)).textContent;
  assert.match(model('gpt-6-luna'), /97% cached/);
  assert.doesNotMatch(model('claude-sonnet-5-6'), /cached/);
  assert.match(page.text('.u-tc-item'), /58% cached/);
});

for (const [language, heading, total, note] of [
  ['vi', 'TỪ CACHE', 'Lấy từ cache', '97% lấy từ cache'],
  ['zh', '来自缓存', '来自缓存', '97% 来自缓存'],
]) {
  test(`the share is translated: ${language}`, async () => {
    const page = await open('#/usage', { server, language });
    assert.ok(page.text('.u-bd-th').includes(heading), page.text('.u-bd-th'));
    assert.ok(page.text('.u-stats').includes(total), page.text('.u-stats'));
    const titles = page.all('.u-bd-row [title]').map((el) => el.getAttribute('title')).join('\n');
    assert.doesNotMatch(titles, /came from (the|its) cache/);
    const phone = await open('#/usage', { server, language, phone: true });
    assert.ok(phone.text('.u-breakdown').includes(note), phone.text('.u-breakdown'));
  });
}
