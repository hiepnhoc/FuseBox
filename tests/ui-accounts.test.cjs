'use strict';

// The Accounts page and an account's own page, clicked through on the whole dashboard
// (tests/support/dashboard.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, accounts, account, overview, plain, inFuture, HOUR } = require('./support/dashboard.cjs');

const bodies = (page) => plain(page.sent().map((c) => [`${c.method} ${c.path}`, c.body ?? null]));
const at = (id) => `/accounts/${encodeURIComponent(id)}`;
const refuse = (status, message) => () => { throw fail(status, message); };

// ---------------------------------------------------------------- the list

test('the filters count and show their own accounts', async () => {
  const page = await open('#/accounts');
  const shown = () => ['one@', 'two@', 'local mad'].filter((name) => page.text('#acct-list').includes(name));
  assert.deepEqual(shown(), ['one@', 'two@', 'local mad']);
  await page.click('[data-act="acct-filter"][data-id="keys"]');
  assert.deepEqual(shown(), ['local mad']);
  assert.match(page.text('[data-act="acct-filter"][data-id="subs"]'), /Subscriptions 2/);
  await page.click('[data-act="acct-filter"][data-id="subs"]');
  assert.deepEqual(shown(), ['one@', 'two@']);
});

test('weekly resets stand on one line, the next one named, and open their account', async () => {
  const page = await open('#/accounts');
  assert.match(page.text('#acct-timeline'), /Next: two@example\.com/);
  assert.equal(page.all('#acct-timeline .tl-mark').length, 2);
  await page.click('#acct-timeline .tl-mark');
  assert.equal(page.hash(), '#/accounts/codex%3Atwo');
  await page.go('#/accounts');
  page.answers['GET /accounts'] = accounts().map((a) => (a.id === 'codex:two' ? { ...a, disabled: true } : a));
  await page.live('accounts', null);
  await page.reread();
  assert.equal(page.text('#acct-timeline'), '', 'one subscription needs no line');
});

test('the switch takes an account out of rotation and puts it back', async () => {
  const page = await open('#/accounts', { server: { 'POST /accounts/claude%3Aone/toggle': (body) => { page.answers['GET /accounts'] = accounts().map((a) => (a.id === 'claude:one' ? { ...a, ...body } : a)); return { ok: true }; } } });
  const toggle = '#acct-list [data-act="toggle"][data-id="claude:one"]';
  await page.click(toggle);
  assert.equal(page.find(toggle).getAttribute('aria-checked'), 'false');
  await page.click(toggle);
  assert.equal(page.find(toggle).getAttribute('aria-checked'), 'true');
  assert.deepEqual(bodies(page), [[`POST ${at('claude:one')}/toggle`, { disabled: true }], [`POST ${at('claude:one')}/toggle`, { disabled: false }]]);
});

test('an action the server refuses says so, and claims nothing', async () => {
  const cooling = account({ cooldowns: { '*': inFuture(HOUR) }, cooldown_kinds: { '*': 'rate_limit' } });
  const page = await open('#/accounts', { server: {
    'GET /accounts': [cooling, accounts()[1]], [`POST ${at('claude:one')}/toggle`]: refuse(500, 'the disk is full'), [`POST ${at('claude:one')}/refresh`]: refuse(502, 'sign-in server away'),
    [`POST ${at('claude:one')}/reset`]: refuse(500, 'cannot clear'), [`DELETE ${at('claude:one')}`]: refuse(500, 'cannot remove'),
  } });
  await page.click('#acct-list [data-act="toggle"][data-id="claude:one"]');
  assert.equal(page.toast(), 'the disk is full');
  await page.reread();
  assert.equal(page.find('#acct-list [data-act="toggle"][data-id="claude:one"]').getAttribute('aria-checked'), 'true', 'the switch shows what is so');
  await page.click('#acct-list [data-act="refresh"][data-id="claude:one"]');
  assert.equal(page.toast(), 'sign-in server away');
  await page.click('#acct-list [data-act="reset"][data-id="claude:one"]');
  assert.equal(page.toast(), 'cannot clear');
  await page.click('#acct-list [data-act="confirm-delete"][data-id="claude:one"]');
  await page.click('#acct-list [data-act="delete"][data-id="claude:one"]');
  assert.equal(page.toast(), 'cannot remove');
  await page.reread();
  assert.match(page.text('#acct-list'), /one@example\.com/);
  await page.key('k', { ctrlKey: true });
  await page.type('#pal-q', 'Clear cooldowns');
  await page.key('Enter');
  assert.equal(page.toast(), 'cannot clear', 'from the palette too');
});

test('cleared cooldowns and a refreshed account are confirmed', async () => {
  const cooling = account({ cooldowns: { '*': inFuture(HOUR) }, cooldown_kinds: { '*': 'rate_limit' } });
  const page = await open('#/accounts', { server: { 'GET /accounts': [cooling], [`POST ${at('claude:one')}/reset`]: { ok: true }, [`POST ${at('claude:one')}/refresh`]: { ok: true } } });
  await page.click('#acct-list [data-act="reset"]');
  assert.equal(page.toast(), 'Cooldowns cleared');
  await page.click('#acct-list [data-act="refresh"]');
  assert.equal(page.toast(), 'Refreshed one@example.com');
});

test('removing an account from its own page returns to the list', async () => {
  const page = await open('#/accounts/claude%3Aone', { server: { [`DELETE ${at('claude:one')}`]: () => { page.answers['GET /accounts'] = accounts().slice(1); return { ok: true }; } } });
  await page.click('[data-act="confirm-delete"]');
  await page.click('[data-act="delete"]');
  await page.settle();
  assert.equal(page.hash(), '#/accounts');
  await page.reread();
  assert.doesNotMatch(page.text(), /one@example\.com/);
});

// ---------------------------------------------------------------- an account's page

test('priority is saved once, and says what it means', async () => {
  const page = await open('#/accounts/claude%3Aone', { server: { [`POST ${at('claude:one')}/priority`]: (body) => { page.answers['GET /accounts'] = accounts().map((a) => (a.id === 'claude:one' ? { ...a, ...body } : a)); return {}; } } });
  const press = (value) => page.click(page.all('[data-act="priority"]').find((b) => Math.sign(b.dataset.value) === value));
  await press(0);
  assert.deepEqual(bodies(page), [], 'the one it has already');
  await press(1);
  assert.equal(page.toast(), 'Takes new sessions first');
  await press(-1);
  assert.equal(page.toast(), 'Takes new sessions last');
  await press(0);
  assert.equal(page.toast(), 'Back to normal priority');
  assert.equal(page.sent().length, 3);
});

test('a billing date is set, refused, changed and removed', async () => {
  let error = 'The date is too far away';
  const saved = `POST ${at('claude:one')}/billing`;
  const withBilling = (billing) => accounts().map((a) => (a.id === 'claude:one' ? { ...a, billing, quota: { ...a.quota, plan: 'pro', renewal: billing && { at: inFuture(20 * 24 * HOUR), manual: true, period: billing.period, ends: billing.ends } } } : a));
  const page = await open('#/accounts/claude%3Aone', { server: { 'GET /accounts': withBilling(null), [saved]: (body) => {
    if (error) throw fail(400, error);
    page.answers['GET /accounts'] = withBilling(body.date ? body : null);
    return {};
  } } });
  await page.click('[data-act="billing-edit"]');
  assert.equal(page.document.activeElement.id, 'billing-date');
  await page.type('#billing-date', '2026-12-20');
  await page.click('[data-act="billing-period"][data-value="yearly"]');
  assert.equal(page.find('#billing-date').value, '2026-12-20', 'the date survives a choice');
  await page.submit('form[data-form="billing"]');
  assert.match(page.text('form[data-form="billing"]'), /The date is too far away/);
  error = '';
  await page.submit('form[data-form="billing"]');
  assert.equal(page.toast(), 'Billing date saved');
  assert.equal(page.has('form[data-form="billing"]'), false);
  assert.deepEqual(bodies(page).at(-1), [saved, { date: '2026-12-20', period: 'yearly', ends: false }]);
  await page.reread();
  assert.match(page.text(), /yearly/);

  await page.click('[data-act="billing-edit"]');
  await page.click('[data-act="billing-ends"][data-value="1"]');
  await page.submit('form[data-form="billing"]');
  assert.equal(page.toast(), 'Saved: the subscription ends then');
  await page.reread();
  await page.click('[data-act="billing-edit"]');
  await page.click('[data-act="billing-clear"]');
  assert.equal(page.toast(), 'Billing date removed');
  assert.deepEqual(bodies(page).at(-1), [saved, { date: null }]);
  await page.reread();
  await page.click('[data-act="billing-edit"]');
  await page.click('[data-act="billing-cancel"]');
  assert.equal(page.document.activeElement.dataset.act, 'billing-edit');
});

test('the model list of an OpenAI-compatible key is fetched, picked and saved with its aliases', async () => {
  const id = 'compat-local:three';
  let fetchFails = true;
  const page = await open(`#/accounts/${encodeURIComponent(id)}`, { server: {
    [`POST ${at(id)}/models/fetch`]: () => { if (fetchFails) throw fail(502, 'the server is asleep'); return { models: ['llama-9', 'new-one', 'new-two'] }; },
    [`PUT ${at(id)}/models`]: { ok: true },
  } });
  await page.click('[data-act="acct-fetch-models"]');
  assert.match(page.text(), /the server is asleep/);
  await page.click('[data-act="acct-cancel-models"]');
  fetchFails = false;
  await page.click('[data-act="acct-fetch-models"]');
  assert.match(page.text('.model-pick-head'), /127\.0\.0\.1:9 · 3 models · 2 picked/);
  assert.match(page.text('#acct-model-chips'), /other= ?org\/other not listed/);
  await page.click('[data-act="acct-pick-no-models"]');
  assert.equal(page.find('[data-act="acct-save-models"]').disabled, true, 'an empty list is not saved');
  await page.click('[data-act="acct-cancel-models"]');
  await page.click('[data-act="acct-fetch-models"]');
  await page.click('[data-act="acct-pick-all-models"]');
  await page.click('[data-act="acct-pick-model"][data-id="new-two"]');
  page.sent();
  await page.click('[data-act="acct-save-models"]');
  assert.deepEqual(bodies(page), [[`PUT ${at(id)}/models`, { models: [{ name: 'llama-9' }, { name: 'org/other', alias: 'other' }, { name: 'new-one' }] }]]);
  assert.equal(page.toast(), 'Model list saved · 3 models');
  await page.reread();
  assert.equal(page.has('.model-pick'), false);
});

test('an Antigravity account can be watched by a collector instead, and let go', async () => {
  const id = 'antigravity:g';
  const google = (extra) => [account({ id, provider: 'antigravity', label: 'g@example.com', email: 'g@example.com', ...extra })];
  const page = await open(`#/accounts/${encodeURIComponent(id)}`, { server: {
    'GET /accounts': google(), 'GET /usage/status': { health: { state: 'ok' }, imports: [], collectors: [{ id: 'c1', label: 'Mac', quota: [{ source: 'antigravity', account_key: 'work', account_label: 'g' }] }, { id: 'c2', label: 'Old', revoked: true }] },
    [`POST ${at(id)}/watch`]: (body) => { page.answers['GET /accounts'] = google(body.collector_id ? { watch: { collector_id: 'c1', collector: 'Mac', account_key: 'work', state: null, read_at: null } } : { disabled: true }); return {}; },
  } });
  await page.settle();
  assert.deepEqual(page.all('#watch-collector option').map((o) => o.textContent), ['Mac · g'], 'a revoked collector is not offered');
  await page.click('[data-act="watch-link"]');
  await page.reread();
  assert.match(page.text(), /Watch only \(agy\)/);
  assert.match(page.text(), /Waiting for the first reading/);
  await page.click('[data-act="watch-unlink-ask"]');
  await page.click('[data-act="watch-cancel"]');
  await page.click('[data-act="watch-unlink-ask"]');
  await page.click('[data-act="watch-unlink"]');
  assert.deepEqual(bodies(page), [[`POST ${at(id)}/watch`, { collector_id: 'c1', account_key: 'work' }], [`POST ${at(id)}/watch`, { collector_id: null }]]);
});

test('the sessions of an account lead to their requests', async () => {
  const page = await open('#/accounts/claude%3Aone', { server: { [`GET ${at('claude:one')}/activity`]: { series: [], sessions: [{ session: 'abcdef0123456789', client_app: 'Claude Code', last_seen: new Date().toISOString(), since: new Date().toISOString(), requests: 4, model: 'claude-sonnet-5-6', cache_tokens: 9000, active: true }] } } });
  assert.match(page.text('#det-sess'), /abcdef01 Claude Code/);
  await page.click('#det-sess [data-act="filter-session"]');
  assert.equal(page.hash(), '#/requests?sess=abcdef0123456789');
  assert.equal(page.S.reqSess, 'abcdef0123456789');
});

// ---------------------------------------------------------------- saved resets

const grant = (extra) => ({ id: 'g1', label: 'Weekly reset', remaining: 1, usable: true, clears: ['week'], expires_at: inFuture(100 * HOUR), ...extra });
const saved = (extra = {}) => ({ checked_at: new Date().toISOString(), quote: 'q1', error: null, operation: null, retryable: false,
  inventory: { available: 2, applicable: 2, eligible: true, selected_grant: 'g1', reason: null, grants: [grant(), grant({ id: 'g2', label: 'Second reset' })] }, ...extra });
const resets = `/accounts/claude%3Aone/banked-resets`;

async function openResets(server, banked = saved()) {
  const page = await open('#/accounts', { server: { 'GET /overview': overview({ banked_resets: true }), 'GET /accounts': [account({ banked_resets: banked })], [`GET ${resets}`]: banked, ...server } });
  await page.click('[data-act="banked-details"]');
  return page;
}

test('a saved reset is used only after a second yes, with the chosen grant', async () => {
  const page = await openResets({ [`POST ${resets}`]: saved({ quote: null, operation: { status: 'applied', message: 'Limits are back' } }) });
  const modal = () => page.text('#banked-reset-modal');
  assert.match(modal(), /2 resets banked/);
  await page.click('#banked-reset-modal [data-act="banked-open"]');
  assert.match(modal(), /Use 1 reset\?/);
  assert.equal(page.sent().length, 0);
  await page.click('#banked-reset-modal [data-act="banked-cancel"]');
  assert.match(modal(), /Banked resets/);
  await page.click('#banked-reset-modal [data-act="banked-open"]');
  await page.change('#banked-reset-modal select', 'g2');
  await page.click('#banked-reset-modal [data-act="banked-confirm"]');
  assert.deepEqual(bodies(page), [[`POST ${resets}`, { action: 'redeem', request_id: 'q1', grant_id: 'g2', confirmed: true }]]);
  assert.match(modal(), /Limits are back/);
  await page.click('#banked-reset-modal [data-act="banked-close"]');
  assert.equal(page.find('#banked-reset-modal').open, false);
});

test('a reset that failed asks for a fresh look before another try', async () => {
  const page = await openResets({ [`POST ${resets}`]: refuse(502, 'No answer.') });
  await page.click('#banked-reset-modal [data-act="banked-open"]');
  await page.click('#banked-reset-modal [data-act="banked-confirm"]');
  assert.match(page.text('#banked-reset-modal'), /No answer\. Refresh status before continuing\./);
});

test('a reset with an unknown outcome blocks new ones until it is settled', async () => {
  const unknown = saved({ retryable: true, operation: { status: 'unknown', request_id: 'r9', message: '', retry_until: inFuture(HOUR) } });
  const page = await openResets({ [`POST ${resets}`]: saved() }, unknown);
  assert.equal(page.has('#banked-reset-modal [data-act="banked-open"]'), false);
  await page.click('#banked-reset-modal [data-act="banked-retry"]');
  assert.match(page.text('#banked-reset-modal'), /Retry reset request\?/);
  await page.click('#banked-reset-modal [data-act="banked-cancel"]');
  await page.click('#banked-reset-modal [data-act="banked-resolve"]');
  await page.click('#banked-reset-modal [data-resolution="resolve-unused"]');
  assert.deepEqual(bodies(page), [[`POST ${resets}`, { action: 'resolve-unused', request_id: 'r9', grant_id: '', confirmed: true }]]);
});
