'use strict';

// The share of the input that came from the providers' prompt caches, on Activity's cost
// page as a whole (tests/support/dashboard.cjs): in total, for each model and client, on
// a phone, and in each language.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('./support/dashboard.cjs');
const { TestEvent } = require('./support/dom.cjs');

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
const server = { 'GET /usage/status': { health: { state: 'healthy' }, imports: [], collectors: [] }, 'GET /usage/dashboard': summary, 'GET /usage/entrypoints': () => ({ breakdown: [], trend: [] }), 'GET /usage/speed': () => ({ breakdown: [], trend: [] }) };

// Opens one of the page's folded sections, as a click on its heading does in a browser.
async function unfold(page, id) {
  const fold = page.find(`[data-usage-fold="${id}"]`);
  assert.ok(fold, `the page has a ${id} section`);
  fold.open = true;
  fold.dispatchEvent(new TestEvent('toggle', { bubbles: false }));
  await page.settle();
  return `[data-usage-fold="${id}"]`;
}
const cells = (el) => el.children.map((c) => c.textContent.trim());

test('the total, each model and each client show their share, and Kiro shows none rather than 0%', async () => {
  const page = await open('#/activity', { server });
  assert.doesNotMatch(page.text('#usage-results'), /From cache/, 'the numbers behind the page stay folded');
  const tokens = await unfold(page, 'tokens');
  assert.match(page.text(`${tokens} .u-stats`), /58%\s*From cache/, '29,000 of the 50,000 tokens that could tell');
  const total = page.all(`${tokens} .u-stats > div`).find((el) => el.textContent.includes('From cache'));
  assert.equal(total.getAttribute('title'), '29,000 of 50,000 input tokens came from the cache');
  const heads = cells(page.find(`${tokens} .u-table thead tr`));
  const at = heads.indexOf('From cache');
  assert.equal(heads[at - 1], 'Tokens out');
  const model = (name) => page.all(`${tokens} .u-table tbody tr`).find((el) => el.textContent.includes(name)).children[at];
  assert.equal(model('gpt-6-luna').textContent, '97%');
  assert.equal(model('gpt-6-luna').getAttribute('title'), '29,000 of 30,000 input tokens came from the cache');
  assert.equal(model('gpt-6-astra').textContent, '0%');
  assert.equal(model('claude-sonnet-5-6').textContent, '—');
  assert.equal(model('claude-sonnet-5-6').getAttribute('title'), 'The provider does not say what came from its cache');
  // Split by client, the same column is about the clients.
  await page.click('[data-usage-act="dim"][data-value="client"]');
  assert.equal(page.all(`${tokens} .u-table tbody tr`).find((el) => el.textContent.includes('Laptop')).children[at].textContent, '58%');
  // And the clients' own table.
  const clients = await unfold(page, 'clients');
  const th = cells(page.find(`${clients} .u-tc-th`));
  assert.deepEqual(th.slice(3), ['Tokens', 'From cache', 'Models']);
  assert.equal(cells(page.find(`${clients} .u-tc-row`))[th.indexOf('From cache')], '58%');
  assert.equal(page.document.markupErrors.length, 0);
});

test('a phone shows a client’s share beside its tokens', async () => {
  const page = await open('#/activity', { server, phone: true });
  const clients = await unfold(page, 'clients');
  assert.match(page.text(`${clients} .u-tc-item`), /tokens\s*58% cached/);
  const tokens = await unfold(page, 'tokens');
  assert.match(page.text(`${tokens} .u-stats`), /58%\s*From cache/);
});

test('a range where no provider says anything claims no share', async () => {
  const silent = summary();
  delete silent.combined.totals.cache;
  for (const list of Object.values(silent.combined.breakdowns)) for (const r of list) delete r.cache;
  const page = await open('#/activity', { server: { ...server, 'GET /usage/dashboard': silent } });
  const tokens = await unfold(page, 'tokens');
  assert.doesNotMatch(page.text(`${tokens} .u-stats`), /From cache/);
  assert.deepEqual([...new Set(page.all(`${tokens} .u-table tbody tr`).map((el) => el.children[4].textContent))], ['—']);
});

for (const [language, heading, note] of [
  ['vi', 'Lấy từ cache', '58% lấy từ cache'],
  ['zh', '来自缓存', '58% 来自缓存'],
]) {
  test(`the share is translated: ${language}`, async () => {
    const page = await open('#/activity', { server, language });
    const tokens = await unfold(page, 'tokens');
    assert.ok(page.text(`${tokens} .u-stats`).includes(heading), page.text(`${tokens} .u-stats`));
    assert.ok(page.text(`${tokens} .u-table thead`).includes(heading), page.text(`${tokens} .u-table thead`));
    const titles = page.all(`${tokens} [title]`).map((el) => el.getAttribute('title')).join('\n');
    assert.doesNotMatch(titles, /came from (the|its) cache/);
    const phone = await open('#/activity', { server, language, phone: true });
    const clients = await unfold(phone, 'clients');
    assert.ok(phone.text(clients).includes(note), phone.text(clients));
  });
}
