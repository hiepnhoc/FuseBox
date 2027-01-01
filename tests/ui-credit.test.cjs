'use strict';

// An API key whose provider says it is out of credit, on Home and in its panel, on the whole
// dashboard (tests/support/dashboard.cjs). Upstream's pages say it themselves; this keeps
// what HiBox relied on: the words, in red, apart from a passing rate limit.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, account, accounts, inFuture, HOUR } = require('./support/dashboard.cjs');

const key = (extra) => account({ id: 'compat-paid:k', provider: 'openai-compat', label: 'paid mad…', email: null, kind: 'api-key', group: 'paid', file: null, expires_at: null,
  takes_billing: false, quota: { windows: [], updated_at: null }, models: ['llama-9'], model_map: [{ name: 'llama-9' }], base_url: 'https://api.example.com/v1', ...extra });
const state = (page) => page.find('#home-other [data-state="compat-paid:k"]');

test('a key its provider says is out of credit reads so, in red, until it is tried again', async () => {
  const until = inFuture(HOUR);
  const page = await open('#/home', { server: { 'GET /accounts': [accounts()[0], key({ cooldowns: { '*': until }, cooldown_kinds: { '*': 'credit' }, last_error: 'out of credit: Insufficient credits' })] } });
  assert.equal(state(page).textContent, 'Out of credit');
  assert.match(state(page).getAttribute('class'), /\berr\b/, 'money, not a passing limit');
  assert.match(page.text('#home-needs'), /paid mad… is out of credit Add credit with the provider\. Until then Fusebox skips this key\./);
  await page.click('#home-other [data-act="open-acc"]');
  assert.match(page.text('#side-body'), /The whole account is paused until .* The key is out of credit\./, 'how long until it is tried again');
  assert.equal(page.has('#side-body [data-act="reset"]'), true, 'and a way to try it now');
});

test('a rate limit on the same key stays an amber pause that needs nobody', async () => {
  const page = await open('#/home', { server: { 'GET /accounts': [accounts()[0], key({ cooldowns: { 'llama-9': inFuture(HOUR) }, cooldown_kinds: { 'llama-9': 'rate_limit' } })] } });
  assert.match(state(page).textContent, /^llama-9 paused until /);
  assert.match(state(page).getAttribute('class'), /\bwarn\b/);
  assert.equal(page.text('#home-needs'), '');
});

test('with the pause over the key is simply ready', async () => {
  const page = await open('#/home', { server: { 'GET /accounts': [accounts()[0], key({})] } });
  assert.equal(state(page).textContent, '');
  assert.equal(page.text('#home-needs'), '');
});
