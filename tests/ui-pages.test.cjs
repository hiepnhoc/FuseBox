'use strict';

// Every page of the dashboard, opened whole (tests/support/dashboard.cjs), and what works
// the same on all of them: the lock screen, the live connection, the panel at the side,
// Find anything, what needs you and the keyboard.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, account, accounts, request, overview, settings, usage, plain, inFuture, HOUR } = require('./support/dashboard.cjs');

// Every group of Settings by its address; the folded ones open as they are asked for.
const SETTINGS = ['sharing', 'notifications', 'access', 'look', 'finetune', 'server', 'reach', 'keys', 'cache', 'sizes', 'history', 'notices', 'file'];
// An address and, where it opens one, the panel at the side.
const ROUTES = [['#/home'], ['#/accounts/claude%3Aone', 'account'], ['#/accounts/compat-local%3Athree', 'account'], ['#/clients'], ['#/clients/laptop', 'client'],
  ['#/models'], ['#/models/claude-sonnet-5-6', 'model'], ['#/models/big', 'model'], ['#/activity'], ['#/requests'], ['#/procs'], ['#/settings'],
  ...SETTINGS.map((s) => [`#/settings/${s}`])];
const NONSENSE = /undefined|NaN|\[object |Invalid Date/;

for (const phone of [false, true]) {
  test(`every page opens on a ${phone ? 'phone' : 'desktop'} with sound markup and known endpoints only`, async () => {
    for (const [route, side] of ROUTES) {
      const page = await open(route, { phone });
      assert.deepEqual(page.document.markupErrors, [], route);
      assert.ok(page.text().length > 60, `${route} is empty`);
      assert.doesNotMatch(page.text('body'), NONSENSE, route);
      if (side) {
        assert.equal(page.S.side?.kind, side, `${route} opens its panel`);
        assert.ok(page.text('#drawer').length > 60, `the panel of ${route} is empty`);
      } else assert.equal(page.has('#drawer'), false, route);
      const unknown = page.calls.filter((c) => !(`${c.method} ${c.path.split('?')[0]}` in page.answers) && !c.path.endsWith('/activity'));
      assert.deepEqual(unknown.map((c) => c.path), [], route);
      assert.equal(page.sent().length, 0, `${route} changed something by opening`);
    }
  });
}

test('every group of Settings is on the page its address opens, the folded ones unfolded', async () => {
  for (const id of SETTINGS) {
    const page = await open(`#/settings/${id}`);
    assert.equal(page.S.route, 'config', id);
    const group = page.find(`#settings-${id}`);
    assert.ok(group, `${id} is on the page`);
    assert.ok(page.all(`#settings-${id} [data-setting]`).length > 0, `${id} shows its settings`);
  }
});

test('names from outside are shown as text, never as markup', async () => {
  const bad = '<img src=x onerror=alert(1)>';
  const accs = [account({ label: bad, email: bad, last_error: bad, last_error_id: 'e1', models: [bad] }),
    account({ id: 'compat-x:y', provider: 'openai-compat', kind: 'api-key', group: bad, label: bad, email: null, models: [bad], quota: { windows: [], updated_at: null } })];
  const reqs = [request({ model: bad, account: bad, error: bad, status: 500, session_id: bad, key_label: bad, client: bad, client_app: { name: bad }, routing_reason: bad, routing_warning: bad, source: { ip: bad, via: bad } })];
  const row = usage().combined.breakdowns.model[0];
  const spent = usage();
  Object.assign(spent.facets, { models: [bad], providers: [bad], clients: [{ id: bad, label: bad }] });
  Object.assign(spent.combined.breakdowns, { model: [{ ...row, id: bad, provider: bad }], provider: [{ ...row, id: bad, provider: bad }], client: [{ ...row, id: bad, provider: bad }], account: [{ ...row, id: bad, provider: bad }] });
  const server = {
    'GET /accounts': accs, 'GET /requests': reqs, 'GET /models': [{ id: bad, provider: 'claude', capabilities: {} }], 'GET /usage/dashboard': spent,
    'GET /routes': { routing: 'least-used', session_affinity: true, request_retry: 3, background_model: bad, removed_models: [bad], groups: { [bad]: { models: [bad], balance: false } }, models: { [bad]: [{ account: 'claude:one', upstream: bad, state: 'ready', fallback: false, next: true }] } },
    'GET /config/settings': settings({ 'named-clients': [{ id: 'laptop', label: bad, key: 'fbx_abcdefghijklmnopqrstuvwx' }], 'model-groups': { [bad]: [bad] }, 'proxy-url': bad,
      'claude-api-key': [{ 'api-key': 'made-up-claude', 'base-url': bad, label: bad, prefix: bad, headers: { [bad]: bad } }],
      'openai-compatibility': [{ name: bad, 'base-url': bad, 'api-keys': ['made-up'], models: [{ name: bad, alias: bad }], headers: {} }] }),
    'GET /clients/usage': { clients: {}, last_used: {}, shared_last_used: [], addresses: { laptop: [{ ip: bad, via: bad, requests: 1, first: new Date().toISOString(), last: new Date().toISOString() }] } },
    'GET /push': { subscriptions: [{ id: 's1', label: bad, origin: bad, created_at: new Date().toISOString() }], public_key: null },
  };
  const faults = [{ key: bad, kind: 'error', level: 'err', title: bad, detail: bad, label: bad, account_id: 'claude:one', provider_name: bad }, { key: 'k2', kind: 'storage', level: 'err', title: bad, detail: bad, path: bad }];
  const clean = (page, where) => {
    assert.equal(page.all('img').length, 0, where);
    assert.equal(page.all('[onerror]').length, 0, where);
    assert.deepEqual(page.document.markupErrors, [], where);
  };
  for (const route of ['#/home', '#/accounts/claude%3Aone', '#/accounts/compat-x%3Ay', '#/clients', '#/clients/laptop', '#/models', `#/models/${encodeURIComponent(bad)}`, '#/activity', '#/requests', '#/procs',
    '#/settings', '#/settings/keys', '#/settings/reach', '#/settings/notifications']) {
    const page = await open(route, { server });
    await page.live('faults', faults, { dismissed: [] });
    clean(page, route);
    // Find anything lists the same names.
    await page.key('k', { ctrlKey: true });
    await page.type('#pal-q', 'img');
    clean(page, `${route}, Find anything`);
  }
  // What the server says when it refuses is text too.
  const away = await open('#/home', { server: { 'GET /overview': () => { throw fail(502, bad); } } });
  clean(away, 'a server that is away');
  // A request opened at the side, and its account from there.
  const page = await open('#/requests', { server });
  await page.click('#req-list [data-act="open-side"]');
  assert.equal(page.S.side?.kind, 'request');
  clean(page, 'a request at the side');
  assert.match(page.text('#drawer'), /<img src=x onerror=alert\(1\)>/, 'the name itself is there to read');
});

test('hiding emails and keys hides them on every page', async () => {
  const stored = { key: 'test-key', served: '1', private: '1' };
  const SECRET = /example\.com|fbx_abcdef|made-up-claude|made-up\b|\/home\/me/;
  for (const [route] of ROUTES) {
    const page = await open(route, { stored });
    assert.doesNotMatch(page.text('body'), SECRET, route);
    for (const field of page.all('input')) if (field.type !== 'password') assert.doesNotMatch(field.value || '', SECRET, `${route}, field ${field.id}`);
    await page.key('k', { ctrlKey: true });
    await page.type('#pal-q', 'e');
    assert.doesNotMatch(page.text('body'), SECRET, `${route}, Find anything`);
  }
  // The settings file holds keys in plain text: it is not even asked for.
  const file = await open('#/settings/file', { stored, server: { 'GET /config': { text: 'management-key: very-secret\n', revision: 'r1' } } });
  assert.doesNotMatch(file.text('body'), /very-secret/);
  assert.equal(file.has('#cfg-yaml'), false);
  assert.equal(file.calls.some((c) => c.path === '/config'), false, 'the file stays on the server');
  assert.match(file.text('[data-setting="yaml"]'), /stays hidden while emails and keys are/);
  // A request at the side names its account and client by what they are, not by name.
  const page = await open('#/requests', { stored });
  await page.click('#req-list [data-act="open-side"]');
  assert.equal(page.S.side?.kind, 'request');
  assert.doesNotMatch(page.text('body'), SECRET);
});

test('the switch that hides emails and keys works at once, on what is open', async () => {
  const page = await open('#/accounts/claude%3Aone');
  assert.match(page.text('body'), /one@example\.com/);
  page.find('#view').focus();
  await page.key('.');
  assert.equal(page.S.private, true);
  assert.equal(page.storage.get('fusebox.private'), '1');
  assert.doesNotMatch(page.text('body'), /example\.com/);
  await page.click('[data-act="privacy"]');
  assert.equal(page.S.private, false);
  assert.match(page.text('body'), /one@example\.com/);
});

test('an unknown address opens Home', async () => {
  const page = await open('#/nothing-here');
  assert.equal(page.S.route, 'overview');
  assert.match(page.text('h1'), /Everything is running/);
  await page.go('#/accounts/no-such-account');
  assert.doesNotMatch(page.text('body'), NONSENSE);
  assert.equal(page.has('#drawer'), false, 'no panel for an account that is not there');
  // The addresses of the pages from before the redesign still lead somewhere.
  for (const [old, now] of [['#/overview', 'overview'], ['#/accounts', 'overview'], ['#/usage', 'usage'], ['#/config', 'config'], ['#/config/clients', 'clients'], ['#/config/models', 'models'], ['#/config/routing', 'config']]) {
    assert.equal((await open(old)).S.route, now, old);
  }
});

// ---------------------------------------------------------------- the name

test('the page is called HiBox: its title, its header, and every text that names it', async () => {
  const page = await open('#/home', { language: 'en' });
  assert.equal(page.find('title').textContent, 'HiBox');
  assert.equal(page.find('meta[name="apple-mobile-web-app-title"]').getAttribute('content'), 'HiBox');
  assert.equal(page.find('.brand .wordmark').textContent, '[HiBox]');
  assert.equal(page.find('.brand').getAttribute('aria-label'), 'HiBox home');
  assert.match(page.text('.rail-addr'), /Your HiBox address/);
  for (const route of ['#/clients', '#/models', '#/activity', '#/requests', '#/settings/server', '#/settings/history']) {
    await page.go(route);
    await page.advance(50);
    assert.doesNotMatch(page.text('body'), /Fusebox/, route);
  }
  await page.go('#/settings/server');
  assert.match(page.text(), /Address HiBox listens on/);
  // What is code stays as it is: the header a tool sends, the folder on disk.
  await page.go('#/settings/cache');
  assert.match(page.text(), /x-fusebox-cache-workspace/);
  const phone = await open('#/home', { language: 'en', phone: true });
  assert.equal(phone.find('#mbar .wordmark').textContent, '[HiBox]');
});

// ---------------------------------------------------------------- languages

const words = (page, lang) => page.window.FUSEBOX_I18N[lang].strings;

test('a page is translated as it appears, in Vietnamese and Chinese', async () => {
  for (const [language, code, lang] of [['vi-VN', 'vi', 'vi'], ['zh-CN', 'zh-CN', 'zh']]) {
    const page = await open('#/home', { language });
    const w = words(page, lang);
    assert.equal(page.document.documentElement.lang, code);
    assert.deepEqual(page.all('.tabs a span').map((el) => el.textContent), ['Home', 'Clients', 'Models', 'Activity', 'Settings'].map((name) => w[name]), language);
    assert.equal(page.text('h1'), w['Everything is running'], language);
    assert.notEqual(w.Settings, 'Settings');
    // What a click draws is translated as well, and names and keys are left alone.
    await page.click('[data-act="open-acc"][data-id="claude:one"]');
    await page.click('#drawer [data-act="confirm-delete"]');
    assert.equal(page.find('#drawer [data-act="cancel-delete"]').textContent, w.Keep, language);
    assert.equal(page.find('#drawer [data-act="delete"]').textContent, w.Remove, language);
    assert.match(page.text('#drawer'), /one@example\.com/);
    await page.key('Escape');
    // So is another page, and what is typed into it stays as typed.
    await page.go('#/settings/server');
    assert.equal(page.text('h1'), w.Settings, language);
    assert.equal(page.document.getElementById('setting-host').value, '127.0.0.1');
    assert.doesNotMatch(page.text('#settings-server'), /Address Fusebox listens on|Address HiBox listens on/, `${language}: the fold that opened is translated too`);
  }
});

test('labels that are read aloud are translated; code, data and what is marked as such are not', async () => {
  const page = await open('#/settings/reach', { language: 'vi', server: { 'GET /client-identities': { note: 'Settings' } } });
  const w = words(page, 'vi');
  assert.equal(page.find('.bar [data-act="palette"]').getAttribute('aria-label'), w['Find anything']);
  assert.equal(page.find('[data-act="refresh-page"]').getAttribute('title'), w['Refresh page']);
  assert.equal(page.find('#settings-q').getAttribute('placeholder'), w['Find a setting, by its new or old name']);
  assert.equal(page.find('[data-endpoint]').textContent, '127.0.0.1:8317');
  await page.click('[data-config-act="identity-reload"]');
  assert.match(page.find('[data-setting="client-identities"] pre').textContent, /"note": "Settings"/, 'a <pre> is data');
  // The rules themselves: the same word in four places.
  page.run(`document.getElementById('toast').innerHTML = '<b>Settings</b><pre>Settings</pre><span class="mono">Settings</span><span data-no-i18n>Settings</span><code>Settings</code><i title="Settings" data-text="Settings"></i>'`);
  await page.settle();
  const toast = page.find('#toast');
  assert.deepEqual(toast.children.slice(0, 5).map((el) => el.textContent), [w.Settings, 'Settings', 'Settings', 'Settings', 'Settings']);
  assert.equal(toast.children[5].getAttribute('title'), w.Settings);
  assert.equal(toast.children[5].dataset.text, 'Settings', 'what a button copies is never changed');
  // The settings file is text someone wrote.
  await page.go('#/settings/file');
  await page.settle();
  assert.equal(page.find('#cfg-yaml').value, 'port: 8317\n');
});

test('the page says HiBox in every language', async () => {
  for (const language of ['en', 'vi', 'zh']) {
    for (const route of ['#/home', '#/clients', '#/models', '#/activity', '#/settings/server', '#/settings/reach', '#/settings/history']) {
      const page = await open(route, { language });
      const named = page.all('body *').filter((el) => !el.closest('script, style, code, pre, textarea, kbd, .mono, .code, [data-no-i18n]')).flatMap((el) => el.childNodes).filter((n) => n.data?.includes('Fusebox'));
      assert.deepEqual(named.map((n) => n.data.trim()), [], `${language} ${route}`);
      for (const el of page.all('[title], [placeholder], [aria-label]')) {
        for (const name of ['title', 'placeholder', 'aria-label']) assert.doesNotMatch(el.getAttribute(name) || '', /\bFusebox\b/, `${language} ${route}: ${name}`);
      }
      assert.equal(page.find('.brand .wordmark').textContent, '[HiBox]');
    }
  }
});

test('changing the language is remembered and loads the page anew', async () => {
  const page = await open('#/home', { language: 'vi' });
  await page.key('k', { ctrlKey: true });
  await page.type('#pal-q', 'English');
  await page.key('Enter');
  assert.equal(page.storage.get('fusebox.lang'), 'en');
  assert.equal(page.opened.reloads, 1);
  // Settings has the same choice, with the language the page is in pressed.
  const zh = await open('#/settings/look', { language: 'zh' });
  assert.deepEqual(zh.all('[data-config-act="look-language"]').map((b) => [b.dataset.section, b.textContent, b.getAttribute('aria-pressed')]), [['en', 'English', 'false'], ['vi', 'Tiếng Việt', 'false'], ['zh', '中文', 'true']]);
  await zh.click('[data-config-act="look-language"][data-section="vi"]');
  assert.equal(zh.storage.get('fusebox.lang'), 'vi');
  assert.equal(zh.opened.reloads, 1);
});

test('a saved language wins over the browser’s, and a browser that knows none of them gets English', async () => {
  const saved = await open('#/home', { language: 'zh-CN', stored: { key: 'test-key', served: '1', lang: 'vi' } });
  assert.equal(saved.window.fuseboxLanguage.current, 'vi');
  const other = await open('#/home', { language: 'fr-FR' });
  assert.equal(other.window.fuseboxLanguage.current, 'en');
  assert.equal(other.text('h1'), 'Everything is running');
});

// ---------------------------------------------------------------- lock screen, server away

test('the clock keeps running while the accounts are still on their way', async () => {
  let deliver;
  const page = await open('#/home', { server: { 'GET /accounts': () => new Promise((done) => { deliver = done; }) } });
  await page.advance(2000);
  deliver([account({ label: 'Late account' })]);
  await page.advance(1000);
  assert.match(page.text(), /Late account/);
});

test('a wrong key locks the page, the right one opens and is remembered', async () => {
  const page = await open('#/home', { stored: {}, server: { 'GET /overview': (body, url, { headers }) => { if (headers.authorization !== 'Bearer right') throw fail(401, 'no'); return overview(); } } });
  assert.equal(page.S.locked, 'key');
  assert.equal(page.sockets.length, 0, 'a locked page does not connect');
  assert.match(page.text(), /Dashboard locked/);
  assert.equal(page.document.activeElement.id, 'mk', 'the key can be typed at once');
  assert.equal(page.all('.tabs [aria-current="page"]').length, 0, 'no page is open yet');

  await page.type('form[data-form="unlock"] input', 'wrong');
  await page.submit('form[data-form="unlock"]');
  assert.match(page.text(), /That key was not accepted\./);
  assert.equal(page.storage.get('fusebox.key'), undefined, 'a refused key is not kept');

  await page.type('form[data-form="unlock"] input', ' right ');
  await page.submit('form[data-form="unlock"]');
  assert.equal(page.S.locked, null);
  assert.equal(page.storage.get('fusebox.key'), 'right');
  assert.equal(page.sockets.length, 1);
  assert.match(page.text('h1'), /Everything is running/);
});

test('a page opened from another machine without a key says why it is closed', async () => {
  const page = await open('#/home', { server: { 'GET /overview': () => { throw fail(403, 'remote'); } } });
  assert.equal(page.S.locked, 'remote');
  assert.equal(page.has('form[data-form="unlock"]'), false);
  assert.match(page.text(), /Dashboard is local-only/);
});

test('a server that does not answer is named, with what to do', async () => {
  const page = await open('#/home', { language: 'en', server: { 'GET /overview': () => { throw fail(502, 'bad <gateway>'); } } });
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

test('Home says when the connection is lost, and again when it is back', async () => {
  const page = await open('#/home');
  page.sockets[0].onopen();
  await page.settle();
  assert.match(page.text('#home-live'), /Connected/);
  page.sockets[0].close();
  await page.settle();
  assert.match(page.text('h1'), /isn’t answering/);
  assert.match(page.text(), /Trying to reach it again\. What you see is from before\./);
  await page.advance(1000);
  page.sockets.at(-1).onopen();
  await page.settle();
  assert.match(page.text('h1'), /Everything is running/);
});

test('a request arriving live shows under Requests, and a message that is not JSON is ignored', async () => {
  const page = await open('#/requests');
  await page.live('request', request({ model: 'fresh-model' }));
  await page.advance(1000);
  assert.match(page.text(), /fresh-model/);
  page.sockets[0].onmessage({ data: 'not json' });
  await page.settle();
  assert.match(page.text(), /fresh-model/);
  // Home counts it.
  const home = await open('#/home');
  assert.match(home.text('#home-live'), /0 requests now/);
  await home.live('overview', overview({ active: 1 }));
  await home.advance(1000);
  assert.doesNotMatch(home.text('body'), NONSENSE);
});

// ---------------------------------------------------------------- the panel at the side

test('a row opens its account beside the page; Escape closes it and gives the focus back', async () => {
  const page = await open('#/home');
  const row = '[data-act="open-acc"][data-id="claude:one"]';
  page.find(row).focus();
  await page.click(row);
  assert.equal(page.S.drawer, 'claude:one');
  assert.match(page.text('#drawer'), /one@example\.com/);
  assert.equal(page.find('#drawer').getAttribute('role'), 'dialog');
  assert.equal(page.document.activeElement.dataset.act, 'close-side');
  assert.equal(page.document.body.style.overflow, 'hidden', 'the page under it does not scroll');
  assert.equal(page.hash(), '#/accounts/claude%3Aone', 'the address is the account’s, to share or reload');
  await page.key('Escape');
  assert.equal(page.has('#drawer'), false);
  assert.equal(page.document.body.style.overflow, '');
  assert.equal(page.hash(), '#/home');
  assert.equal(page.document.activeElement.dataset.id, 'claude:one', 'the focus is back on the row');
});

test('Tab stays inside the open panel, and a panel opened from another has a way back', async () => {
  const page = await open('#/requests');
  await page.click('#req-list [data-act="open-side"]');
  assert.equal(page.S.side.kind, 'request');
  const shift = await page.key('Tab', { shiftKey: true });
  assert.equal(shift.defaultPrevented, true, 'before the first control comes the last');
  assert.ok(page.find('#drawer').contains(page.document.activeElement));
  await page.click('#drawer [data-act="open-acc"]');
  assert.equal(page.S.side.kind, 'account');
  assert.ok(page.has('#drawer [data-act="back-side"]'));
  await page.key('Escape');
  assert.equal(page.S.side.kind, 'request', 'Escape goes back one panel');
  await page.key('Escape');
  assert.equal(page.has('#drawer'), false);
});

test('Test shows the answer, or what went wrong', async () => {
  let answer = { ok: true, reply: 'pong', ms: 420, model: 'claude-sonnet-5-6' };
  const page = await open('#/accounts/claude%3Aone', { server: { 'POST /accounts/claude%3Aone/test': () => { if (answer.status) throw answer; return answer; } } });
  await page.click('#drawer [data-act="test"]');
  assert.deepEqual(page.sent().map((c) => c.path), ['/accounts/claude%3Aone/test']);
  assert.match(page.text('#drawer'), /It answered “pong” in 420ms · claude-sonnet-5-6/);
  answer = { ok: false, status: 429, error: 'slow down' };
  page.answers['POST /accounts/claude%3Aone/test'] = answer;
  await page.click('#drawer [data-act="test"]');
  assert.match(page.text('#drawer'), /It failed with 429 · slow down/);
});

test('removing an account from its panel asks first', async () => {
  const page = await open('#/accounts/claude%3Aone', { server: { 'DELETE /accounts/claude%3Aone': { ok: true } } });
  await page.click('#drawer [data-act="confirm-delete"]');
  assert.ok(page.has('#drawer [data-act="delete"]'));
  assert.equal(page.document.activeElement.dataset.act, 'cancel-delete', 'the safe answer has the focus');
  await page.click('#drawer [data-act="cancel-delete"]');
  assert.equal(page.sent().length, 0);
  assert.equal(page.has('#drawer [data-act="delete"]'), false);
  await page.click('#drawer [data-act="confirm-delete"]');
  page.answers['GET /accounts'] = accounts().slice(1);
  await page.click('#drawer [data-act="delete"]');
  await page.reread();
  assert.deepEqual(page.sent().map((c) => `${c.method} ${c.path}`), ['DELETE /accounts/claude%3Aone']);
  assert.equal(page.has('#drawer'), false, 'the removed account does not stay open');
  assert.doesNotMatch(page.text(), /one@example\.com/);
});

// ---------------------------------------------------------------- Find anything and the keyboard

const ask = async (page, words) => { await page.key('k', { ctrlKey: true }); await page.type('#pal-q', words); };
const pick = async (page, words) => { await ask(page, words); await page.key('Enter'); };

test('Find anything finds an account, a client, a model and a setting, by keyboard alone', async () => {
  const page = await open();
  const ctrlK = await page.key('k', { ctrlKey: true });
  assert.equal(ctrlK.defaultPrevented, true);
  assert.equal(page.document.activeElement.id, 'pal-q');
  assert.equal(page.find('.palette').getAttribute('role'), 'dialog');

  await page.type('#pal-q', 'two@example');
  await page.key('Enter');
  assert.equal(page.S.drawer, 'codex:two');
  assert.equal(page.has('.palette'), false);
  await page.key('Escape');
  assert.equal(page.has('#drawer'), false);

  await page.key('/');
  await page.type('#pal-q', 'llama-9');
  await page.key('Enter');
  assert.deepEqual(plain(page.S.side), { kind: 'model', id: 'llama-9' });
  await page.key('Escape');

  await pick(page, 'Laptop');
  assert.deepEqual(plain(page.S.side), { kind: 'client', id: 'laptop' });
  await page.key('Escape');

  await pick(page, 'Tools for agents');
  assert.equal(page.hash(), '#/settings/mcp.enabled');
  assert.equal(page.S.route, 'config');
  await page.advance(10);
  assert.equal(page.document.activeElement.dataset.setting, 'mcp.enabled', 'the setting that was asked for has the focus');

  await page.key('k', { ctrlKey: true });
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

test('Find anything goes to every page and runs its actions', async () => {
  const page = await open();
  for (const [words, route, hash] of [['Clients', 'clients', '#/clients'], ['Models', 'models', '#/models'], ['Activity: cost', 'usage', '#/activity'], ['Activity: requests', 'requests', '#/requests'], ['Settings', 'config', '#/settings'], ['Home', 'overview', '#/home']]) {
    await pick(page, words);
    assert.equal(page.hash(), hash);
    assert.equal(page.S.route, route);
  }
  await pick(page, 'Copy the');
  assert.equal(page.copied.at(-1), 'http://127.0.0.1:8317');
  assert.equal(page.toast(), 'Endpoint copied');
  const theme = page.S.theme;
  await pick(page, 'Theme:');
  assert.notEqual(page.S.theme, theme);
  await pick(page, 'Add a client');
  assert.equal(page.S.side.kind, 'new-client');
  await page.key('Escape');
  await pick(page, 'Try a model');
  assert.equal(page.S.side.kind, 'model', 'a model opens at the side, ready for a question');
  assert.equal(page.document.activeElement.id, 'play-prompt');
  await page.key('Escape');
  await pick(page, 'Add an API key');
  assert.equal(page.S.side.kind, 'connect');
  assert.equal(page.S.panel, 'key');
  await page.key('Escape');
  await pick(page, 'Connect an account');
  assert.equal(page.S.panel, 'connect');
  await page.key('Escape');
  await pick(page, 'Hide emails');
  assert.equal(page.S.private, true);
  await ask(page, 'emails and keys');
  assert.match(page.text('#pal-list'), /Show emails and keys/);
});

test('Find anything offers every other language, each in its own words', async () => {
  const page = await open();
  await ask(page, 'Language');
  const offered = () => page.all('#pal-list [data-pal]').map((el) => [el.querySelector('.lbl').textContent, el.querySelector('.hint').textContent]).filter(([label]) => label.startsWith('Language: '));
  assert.deepEqual(offered(), [['Language: Tiếng Việt', 'Chuyển sang tiếng Việt'], ['Language: 中文', '切换到中文']]);
  await page.key('Escape');
  await pick(page, 'Tiếng Việt');
  assert.equal(page.opened.language, 'vi');
  await pick(page, '中文');
  assert.equal(page.opened.language, 'zh');

  const vi = await open('#/home', { language: 'vi' });
  assert.equal(vi.window.fuseboxLanguage.current, 'vi');
  assert.equal(vi.document.documentElement.lang, 'vi');
  await ask(vi, 'Language');
  assert.deepEqual(vi.all('#pal-list [data-pal] .hint').map((el) => el.textContent).filter((t) => /English|中文/.test(t)), ['Switch to English', '切换到中文']);
});

test('another language waits while there are unsaved settings', async () => {
  const page = await open('#/settings');
  await page.click('[data-setting="session-affinity"] [role="switch"]');
  await pick(page, 'Tiếng Việt');
  assert.equal(page.opened.language, undefined);
  assert.match(page.toast(), /Save or undo your changes first/);
  await page.click('[data-config-act="discard"]');
  await pick(page, 'Tiếng Việt');
  assert.equal(page.opened.language, 'vi');
});

test('single keys work on the page but not while typing', async () => {
  const page = await open('#/requests');
  page.find('#view').focus();
  await page.key('.');
  assert.equal(page.S.private, true);
  assert.equal(page.storage.get('fusebox.private'), '1');
  page.find('#req-filter').focus();
  await page.key('.');
  await page.key('c');
  const slash = await page.key('/');
  assert.equal(page.S.private, true);
  assert.equal(page.S.side, null);
  assert.equal(page.has('.palette'), false);
  assert.equal(slash.defaultPrevented, false, 'a slash typed in a field is a slash');
  page.find('#view').focus();
  await page.key('c');
  assert.equal(page.S.side.kind, 'connect');
  assert.equal(page.S.panel, 'connect');
  assert.equal(page.S.route, 'requests', 'the page under the panel stays');
  await page.key('Escape');
  page.find('#view').focus();
  await page.key('/');
  assert.equal(page.document.activeElement.id, 'pal-q');
});

test('a locked page has no palette', async () => {
  const page = await open('#/home', { server: { 'GET /overview': () => { throw fail(401, 'no') } } });
  await page.key('k', { ctrlKey: true });
  assert.equal(page.has('.palette'), false);
  await page.key('/');
  await page.key('c');
  assert.equal(page.has('.palette'), false);
  assert.equal(page.S.side, null);
});

// ---------------------------------------------------------------- what needs you

const FAULTS = [
  { key: 'pace:claude', kind: 'pace', level: 'warn', title: 'Weekly limit runs out early', provider_name: 'Claude', detail: 'Used fast. Mostly Laptop.', badge: false },
  { key: 'err:two', kind: 'error', level: 'warn', title: 'Refused three times', account_id: 'codex:two', provider_name: 'ChatGPT', detail: 'The provider said no.' },
  { key: 'signin:one', kind: 'signin', level: 'err', title: 'Sign-in expired', account_id: 'claude:one', provider_name: 'Claude' },
  { key: 'cool:two', kind: 'quota', level: 'warn', title: '5-hour limit used up', account_id: 'codex:two', provider_name: 'ChatGPT' },
  { key: 'other', kind: 'provider', level: 'err', title: 'Not about an account' },
];
const needs = (page) => page.all('#home-needs .need h3').map((h) => h.textContent);

test('Home lists what needs you, errors first; one that is hidden can be brought back', async () => {
  const page = await open('#/home', { server: { 'POST /faults/dismiss': { ok: true }, 'POST /faults/restore': { ok: true } } });
  assert.deepEqual(needs(page), []);
  await page.live('faults', FAULTS, { dismissed: [] });
  // A limit that is used up or runs out early comes back by itself: its own row says so.
  assert.deepEqual(needs(page), ['one@example.com was signed out of Claude', 'Refused three times · Codex · two@example.com']);
  assert.match(page.text('h1'), /Running, but two things need you/);
  assert.deepEqual(page.all('[data-needs]').map((b) => [b.textContent, b.hidden]), [['2', false], ['2', false]], 'the Home tab counts them, in the rail and on a phone');

  await page.click('#home-needs [data-act="fault-dismiss"][data-id="signin:one"]');
  assert.deepEqual(plain(page.sent().map((c) => [c.path, c.body])), [['/faults/dismiss', { key: 'signin:one' }]]);
  assert.deepEqual(needs(page), ['Refused three times · Codex · two@example.com']);
  assert.match(page.text('#home-needs'), /1 message hidden until solved\./);
  assert.deepEqual(page.all('[data-needs]').map((b) => b.textContent), ['1', '1']);
  await page.click('#home-needs [data-act="faults-restore"]');
  assert.deepEqual(page.sent().map((c) => c.path), ['/faults/restore']);
  await page.live('faults', FAULTS, { dismissed: [] });
  assert.match(page.text('#home-needs'), /was signed out of Claude/);

  // They are counted on every page, and gone once the server says so.
  await page.go('#/models');
  assert.deepEqual(page.all('[data-needs]').map((b) => b.textContent), ['2', '2']);
  await page.live('faults', [], { dismissed: [] });
  assert.deepEqual(page.all('[data-needs]').map((b) => b.hidden), [true, true]);
  await page.go('#/home');
  assert.deepEqual(needs(page), []);
  assert.match(page.text('h1'), /Everything is running/);
});

test('on a phone what needs you is one line until it is opened', async () => {
  const page = await open('#/home', { phone: true });
  await page.live('faults', FAULTS, { dismissed: [] });
  assert.match(page.text('#home-needs'), /2 things need you/);
  assert.deepEqual(needs(page), []);
  await page.click('#home-needs [data-act="needs-toggle"]');
  assert.equal(needs(page).length, 2);
});

test('a problem opens its account; a used-up limit says when it is back', async () => {
  const used = account({ id: 'codex:two', provider: 'codex', label: 'two@example.com', email: 'two@example.com', cooldowns: { '*': inFuture(HOUR) }, cooldown_kinds: { '*': 'quota' },
    quota: { windows: [{ name: '5h', used: 100, resets_at: inFuture(HOUR) }, { name: 'week', used: 50, resets_at: inFuture(48 * HOUR) }], updated_at: new Date().toISOString() } });
  const page = await open('#/home', { server: { 'GET /accounts': [accounts()[0], used] } });
  await page.live('faults', FAULTS.slice(1), { dismissed: [] });
  await page.click('#home-needs [data-act="open-acc"][data-id="codex:two"]');
  assert.equal(page.hash(), '#/accounts/codex%3Atwo');
  assert.equal(page.S.drawer, 'codex:two');
  assert.match(page.text('#drawer'), /The whole account is paused until/);
  assert.match(page.text('#drawer'), /5-hour Used up resets \d\d:\d\d Full again then/);
  await page.key('Escape');
  assert.match(page.text('.acc-list'), /two@example\.com ChatGPT Paused until \d\d:\d\d 5-hour Used up back \d\d:\d\d/, 'its row on Home says when');
});

test('three failures within the hour raise a problem, two do not, and a cancelled one does not count', async () => {
  const bad = (extra) => request({ status: 500, error: 'boom', ...extra });
  const raised = async (list) => plain((await open('#/requests', { server: { 'GET /requests': list } })).run('alertsList().map((a) => [a.title, a.detail])'));
  assert.deepEqual(await raised([bad(), bad(), bad({ status: 499 })]), []);
  assert.deepEqual(await raised([bad(), bad(), bad({ ts: inFuture(-2 * HOUR) })]), []);
  assert.deepEqual(await raised([bad(), bad(), bad()]), [['3 failed requests', '500 from Claude: boom']]);
});
