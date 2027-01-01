'use strict';

// Clients and their keys, the first run, and the dashboard in other languages, clicked
// through on the whole dashboard (tests/support/dashboard.cjs). How the parts of the
// client list are worked out is in ui-named-clients.test.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, overview, settings, plain } = require('./support/dashboard.cjs');

const act = (page, name, extra = '') => page.click(`[data-config-act="${name}"]${extra}`);
const form = (page, field) => page.submit(page.find(field).closest('form'));
const saved = (page) => plain(page.sent().map((c) => c.body.changes));

async function clients({ values, ...server } = {}) {
  let now = settings(values);
  return open('#/config/clients', { server: {
    'GET /config/settings': () => now,
    'PATCH /config/settings': (body) => (now = { ...now, values: { ...now.values, ...body.changes } }),
    ...server,
  } });
}

test('a client is added with a key of its own, renamed, given a new key and removed', async () => {
  const page = await clients();
  await act(page, 'named-add');
  await page.type('#named-label', 'laptop');
  await form(page, '#named-label');
  assert.match(page.text('#named-clients'), /Another client already has this name/);
  assert.equal(page.sent().length, 0);
  await page.type('#named-label', 'Mac mini');
  await form(page, '#named-label');
  const added = saved(page)[0]['named-clients'][1];
  assert.equal(added.id, 'mac-mini');
  assert.match(added.key, /^fbx_[a-z0-9]{24}$/);
  assert.match(page.text('#config-foot'), /Added Mac mini/);

  const its = '[data-id="mac-mini"]';
  await act(page, 'named-more', its);
  await act(page, 'named-rename', its);
  await page.type('#named-rename', 'Mac');
  await form(page, '#named-rename');
  assert.deepEqual(saved(page)[0]['named-clients'][1], { ...added, label: 'Mac' }, 'the id and the key stay');

  await act(page, 'named-more', its);
  await act(page, 'named-replace', its);
  assert.equal(page.sent().length, 0, 'a new key asks first');
  await act(page, 'named-replace-confirm', its);
  assert.notEqual(saved(page)[0]['named-clients'][1].key, added.key);

  await act(page, 'named-more', its);
  await act(page, 'named-remove', its);
  await act(page, 'named-keep', its);
  await act(page, 'named-remove', its);
  await act(page, 'named-confirm', its);
  assert.deepEqual(saved(page)[0]['named-clients'].map((c) => c.id), ['laptop']);
  assert.match(page.text('#config-foot'), /Removed Mac/);
});

test('a client that could not be saved is not shown as saved', async () => {
  const page = await clients({ 'PATCH /config/settings': () => { throw fail(409, 'The file changed. Reload it.'); } });
  await act(page, 'named-add');
  await page.type('#named-label', 'Mac mini');
  await form(page, '#named-label');
  assert.match(page.text('#config-foot'), /The file changed/);
  assert.equal(page.find('#named-label').value, 'Mac mini', 'the name can be sent again');
  assert.equal(page.has('.named-new'), false);
});

test('limits open filled in; Cancel changes nothing', async () => {
  const page = await clients({ values: { 'named-clients': [{ id: 'laptop', label: 'Laptop', key: 'fbx_x', 'requests-per-minute': 60 }] } });
  await act(page, 'named-more');
  await act(page, 'limits-edit');
  assert.equal(page.find('#limit-requests-per-minute').value, '60');
  await page.type('#limit-requests-per-minute', '90');
  await act(page, 'limits-cancel');
  assert.equal(page.has('#limits-form'), false);
  assert.equal(page.sent().length, 0);
  await act(page, 'limits-edit');
  assert.equal(page.find('#limit-requests-per-minute').value, '60');
  await page.type('#limit-requests-per-minute', '30');
  await form(page, '#limit-requests-per-minute');
  assert.equal(saved(page)[0]['named-clients'][0]['requests-per-minute'], 30);
});

test('a client shows where its key was used from', async () => {
  const now = new Date().toISOString();
  const page = await clients({ 'GET /clients/usage': { clients: {}, last_used: { laptop: now }, shared_last_used: [], addresses: { laptop: [{ ip: '100.64.0.7', via: 'direct', requests: 12, first: now, last: now }] } } });
  await act(page, 'named-more');
  await act(page, 'named-addresses');
  assert.match(page.text('.named-addresses'), /100\.64\.0\.7 .*12 requests/);
});

test('a shared key is removed after a yes', async () => {
  const page = await clients({ values: { 'api-keys': ['sk-shared-one-two', 'sk-shared-three'] } });
  await act(page, 'shared-remove', '[data-index="0"]');
  assert.match(page.text('#shared-keys'), /Tools using it stop working/);
  await act(page, 'shared-confirm');
  assert.deepEqual(saved(page), [{ 'api-keys': ['sk-shared-three'] }]);
  assert.match(page.text('#config-foot'), /Removed the shared key/);
});

test('a client’s setup is copied and downloaded with its own key', async () => {
  const page = await clients();
  await act(page, 'named-setup');
  await page.click('[data-setup="laptop"] [data-act="copy"]');
  assert.match(page.copied.at(-1), /fbx_abcdefghijklmnopqrstuvwx/);
  await page.click('[data-setup="laptop"] [data-act="snippet"][data-id="opencode"]');
  await page.click('[data-setup="laptop"] [data-act="download-setup"]');
  assert.match(page.opened.downloads[0], /fbx_abcdefghijklmnopqrstuvwx/);
  assert.doesNotThrow(() => JSON.parse(page.opened.downloads[0]));
});

for (const phone of [false, true]) {
  test(`the first run shows the endpoint and how to set a client up (${phone ? 'phone' : 'desktop'})`, async () => {
    const page = await open('#/overview', { phone, stored: { key: 'test-key' }, server: {
      'GET /overview': overview({ named_clients: 0, totals: { ...overview().totals, requests: 0, ok: 0 } }), 'GET /requests': [], 'GET /config/settings': settings({ 'named-clients': [] }),
    } });
    assert.match(page.text(), /Main line Endpoint http:\/\/127\.0\.0\.1:8317/);
    assert.match(page.text(), /None required/);
    await page.click('[data-act="snippet"][data-id="curl"]');
    assert.match(page.text('pre.code'), /curl/);
    assert.equal(page.storage.get('fusebox.snippet'), 'curl', 'the choice is remembered');
  });
}

// ---------------------------------------------------------------- usage collection

test('Collection opens beside the Usage page and gives the focus back', async () => {
  const page = await open('#/usage');
  await page.click('[data-usage-act="open-collection"]');
  assert.ok(page.has('#usage-drawer'));
  assert.equal(page.document.body.style.overflow, 'hidden');
  await page.click('#usage-drawer [data-usage-act="close-collection"]');
  assert.equal(page.has('#usage-drawer'), false);
  assert.equal(page.document.activeElement.dataset.usageAct, 'open-collection');
});

// ---------------------------------------------------------------- away and back

test('a page that was away a while reconnects and reads everything again', async (t) => {
  const page = await open('#/overview');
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

test('Tab stays inside an open drawer', async () => {
  const page = await open('#/overview');
  page.run('openDrawer("claude:one")');
  const inside = page.all('#drawer button, #drawer a').filter((el) => !el.disabled);
  inside.at(-1).focus();
  await page.key('Tab');
  assert.ok(page.document.activeElement === inside[0]);
  await page.key('Tab', { shiftKey: true });
  assert.ok(page.document.activeElement === inside.at(-1));
});

// ---------------------------------------------------------------- languages

test('a page is translated as it appears, in Vietnamese and Chinese', async () => {
  for (const [language, code, accountsWord, removeWord] of [['vi-VN', 'vi', /Tài khoản/, /Xóa|Gỡ|Xoá/], ['zh-CN', 'zh-CN', /账号|账户/, /移除|删除/]]) {
    const page = await open('#/overview', { language });
    assert.equal(page.document.documentElement.lang, code);
    await page.go('#/accounts');
    assert.match(page.text(), accountsWord, language);
    // What a click draws is translated as well, and names and keys are left alone.
    await page.click('#acct-list [data-act="confirm-delete"]');
    assert.match(page.text('#acct-list .confirm'), removeWord, language);
    assert.match(page.text('#acct-list'), /one@example\.com/);
  }
});

test('labels that are read aloud are translated, and code is not', async () => {
  const page = await open('#/config/clients', { language: 'vi' });
  await page.click('[data-config-act="named-setup"]');
  const setup = page.find('[data-setup="laptop"]');
  assert.match(setup.querySelector('[data-act="copy"]').getAttribute('aria-label'), /[à-ỹ]/i);
  assert.match(setup.querySelector('pre.code').textContent, /ANTHROPIC_BASE_URL|fbx_/);
  assert.match(setup.querySelector('[data-act="copy"]').dataset.text, /fbx_abcdefghijklmnopqrstuvwx/);
});

test('the page says HiBox in every language', async () => {
  for (const language of ['en', 'vi', 'zh']) {
    for (const route of ['#/overview', '#/config/routing', '#/config/connections', '#/models']) {
      const page = await open(route, { language });
      const words = page.all('body *').filter((el) => !el.closest('script, style, code, pre, textarea, kbd, .mono, .code, [data-no-i18n]')).flatMap((el) => el.childNodes).filter((n) => n.data?.includes('Fusebox'));
      assert.deepEqual(words.map((n) => n.data.trim()), [], `${language} ${route}`);
    }
  }
});

test('changing the language is remembered and loads the page anew', async () => {
  const page = await open('#/overview', { language: 'vi' });
  await page.key('k', { ctrlKey: true });
  await page.type('#pal-q', 'English');
  await page.key('Enter');
  assert.equal(page.storage.get('fusebox.lang'), 'en');
  assert.equal(page.opened.reloads, 1);
});

test('a client’s content is recorded after one click, said on its line, and stopped with another', async () => {
  const page = await clients();
  const its = '[data-id="laptop"]';
  assert.doesNotMatch(page.text('#named-clients'), /Content recorded/);
  await act(page, 'named-more', its);
  assert.match(page.text(`[data-config-act="named-record-content"]${its}`), /^Record content$/);
  await act(page, 'named-record-content', its);
  assert.deepEqual(saved(page), [{ 'named-clients': [{ id: 'laptop', label: 'Laptop', key: 'fbx_abcdefghijklmnopqrstuvwx', 'record-content': true }] }]);
  assert.match(page.text('#config-foot'), /is now kept\. Tell the people who use its key\./);
  assert.match(page.text('#named-clients'), /Content recorded/);
  if (!page.find(`[data-config-act="named-record-content"]${its}`)) await act(page, 'named-more', its);
  assert.match(page.text(`[data-config-act="named-record-content"]${its}`), /^Stop recording content$/);
  await act(page, 'named-record-content', its);
  assert.deepEqual(saved(page), [{ 'named-clients': [{ id: 'laptop', label: 'Laptop', key: 'fbx_abcdefghijklmnopqrstuvwx' }] }], 'the setting is left out, not set to false');
  assert.doesNotMatch(page.text('#named-clients'), /Content recorded/);
});
