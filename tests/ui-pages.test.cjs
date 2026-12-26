'use strict';

// Every page of the dashboard, opened whole (tests/support/dashboard.cjs), and what works
// the same on all of them: the lock screen, the live connection, the request drawer, the
// command palette, the problems menu and the keyboard.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, account, accounts, request, overview, plain, inFuture, HOUR } = require('./support/dashboard.cjs');

const ROUTES = ['#/overview', '#/accounts', '#/accounts/claude%3Aone', '#/accounts/compat-local%3Athree', '#/requests', '#/models', '#/procs',
  ...['clients', 'server', 'access', 'routing', 'connections', 'providers', 'models', 'notifications', 'diagnostics', 'yaml'].map((s) => `#/config/${s}`)];

for (const phone of [false, true]) {
  test(`every page opens on a ${phone ? 'phone' : 'desktop'} with sound markup and known endpoints only`, async () => {
    for (const route of ROUTES) {
      const page = await open(route, { phone });
      assert.deepEqual(page.document.markupErrors, [], route);
      assert.ok(page.text().length > 60, `${route} is empty`);
      assert.doesNotMatch(page.text(), /undefined|NaN|\[object |Invalid Date/, route);
      const unknown = page.calls.filter((c) => !(`${c.method} ${c.path.split('?')[0]}` in page.answers) && !c.path.endsWith('/activity'));
      assert.deepEqual(unknown.map((c) => c.path), [], route);
      assert.equal(page.sent().length, 0, `${route} changed something by opening`);
    }
  });
}

test('names from outside are shown as text, never as markup', async () => {
  const bad = '<img src=x onerror=alert(1)>';
  const accs = [account({ label: bad, email: bad, last_error: bad, last_error_id: 'e1', models: [bad] }), account({ id: 'compat-x:y', provider: 'openai-compat', kind: 'api-key', group: bad, label: bad, email: null })];
  const reqs = [request({ model: bad, account: bad, error: bad, status: 500, session_id: bad, key_label: bad, client: bad, client_app: { name: bad } })];
  for (const route of ['#/overview', '#/accounts', '#/accounts/claude%3Aone', '#/requests', '#/models']) {
    const page = await open(route, { server: { 'GET /accounts': accs, 'GET /requests': reqs, 'GET /models': [{ id: bad, provider: 'claude', capabilities: {} }] } });
    assert.equal(page.all('img[onerror]').length, 0, route);
    assert.deepEqual(page.document.markupErrors, [], route);
  }
});

test('hiding emails and keys hides them on every page', async () => {
  const stored = { key: 'test-key', served: '1', private: '1' };
  for (const route of ROUTES.filter((r) => r !== '#/config/yaml')) {
    const page = await open(route, { stored });
    assert.doesNotMatch(page.text('body'), /example\.com|fbx_abcdef|made-up-claude/, route);
  }
  const yaml = await open('#/config/yaml', { stored, server: { 'GET /config': { text: 'management-key: very-secret\n', revision: 'r1' } } });
  assert.doesNotMatch(yaml.text('body'), /very-secret/);
});

test('an unknown address opens the overview', async () => {
  const page = await open('#/nothing-here');
  assert.equal(page.S.route, 'overview');
  await page.go('#/accounts/no-such-account');
  assert.doesNotMatch(page.text(), /undefined/);
});

// ---------------------------------------------------------------- lock screen, server away

test('the clock keeps running while the accounts are still on their way', async () => {
  let deliver;
  const page = await open('#/accounts', { server: { 'GET /accounts': () => new Promise((done) => { deliver = done; }) } });
  await page.advance(2000);
  deliver([account({ label: 'Late account' })]);
  await page.advance(1000);
  assert.match(page.text(), /Late account/);
});

test('a wrong key locks the page, the right one opens and is remembered', async () => {
  const page = await open('#/overview', { stored: {}, server: { 'GET /overview': (body, url, { headers }) => { if (headers.authorization !== 'Bearer right') throw fail(401, 'no'); return overview(); } } });
  assert.equal(page.S.locked, 'key');
  assert.equal(page.sockets.length, 0, 'a locked page does not connect');

  await page.type('form[data-form="unlock"] input', 'wrong');
  await page.submit('form[data-form="unlock"]');
  assert.match(page.text(), /That key was not accepted\./);
  assert.equal(page.storage.get('fusebox.key'), undefined, 'a refused key is not kept');

  await page.type('form[data-form="unlock"] input', ' right ');
  await page.submit('form[data-form="unlock"]');
  assert.equal(page.S.locked, null);
  assert.equal(page.storage.get('fusebox.key'), 'right');
  assert.equal(page.sockets.length, 1);
});

test('a page opened from another machine without a key says why it is closed', async () => {
  const page = await open('#/overview', { server: { 'GET /overview': () => { throw fail(403, 'remote'); } } });
  assert.equal(page.S.locked, 'remote');
  assert.equal(page.has('form[data-form="unlock"]'), false);
});

test('a server that does not answer is named, with what to do', async () => {
  const page = await open('#/overview', { server: { 'GET /overview': () => { throw fail(502, 'bad <gateway>'); } } });
  assert.match(page.text(), /Can't reach HiBox bad <gateway>\. Check that the server is running, then reload\./);
  assert.equal(page.sockets.length, 0);
});

// ---------------------------------------------------------------- live connection

test('a lost live connection is tried again, waiting longer each time', async () => {
  const page = await open();
  page.sockets[0].onopen();
  assert.equal(page.S.live, 'live');
  for (const [i, wait] of [1000, 2000, 4000, 8000, 15000, 15000].entries()) {
    page.sockets.at(-1).close();
    assert.equal(page.S.live, 'offline');
    await page.advance(wait - 1);
    assert.equal(page.sockets.length, i + 1, `not yet after ${wait - 1} ms`);
    await page.advance(1);
    assert.equal(page.sockets.length, i + 2);
  }
  page.sockets.at(-1).onopen();
  page.sockets.at(-1).close();
  await page.advance(1000);
  assert.equal(page.sockets.length, 8, 'a connection that worked starts over at one second');
});

test('a request arriving live shows on the overview, and a message that is not JSON is ignored', async () => {
  const page = await open();
  await page.live('request', request({ model: 'fresh-model' }));
  await page.advance(1000);
  assert.match(page.text(), /fresh-model/);
  page.sockets[0].onmessage({ data: 'not json' });
  await page.settle();
  assert.match(page.text(), /fresh-model/);
});

// ---------------------------------------------------------------- drawer

test('a row opens its account beside the page; Escape closes it and gives the focus back', async () => {
  const page = await open();
  await page.click('.recent .tr.click .m');
  assert.equal(page.S.drawer, 'claude:one');
  assert.match(page.text('#drawer'), /one@example\.com/);
  assert.equal(page.document.activeElement.dataset.act, 'close-drawer');
  await page.key('Escape');
  assert.equal(page.has('#drawer'), false);
  assert.equal(page.document.body.style.overflow, '');
});

test('Test shows the answer, or what went wrong', async () => {
  let answer = { ok: true, reply: 'pong', ms: 420, model: 'claude-sonnet-5-6' };
  const page = await open('#/overview', { server: { 'POST /accounts/claude%3Aone/test': () => { if (answer.status) throw answer; return answer; } } });
  page.run('openDrawer("claude:one")');
  await page.click('#drawer [data-act="test"]');
  assert.deepEqual(page.sent().map((c) => c.path), ['/accounts/claude%3Aone/test']);
  assert.match(page.text('.drawer-foot'), /Replied “pong” in/);
  answer = { ok: false, status: 429, error: 'slow down' };
  page.answers['POST /accounts/claude%3Aone/test'] = answer;
  await page.click('#drawer [data-act="test"]');
  assert.match(page.text('.drawer-foot'), /HTTP 429 · slow down/);
});

test('removing an account from the drawer asks first', async () => {
  const page = await open('#/overview', { server: { 'DELETE /accounts/claude%3Aone': { ok: true } } });
  page.run('openDrawer("claude:one")');
  await page.click('#drawer [data-act="confirm-delete"]');
  assert.match(page.text('.drawer-foot'), /Remove one@example\.com\?/);
  assert.equal(page.document.activeElement.dataset.act, 'cancel-delete', 'the safe answer has the focus');
  await page.click('#drawer [data-act="cancel-delete"]');
  assert.equal(page.sent().length, 0);
  await page.click('#drawer [data-act="confirm-delete"]');
  page.answers['GET /accounts'] = accounts().slice(1);
  await page.click('#drawer [data-act="delete"]');
  assert.deepEqual(page.sent().map((c) => `${c.method} ${c.path}`), ['DELETE /accounts/claude%3Aone']);
  assert.equal(page.has('#drawer'), false, 'the removed account does not stay open');
});

// ---------------------------------------------------------------- palette and keyboard

test('the palette finds an account, a model and an action, by keyboard alone', async () => {
  const page = await open();
  const ctrlK = await page.key('k', { ctrlKey: true });
  assert.equal(ctrlK.defaultPrevented, true);
  assert.equal(page.document.activeElement.id, 'pal-q');

  await page.type('#pal-q', 'two@example');
  await page.key('Enter');
  assert.equal(page.S.drawer, 'codex:two');
  await page.key('Escape');

  await page.key('/');
  await page.type('#pal-q', 'llama-9');
  await page.key('Enter');
  assert.deepEqual(page.copied, ['llama-9']);
  assert.equal(page.toast(), 'Copied llama-9');

  await page.key('/');
  await page.type('#pal-q', 'zzz');
  assert.match(page.text('#pal-list'), /No matches/);
  await page.key('Enter');
  assert.ok(page.has('.palette'), 'Enter on nothing keeps it open');
  await page.key('Escape');
  assert.equal(page.has('.palette'), false);
});

test('the arrows stay inside the list, and the chosen line is announced', async () => {
  const page = await open();
  await page.key('/');
  await page.key('ArrowUp');
  assert.equal(page.S.palette.i, 0);
  const n = page.all('#pal-list [data-pal]').length;
  for (let i = 0; i < n + 3; i++) await page.key('ArrowDown');
  assert.equal(page.S.palette.i, n - 1);
  assert.equal(page.find('#pal-q').getAttribute('aria-activedescendant'), `pal-i-${n - 1}`);
  assert.equal(page.all('#pal-list [aria-selected="true"]').length, 1);
});

test('the palette runs its actions', async () => {
  const page = await open();
  const pick = async (words) => { await page.key('k', { ctrlKey: true }); await page.type('#pal-q', words); await page.key('Enter'); };
  await pick('Copy endpoint');
  assert.equal(page.copied.at(-1), 'http://127.0.0.1:8317');
  await pick('Tiếng Việt');
  assert.equal(page.opened.language, 'vi');
  const theme = page.S.theme;
  await pick('Theme:');
  assert.notEqual(page.S.theme, theme);
  await pick('Set up a client');
  assert.equal(page.hash(), '#/config/clients');
  await pick('Try a model');
  await page.advance(100);
  assert.equal(page.S.route, 'models');
  assert.ok(page.S.play, 'the playground is open');
  await pick('Add API key');
  assert.equal(page.S.route, 'accounts');
  assert.equal(page.S.panel, 'key');
});

test('single keys work on the page but not while typing', async () => {
  const page = await open('#/requests');
  page.find('#view').focus();
  await page.key('u');
  assert.equal(page.toast(), 'Showing quota used');
  assert.equal(page.storage.get('fusebox.quota-display'), 'used');
  await page.key('.');
  assert.equal(page.S.private, true);
  assert.equal(page.storage.get('fusebox.private'), '1');
  page.find('#req-filter').focus();
  await page.key('.');
  await page.key('c');
  assert.equal(page.S.private, true);
  assert.equal(page.S.route, 'requests');
  page.find('#view').focus();
  await page.key('c');
  assert.equal(page.S.route, 'accounts');
  assert.equal(page.S.panel, 'connect');
});

test('a locked page has no palette', async () => {
  const page = await open('#/overview', { server: { 'GET /overview': () => { throw fail(401, 'no'); } } });
  await page.key('k', { ctrlKey: true });
  assert.equal(page.has('.palette'), false);
});

// ---------------------------------------------------------------- problems menu

const FAULTS = [
  { key: 'pace:claude', kind: 'pace', level: 'warn', title: 'Weekly limit runs out early', provider_name: 'Claude', detail: 'Used fast. Mostly Laptop.', badge: false },
  { key: 'signin:one', kind: 'signin', level: 'err', title: 'Sign-in expired', account_id: 'claude:one', provider_name: 'Claude' },
  { key: 'cool:two', kind: 'quota', level: 'warn', title: '5-hour limit used up', account_id: 'codex:two', provider_name: 'ChatGPT' },
  { key: 'other', kind: 'provider', level: 'err', title: 'Not about an account' },
];

test('the problems menu lists errors first; a dismissed one can be brought back', async () => {
  const page = await open('#/overview', { server: { 'POST /faults/dismiss': { ok: true }, 'POST /faults/restore': { ok: true } } });
  await page.live('faults', FAULTS, { dismissed: [] });
  await page.click('[data-act="faults"]');
  assert.deepEqual(page.all('#faults-menu .fault-item b').map((b) => b.textContent), ['Sign-in expired', '5-hour limit used up', 'Weekly limit runs out early']);

  await page.click('#faults-menu [data-act="fault-dismiss"][data-id="signin:one"]');
  assert.deepEqual(plain(page.sent().map((c) => [c.path, c.body])), [['/faults/dismiss', { key: 'signin:one' }]]);
  assert.match(page.text('#faults-menu'), /1 dismissed until it clears/);
  await page.click('#faults-menu [data-act="faults-restore"]');
  assert.deepEqual(page.sent().map((c) => c.path), ['/faults/restore']);
  await page.live('faults', FAULTS, { dismissed: [] });
  assert.match(page.text('#faults-menu'), /Sign-in expired/);

  await page.key('Escape');
  assert.equal(page.has('#faults-menu'), false);
});

test('a problem opens its account; a used-up limit says when it is back', async () => {
  const used = account({ id: 'codex:two', provider: 'codex', label: 'two@example.com', email: 'two@example.com', cooldowns: { '*': inFuture(HOUR) }, cooldown_kinds: { '*': 'quota' },
    quota: { windows: [{ name: '5h', used: 100, resets_at: inFuture(HOUR) }], updated_at: new Date().toISOString() } });
  const page = await open('#/requests', { server: { 'GET /accounts': [accounts()[0], used] } });
  await page.live('faults', [FAULTS[2]], { dismissed: [] });
  await page.click('[data-act="faults"]');
  await page.click('#faults-menu .fault-item');
  assert.equal(page.hash(), '#/accounts/codex%3Atwo');
  assert.match(page.text(), /used up/i);
});

test('three failures within the hour raise a problem, two do not, and a cancelled one does not count', async () => {
  const bad = (extra) => request({ status: 500, error: 'boom', ...extra });
  const raised = async (list) => plain((await open('#/requests', { server: { 'GET /requests': list } })).run('alertsList().map((a) => [a.title, a.detail])'));
  assert.deepEqual(await raised([bad(), bad(), bad({ status: 499 })]), []);
  assert.deepEqual(await raised([bad(), bad(), bad({ ts: inFuture(-2 * HOUR) })]), []);
  assert.deepEqual(await raised([bad(), bad(), bad()]), [['3 failed requests', '500 from Claude: boom']]);
});
