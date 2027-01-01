'use strict';

// Clients and their keys, the first run, and the dashboard in other languages, clicked
// through on the whole dashboard (tests/support/dashboard.cjs). How the parts of the
// client list and of a client's panel are worked out is in ui-named-clients.test.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, overview, settings, plain } = require('./support/dashboard.cjs');

const act = (page, name, extra = '') => page.click(`[data-config-act="${name}"]${extra}`);
const saved = (page) => plain(page.sent().map((c) => c.body.changes));
const KEY = 'fbx_abcdefghijklmnopqrstuvwx';

// The Clients page over a server that keeps what is saved, as Fusebox does.
async function clients({ values, hash = '#/clients', ...server } = {}, options = {}) {
  let now = settings(values);
  let revision = 1;
  return open(hash, { ...options, server: {
    'GET /config/settings': () => now,
    'PATCH /config/settings': (body) => (now = { ...now, values: { ...now.values, ...body.changes }, revision: `r${++revision}` }),
    ...server,
  } });
}
const openClient = (page, id = 'laptop') => page.click(`[data-act="open-client"][data-id="${id}"]`);
const rows = (page) => page.all('#clients-list [data-act="open-client"]').map((el) => el.dataset.id);

test('a client is added with a key of its own, renamed, given a new key and removed', async () => {
  const page = await clients();
  await page.click('[data-act="open-side"][data-kind="new-client"]');
  await page.type('#client-new-name', 'laptop');
  await page.submit('#client-new');
  assert.match(page.text('#client-new-error'), /Another client already has this name/);
  assert.equal(page.sent().length, 0);
  await page.type('#client-new-name', 'Mac mini');
  await page.submit('#client-new');
  const added = saved(page)[0]['named-clients'][1];
  assert.equal(added.id, 'mac-mini');
  assert.equal(added.label, 'Mac mini');
  assert.match(added.key, /^fbx_[a-z0-9]{24}$/);
  // The panel is the new client's now: its key in its setup, and a line that waits for it.
  assert.equal(page.hash(), '#/clients/mac-mini');
  assert.match(page.text('#side-title'), /^Mac mini$/);
  assert.match(page.text('#side-body'), /Waiting for the first request/);
  assert.ok(page.text('[data-setup="mac-mini"] pre.code').includes(added.key));
  assert.deepEqual(rows(page), ['laptop', 'mac-mini']);

  await page.type('#client-label', 'Mac');
  await page.submit('#client-name');
  assert.deepEqual(saved(page)[0]['named-clients'][1], { ...added, label: 'Mac' }, 'the id and the key stay');
  assert.match(page.text('#clients-list'), /Mac Not used yet/);

  await act(page, 'named-replace');
  assert.equal(page.sent().length, 0, 'a new key asks first');
  await act(page, 'named-replace-yes');
  const replaced = saved(page)[0]['named-clients'][1];
  assert.notEqual(replaced.key, added.key);
  assert.deepEqual({ ...replaced, key: added.key }, { ...added, label: 'Mac' }, 'and changes nothing else');

  await act(page, 'named-remove');
  await act(page, 'named-keep');
  assert.equal(page.sent().length, 0);
  await act(page, 'named-remove');
  await act(page, 'named-remove-yes');
  assert.deepEqual(saved(page)[0]['named-clients'].map((c) => c.id), ['laptop']);
  assert.equal(page.toast(), 'Removed');
  assert.equal(page.has('#drawer'), false, 'its panel is closed');
  assert.deepEqual(rows(page), ['laptop']);
});

test('a client that could not be saved is not shown as saved', async () => {
  const page = await clients({ 'PATCH /config/settings': () => { throw fail(400, 'The settings file can’t be written.'); } });
  await page.click('[data-act="open-side"][data-kind="new-client"]');
  await page.type('#client-new-name', 'Mac mini');
  await page.submit('#client-new');
  assert.match(page.text('#side-body [data-failed="new"]'), /The settings file can’t be written/);
  assert.equal(page.find('#client-new-name').value, 'Mac mini', 'the name can be sent again');
  assert.deepEqual(rows(page), ['laptop']);
  assert.equal(page.hash(), '#/clients');
});

test('limits open filled in; Undo changes nothing', async () => {
  const page = await clients({ values: { 'named-clients': [{ id: 'laptop', label: 'Laptop', key: 'fbx_x', 'requests-per-minute': 60 }] } });
  await openClient(page);
  assert.equal(page.find('#limit-requests-per-minute').value, '60');
  const undo = '[data-config-act="named-undo"][data-section="limits"]';
  assert.equal(page.find(undo).hidden, true, 'nothing to undo yet');
  await page.type('#limit-requests-per-minute', '90');
  assert.equal(page.find(undo).hidden, false);
  assert.match(page.text('#clients-list'), /Not saved/, 'the list says what is typed and not saved');
  await page.click(undo);
  assert.equal(page.find('#limit-requests-per-minute').value, '60');
  assert.equal(page.sent().length, 0);
  await page.type('#limit-requests-per-minute', '30');
  await page.submit('#client-limits');
  assert.equal(saved(page)[0]['named-clients'][0]['requests-per-minute'], 30);
  assert.equal(page.find('#limit-requests-per-minute').value, '30');
});

test('a client shows where its key was used from', async () => {
  const now = new Date().toISOString();
  const page = await clients({ 'GET /clients/usage': { clients: {}, last_used: { laptop: now }, shared_last_used: [], addresses: { laptop: [{ ip: '100.64.0.7', via: 'direct', requests: 12, first: now, last: now }] } } });
  assert.match(page.text('#clients-list'), /Laptop Used .* from 100\.64\.0\.7/);
  await openClient(page);
  assert.match(page.text('.client-from'), /100\.64\.0\.7 .*12 requests/);
});

test('a key without a name is removed after a yes', async () => {
  const page = await clients({ values: { 'api-keys': ['sk-shared-one-two', 'sk-shared-three'] } });
  assert.deepEqual(rows(page), ['laptop', '~0', '~1']);
  await openClient(page, '~0');
  await act(page, 'named-remove');
  assert.match(page.text('#side-body .client-ask'), /Tools that use it stop working/);
  assert.equal(page.sent().length, 0);
  await act(page, 'named-remove-yes');
  assert.deepEqual(saved(page), [{ 'api-keys': ['sk-shared-three'] }]);
  assert.equal(page.toast(), 'Removed');
  assert.deepEqual(rows(page), ['laptop', '~0']);
});

test('a client’s setup is copied and downloaded with its own key', async () => {
  const page = await clients();
  await openClient(page);
  await page.click('[data-setup="laptop"] [data-act="copy"]');
  assert.ok(page.copied.at(-1).includes(KEY));
  await page.click('[data-setup="laptop"] [data-act="snippet"][data-id="opencode"]');
  await page.click('[data-setup="laptop"] [data-act="download-setup"]');
  assert.ok(page.opened.downloads[0].includes(KEY));
  assert.doesNotThrow(() => JSON.parse(page.opened.downloads[0]));
});

for (const phone of [false, true]) {
  test(`the first run shows how to set a tool up, with no key (${phone ? 'phone' : 'desktop'})`, async () => {
    const page = await open('#/', { phone, stored: { key: 'test-key' }, server: {
      'GET /overview': overview({ named_clients: 0, totals: { ...overview().totals, requests: 0, ok: 0 } }), 'GET /requests': [], 'GET /config/settings': settings({ 'named-clients': [] }),
    } });
    assert.match(page.text(), /Point a tool at Fusebox .* No key is needed yet\./);
    assert.match(page.text('[data-setup] pre.code'), /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:8317/);
    await page.click('[data-act="snippet"][data-id="curl"]');
    assert.match(page.text('[data-setup] pre.code'), /curl/);
    assert.equal(page.storage.get('fusebox.snippet'), 'curl', 'the choice is remembered');
  });
}

// ---------------------------------------------------------------- the panel beside the page

test('a client’s panel opens beside the page and gives the focus back', async () => {
  const page = await clients();
  const row = page.find('[data-act="open-client"][data-id="laptop"]');
  row.focus();
  await openClient(page);
  assert.ok(page.has('#drawer'));
  assert.equal(page.hash(), '#/clients/laptop', 'its address can be shared');
  assert.equal(page.document.body.style.overflow, 'hidden');
  assert.equal(page.document.activeElement.dataset.act, 'close-side');
  await page.click('#drawer [data-act="close-side"]');
  assert.equal(page.has('#drawer'), false);
  assert.equal(page.hash(), '#/clients');
  assert.equal(page.document.body.style.overflow, '');
  assert.equal(page.document.activeElement.dataset.id, 'laptop');
});

test('a client’s address opens its panel', async () => {
  const page = await clients({ hash: '#/clients/laptop' });
  assert.match(page.text('#side-title'), /^Laptop$/);
  assert.ok(page.has('#client-budget'));
});

test('Tab stays inside an open panel', async () => {
  const page = await clients();
  await openClient(page);
  const inside = page.all('#drawer button, #drawer a, #drawer input, #drawer select, #drawer textarea, #drawer summary').filter((el) => !el.disabled && !el.hidden);
  assert.ok(inside.length > 5);
  inside.at(-1).focus();
  await page.key('Tab');
  assert.ok(page.document.activeElement === inside[0]);
  await page.key('Tab', { shiftKey: true });
  assert.ok(page.document.activeElement === inside.at(-1));
});

// ---------------------------------------------------------------- away and back

test('a page that was away a while reconnects and reads everything again', async () => {
  const page = await open('#/');
  const { document } = page;
  const { TestEvent } = require('./support/dom.cjs');
  const show = async (state) => { document.visibilityState = state; document.hidden = state === 'hidden'; document.dispatchEvent(new TestEvent('visibilitychange')); await page.settle(); };
  page.sockets[0].readyState = 1;
  await show('hidden');
  await show('visible');
  assert.equal(page.sockets.length, 1, 'a moment away changes nothing');

  await show('hidden');
  page.run('hiddenAt -= 60000');
  const from = page.calls.length;
  await show('visible');
  await page.advance(300);
  assert.equal(page.sockets.length, 2);
  assert.deepEqual([...new Set(page.calls.slice(from).map((c) => c.path.split('?')[0]))].sort(), ['/accounts', '/models', '/overview', '/requests']);
  await page.advance(20_000);
  assert.equal(page.sockets.length, 2, 'the old connection closing does not start a third');
});

// ---------------------------------------------------------------- languages

test('a page is translated as it appears, in Vietnamese and Chinese', async () => {
  for (const [language, code, clientsWord, removeWord] of [['vi-VN', 'vi', /Thêm một client/, /Xóa|Gỡ|Xoá/], ['zh-CN', 'zh-CN', /添加客户端/, /移除|删除/]]) {
    const page = await clients({}, { language });
    assert.equal(page.document.documentElement.lang, code);
    assert.match(page.text(), clientsWord, language);
    // What a click draws is translated as well, and names and keys are left alone.
    await openClient(page);
    await act(page, 'named-remove');
    assert.match(page.text('#side-body .client-ask'), removeWord, language);
    assert.doesNotMatch(page.text('#side-body .client-ask'), /Tools that use its key stop working/, language);
    assert.match(page.text('#side-body .client-ask'), /Laptop/);
    assert.match(page.text('#side-title'), /^Laptop$/);
  }
});

test('labels that are read aloud are translated, and code is not', async () => {
  const page = await clients({}, { language: 'vi' });
  await openClient(page);
  const setup = page.find('[data-setup="laptop"]');
  assert.match(setup.querySelector('[data-act="copy"]').getAttribute('aria-label'), /[à-ỹ]/i);
  assert.match(setup.querySelector('pre.code').textContent, /ANTHROPIC_BASE_URL|fbx_/);
  assert.ok(setup.querySelector('[data-act="copy"]').dataset.text.includes(KEY));
  // What is written in a limit's own words stays as the config reads it.
  assert.equal(page.find('#limit-limits').getAttribute('placeholder'), '$2 every 5h\n$20 every week\n5M tokens every day');
});

test('the page says HiBox in every language', async () => {
  for (const language of ['en', 'vi', 'zh']) {
    for (const route of ['#/', '#/clients', '#/clients/laptop', '#/models', '#/activity', '#/settings']) {
      const page = await open(route, { language });
      const words = page.all('body *').filter((el) => !el.closest('script, style, code, pre, textarea, kbd, .mono, .code, [data-no-i18n]')).flatMap((el) => el.childNodes).filter((n) => n.data?.includes('Fusebox'));
      assert.deepEqual(words.map((n) => n.data.trim()), [], `${language} ${route}`);
    }
  }
});

test('changing the language is remembered and loads the page anew', async () => {
  const page = await open('#/', { language: 'vi' });
  await page.key('k', { ctrlKey: true });
  await page.type('#pal-q', 'English');
  await page.key('Enter');
  assert.equal(page.storage.get('fusebox.lang'), 'en');
  assert.equal(page.opened.reloads, 1);
});

// ---------------------------------------------------------------- HiBox: recording, limits, finding, the proxy's own tools

test('a client’s content is recorded after one click, said on its line, and stopped with another', async () => {
  const page = await clients();
  await openClient(page);
  const button = '[data-config-act="named-record-content"]';
  assert.doesNotMatch(page.text('#clients-list'), /Content recorded/);
  assert.equal(page.find(button).getAttribute('aria-checked'), 'false');
  assert.match(page.text(`#${page.find(button).getAttribute('aria-labelledby')}`), /^Record content$/);
  await page.click(button);
  assert.deepEqual(saved(page), [{ 'named-clients': [{ id: 'laptop', label: 'Laptop', key: KEY, 'record-content': true }] }]);
  assert.match(page.toast(), /is now kept\. Tell the people who use its key\./);
  assert.match(page.text('#clients-list'), /Laptop Not used yet Content recorded/);
  assert.equal(page.find(button).getAttribute('aria-checked'), 'true');
  await page.click(button);
  assert.deepEqual(saved(page), [{ 'named-clients': [{ id: 'laptop', label: 'Laptop', key: KEY }] }], 'the setting is left out, not set to false');
  assert.match(page.toast(), /no longer recorded/);
  assert.doesNotMatch(page.text('#clients-list'), /Content recorded/);
});

test('a limit written wrong opens More limits, says which line, and sends nothing; written right it is saved', async () => {
  const page = await clients();
  await openClient(page);
  const fold = () => page.find('#client-limits').closest('details');
  assert.equal(fold().hasAttribute('open'), false);
  await page.type('#limit-limits', '$2 every 5h\n$20 every fortnight');
  await page.type('#limit-max-parallel', '2');
  await page.submit('#client-limits');
  assert.equal(page.sent().length, 0);
  assert.equal(fold().hasAttribute('open'), true, 'the part with the mistake is open');
  assert.match(page.text('#side-body [data-failed="limits"]'), /^Limits, line 2: write it as “\$2 every 5h”, “5M tokens every day” or “500 requests every week”\.$/);
  assert.equal(page.document.activeElement.id, 'limit-limits');
  assert.equal(page.find('#limit-limits').value, '$2 every 5h\n$20 every fortnight', 'what was typed stays');

  await page.type('#limit-limits', '$2 every 5h\n5M tokens every day on claude-opus-*');
  await page.type('#limit-boost', '$10 until 2027-03-31');
  await page.submit('#client-limits');
  assert.deepEqual(saved(page), [{ 'named-clients': [{ id: 'laptop', label: 'Laptop', key: KEY,
    limits: [{ usd: 2, every: '5h' }, { tokens: 5000000, every: 'day', models: ['claude-opus-*'] }], 'max-parallel': 2, boost: { usd: 10, until: '2027-03-31' } }] }]);
  assert.equal(page.has('#side-body [data-failed="limits"]'), false);
  assert.equal(page.find('#limit-limits').value, '$2 every 5h\n5000000 tokens every day on claude-opus-*', 'the field reads as it was saved');
  assert.match(page.text('#side-body'), /More limits 3 set/);
});

test('each limit of a client shows its use and a bar, in the list and in its panel', async () => {
  const usage = { clients: {}, last_used: {}, shared_last_used: [], limits: { strict: false, timezone: 'Asia/Ho_Chi_Minh', windows: 'ready' }, running: { laptop: 1 },
    windows: { laptop: [{ unit: 'usd', every: '5h', limit: 2, used: 1.2, percent: 60, reached: false }, { unit: 'tokens', every: 'day', limit: 5000000, used: 5100000, percent: 102, reached: true, resets_at: new Date(Date.now() + 3600e3).toISOString() }] } };
  const page = await clients({ values: { 'named-clients': [{ id: 'laptop', label: 'Laptop', key: KEY, limits: [{ usd: 2, every: '5h' }, { tokens: 5000000, every: 'day' }], 'max-parallel': 3 }] }, 'GET /clients/usage': usage });
  for (const where of ['#clients-list', '#side-body']) {
    if (where === '#side-body') await openClient(page);
    assert.match(page.text(where), /60% \$1\.20 of \$2\.00 in 5 hours/, where);
    assert.match(page.text(where), /102% 5\.1M of 5M tokens today \(spent\) resets /, where);
    assert.match(page.text(where), /1 of 3 at once/, where);
    const bars = page.all(`${where} .client-win [role="meter"]`);
    assert.deepEqual(bars.map((b) => [b.getAttribute('aria-valuenow'), b.className.trim()]), [['60', 'lbar'], ['100', 'lbar err']], where);
  }
  assert.match(page.text('#side-body'), /Days, weeks and months start in this time zone: Asia\/Ho_Chi_Minh/);
});

test('with many clients the list is searched and put in order without leaving the field', async () => {
  const names = ['Build server', 'Laptop', 'Desktop', 'Phone', 'CI runner', 'Whombat'];
  const list = names.map((label) => ({ id: label.toLowerCase().replace(/ /g, '-'), label, key: `fbx_${label.length}abcdefghijklmnop` }));
  const page = await clients({ values: { 'named-clients': list } });
  assert.deepEqual(rows(page), list.map((c) => c.id));
  page.find('#client-find').focus();
  await page.type('#client-find', 'top');
  assert.deepEqual(rows(page), ['laptop', 'desktop']);
  assert.equal(page.document.activeElement.id, 'client-find', 'typing goes on where it was');
  assert.equal(page.find('#client-find').value, 'top');
  await page.type('#client-order', 'name');
  assert.deepEqual(rows(page), ['desktop', 'laptop'], 'found and in order at once');
  assert.equal(page.find('#client-order').value, 'name');
  await page.type('#client-find', 'no such client');
  assert.deepEqual(rows(page), []);
  assert.match(page.text('#clients-list'), /6 keys .* No client matches\./);
  await page.type('#client-find', '');
  assert.deepEqual(rows(page), ['build-server', 'ci-runner', 'desktop', 'laptop', 'phone', 'whombat']);
  assert.equal(page.sent().length, 0, 'looking changes nothing');
  // A found client opens as any other.
  await openClient(page, 'phone');
  assert.match(page.text('#side-title'), /^Phone$/);
});

test('a few clients need no search field', async () => {
  const page = await clients();
  assert.equal(page.has('#client-find'), false);
  assert.equal(page.has('#client-order'), false);
});

test('a setup also shows how the tool adds the proxy’s own tools, once asked, with the client’s key', async () => {
  const page = await clients({ values: { mcp: { enabled: true } } });
  await openClient(page);
  const block = '[data-setup="laptop"] .setup-mcp';
  assert.equal(page.find(`${block} [data-act="setup-mcp"]`).getAttribute('aria-expanded'), 'false');
  assert.equal(page.has(`${block} pre.code`), false);
  await page.click(`${block} [data-act="setup-mcp"]`);
  assert.equal(page.find(`${block} [data-act="setup-mcp"]`).getAttribute('aria-expanded'), 'true');
  assert.equal(page.document.activeElement.dataset.act, 'setup-mcp', 'the button keeps the focus');
  assert.equal(page.storage.get('fusebox.setup-mcp'), '1', 'and the next setup opens with it');
  assert.match(page.text(`${block} pre.code`), new RegExp(`claude plugin install hibox .* --config url=http://127\\.0\\.0\\.1:8317 --config key=${KEY}`));
  assert.doesNotMatch(page.text(block), /MCP endpoint is off/);
  await page.click(`${block} [data-act="copy"]`);
  assert.match(page.copied.at(-1), new RegExp(`claude mcp add --transport http --scope user hibox http://127\\.0\\.0\\.1:8317/mcp --header 'Authorization: Bearer ${KEY}'`));

  // It follows the tool that is chosen: a file for Cursor, which names a variable and not the key.
  await page.type('[data-setup="laptop"] .snip-more', 'cursor');
  await page.change('[data-setup="laptop"] .snip-more', 'cursor');
  assert.match(page.text(`${block} pre.code`), /"Authorization": "Bearer \$\{env:HIBOX_KEY\}"/);
  await page.click(`${block} [data-act="download-setup"]`);
  assert.deepEqual(JSON.parse(page.opened.downloads.at(-1)).mcpServers.hibox, { url: 'http://127.0.0.1:8317/mcp', headers: { Authorization: 'Bearer ${env:HIBOX_KEY}' } });
  assert.ok(!page.opened.downloads.at(-1).includes(KEY));

  await page.click(`${block} [data-act="setup-mcp"]`);
  assert.equal(page.has(`${block} pre.code`), false);
  assert.equal(page.storage.get('fusebox.setup-mcp'), '0');
});

test('the setup says when the proxy’s own tools are switched off, and where to switch them on', async () => {
  const page = await clients({}, { stored: { key: 'test-key', served: '1', 'setup-mcp': '1' } });
  await openClient(page);
  assert.match(page.text('[data-setup="laptop"] .setup-mcp'), /The MCP endpoint is off here\. Switch it on in Settings/);
  assert.equal(page.find('[data-setup="laptop"] .setup-mcp .setup-warn a').getAttribute('href'), '#/settings/mcp.enabled');
});
