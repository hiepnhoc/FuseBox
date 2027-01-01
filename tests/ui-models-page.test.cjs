'use strict';

// The Models page, clicked through on the whole dashboard (tests/support/dashboard.cjs):
// what HiBox's tests/ui-requests-models.test.cjs tested of it, on upstream's new page.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, account, accounts, request, models, routes, plain } = require('./support/dashboard.cjs');

const bodies = (page) => plain(page.sent().map((c) => [`${c.method} ${c.path}`, c.body ?? null]));
const REFRESH = '.page-head [data-act="check-models"]';

test('the filter keeps what matches, says when nothing does, and can be cleared', async () => {
  const page = await open('#/models');
  await page.type('#model-filter', 'llama');
  assert.match(page.text('#models-root'), /llama-9/);
  assert.doesNotMatch(page.text('#models-root'), /gpt-6-luna/);
  await page.type('#model-filter', 'zzz');
  assert.match(page.text('#models-root'), /No model with that name\. Add it yourself/);
  await page.click('[data-act="clear-model-filter"]');
  assert.equal(page.find('#model-filter').value, '');
  assert.match(page.text('#models-root'), /gpt-6-luna/);
});

test('a model is added for the provider its name points to, and taken off again', async () => {
  let taken = true;
  const page = await open('#/models', { server: {
    'POST /models/added': () => { if (taken) throw fail(409, 'gpt-8 is listed already'); return { ok: true }; }, 'DELETE /models/added': { ok: true },
  } });
  await page.click('.page-head [data-act="add-model"]');
  const input = '#models-panel input[name="model"]';
  await page.type(input, 'gpt-8');
  assert.equal(page.find('[data-act="add-model-provider"][aria-pressed="true"]').dataset.id, 'codex');
  page.sent();
  await page.submit('#models-panel form');
  assert.match(page.text('#models-panel'), /gpt-8 is listed already/);
  assert.equal(page.find(input).value, 'gpt-8');
  await page.click('[data-act="add-model-provider"][data-id="claude"]');
  await page.type(input, 'gpt-9');
  assert.equal(page.find('[data-act="add-model-provider"][aria-pressed="true"]').dataset.id, 'claude', 'a choice by hand stands');
  taken = false;
  await page.submit('#models-panel form');
  assert.equal(page.toast(), 'Added gpt-9');
  assert.equal(page.has('#models-panel form'), false);
  await page.click('#models-root [data-act="open-side"][data-id="gpt-7"]');
  assert.match(page.text('#side-head'), /gpt-7 .*Added by you/);
  await page.click('#side-body [data-act="remove-model"]');
  assert.deepEqual(bodies(page), [['POST /models/added', { provider: 'codex', model: 'gpt-8' }], ['POST /models/added', { provider: 'claude', model: 'gpt-9' }], ['DELETE /models/added', { provider: 'codex', model: 'gpt-7' }]]);
  assert.equal(page.toast(), 'Removed gpt-7');
});

test('a Kiro account can have a model added, with an example of its names', async () => {
  const kiro = account({ id: 'kiro:k', provider: 'kiro', label: 'k@example.com', email: 'k@example.com', models: ['claude-sonnet-5-6'] });
  const page = await open('#/models', { server: { 'GET /accounts': [kiro], 'POST /models/added': { ok: true } } });
  await page.click('.page-head [data-act="add-model"]');
  assert.equal(page.text('[data-act="add-model-provider"][data-id="kiro"]'), 'Kiro');
  assert.equal(page.find('#add-model-id').placeholder, 'claude-opus-5');
  await page.type('#add-model-id', 'claude-opus-7');
  page.sent();
  await page.submit('#models-panel form');
  assert.deepEqual(bodies(page), [['POST /models/added', { provider: 'kiro', model: 'claude-opus-7' }]]);
});

test('Refresh model lists says what changed, or why not', async () => {
  let answer = { asked: 2, new: ['gpt-8'], gone: ['gpt-5'] };
  const page = await open('#/models', { server: { 'POST /models/check': () => { if (!answer) throw fail(502, 'no answer'); return answer; } } });
  const check = async () => { await page.click(REFRESH); return page.toast(); };
  assert.equal(page.text(REFRESH), 'Refresh model lists');
  assert.equal(await check(), 'New: gpt-8. No longer listed: gpt-5.');
  assert.deepEqual(bodies(page), [['POST /models/check', null]]);
  answer = { asked: 2, new: [] };
  assert.equal(await check(), 'Asked 2 accounts; nothing new.');
  answer = { asked: 0, new: [] };
  assert.equal(await check(), 'Every account was checked in the last 10 minutes.');
  answer = { asked: 1, new: [], gone: ['gpt-5'], in_progress: 1 };
  assert.equal(await check(), 'No longer listed: gpt-5. Some accounts are still being checked; results will appear automatically.');
  answer = null;
  assert.equal(await check(), 'no answer');
  assert.equal(page.find(REFRESH).disabled, false);
  assert.equal(page.text(REFRESH), 'Refresh model lists');
});

test('Refresh model lists reads the accounts again, and a second click waits for the first', async () => {
  let answer;
  const page = await open('#/models', { server: { 'POST /models/check': () => new Promise((done) => { answer = done; }) } });
  await page.click(REFRESH);
  assert.equal(page.find(REFRESH).disabled, true);
  assert.equal(page.text(REFRESH), 'Refreshing…');
  page.find(REFRESH).disabled = false;
  await page.click(REFRESH);
  assert.equal(page.sent().length, 1, 'asked once');
  page.answers['GET /models'] = [...models(), { id: 'gpt-8', provider: 'codex', capabilities: {}, codex_catalog: false }];
  page.answers['GET /routes'] = { ...routes(), models: { ...routes().models, 'gpt-8': [{ account: 'codex:two', upstream: 'gpt-8', state: 'ready', fallback: false, next: true }] } };
  answer({ asked: 2, new: ['gpt-8'] });
  await page.settle();
  assert.equal(page.toast(), 'New: gpt-8.');
  const before = page.calls.length;
  await page.reread();
  assert.ok(page.calls.slice(before).some((c) => c.path === '/accounts'), 'the accounts are read again');
});

test('Refresh model lists is offered only when an account lists its own models', async () => {
  const keys = accounts().filter((a) => a.kind === 'api-key');
  const page = await open('#/models', { server: { 'GET /accounts': keys } });
  assert.equal(page.has(REFRESH), false, 'API keys list nothing');
  page.answers['GET /accounts'] = [...keys, account({ id: 'kiro:k', provider: 'kiro', label: 'k@example.com', email: 'k@example.com' })];
  await page.live('accounts', null);
  await page.reread();
  assert.equal(page.has(REFRESH), true, 'a Kiro account does');
});

test('the check inside Add a model answers there, not in a toast', async () => {
  const page = await open('#/models', { server: { 'POST /models/check': { asked: 2, new: [], gone: ['gpt-5'] } } });
  await page.click('.page-head [data-act="add-model"]');
  await page.type('#add-model-id', 'half-typed');
  await page.click('#models-panel [data-act="check-models"]');
  assert.match(page.text('#add-model-msg'), /No longer listed: gpt-5\./);
  assert.equal(page.toast(), '');
  assert.equal(page.find('#add-model-id').value, 'half-typed', 'what was typed stays');
  assert.equal(page.text('#models-panel [data-act="check-models"]'), 'Check Claude and Codex for new models');
  assert.equal(page.find('#models-panel [data-act="check-models"]').disabled, false);
});

test('a model that keeps failing is marked as it happens, and leads to its errors', async () => {
  const page = await open('#/models');
  const broken = () => request({ model: 'llama-9', provider: 'openai-compat', account_id: 'compat-local:three', status: 503, error: 'overloaded' });
  for (let i = 0; i < 3; i++) await page.live('request', broken());
  await page.advance(1000);
  assert.match(page.text('#models-root [data-id="llama-9"]'), /Failed 3 times this hour/);
  await page.click('#models-root [data-act="open-side"][data-id="llama-9"]');
  assert.match(page.text('#md-fails'), /Failed 3 times in the last hour Last: 503 · overloaded/);
  await page.click('#md-fails [data-act="view-model"]');
  assert.match(page.hash(), /^#\/requests/);
  assert.equal(page.S.reqChip, 'errors');
  assert.equal(page.S.reqModel, 'llama-9');
});

test('a note about a model that is known by now stays away once dismissed', async () => {
  const at = new Date(Date.now() - 1000).toISOString();
  const page = await open('#/models', { server: { 'GET /routes': { ...routes(), removed_models: [{ model: 'gpt-7', at }] }, 'GET /models': models() } });
  assert.match(page.text('#models-note'), /now knows gpt-7, so it was removed/);
  await page.click('[data-act="dismiss-removed"]');
  assert.equal(page.text('#models-note'), '');
  assert.equal(page.storage.get('fusebox.removedSeen'), at);
});
