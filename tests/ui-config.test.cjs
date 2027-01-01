'use strict';

// The Settings page, clicked through on the whole dashboard (tests/support/dashboard.cjs):
// editing, checking, reviewing and saving settings, HiBox's own switches, and the file itself.
// Model groups, model rules and model limits are settings of the Models page now
// (tests/ui-model-rules.test.cjs, tests/ui-model-routes.test.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, settings, plain } = require('./support/dashboard.cjs');

const field = (page, ...path) => page.document.getElementById(page.run(`configId(${JSON.stringify(path)})`));
const act = (page, name, extra = '') => page.click(`[data-config-act="${name}"]${extra}`);
const foot = (page) => (page.find('#config-foot').hidden ? '' : page.text('#config-foot'));
const press = (page, ...path) => page.click(field(page, ...path));
const row = (page, key) => page.text(`[data-setting="${key}"]`);
const save = (page) => page.key('s', { ctrlKey: true });

// A server that keeps what it is sent, as src/mgmt.rs answers: a dry run shows the file
// before and after, a save returns the settings with a new revision.
async function config(place = '', { values, server, ...more } = {}) {
  let now = settings(values), revision = 1;
  const page = await open(`#/settings/${place}`, { ...more, server: {
    'GET /config/settings': () => now,
    'PATCH /config/settings': (body) => {
      if (body.dry_run) return { before: 'port: 1\n', after: 'port: 2\nhost: x\n' };
      now = { ...now, values: { ...now.values, ...body.changes }, revision: `r${++revision}` };
      return now;
    },
    ...server,
  } });
  return page;
}
const patches = (page) => plain(page.sent().filter((c) => c.path === '/config/settings').map((c) => c.body));

test('an edit is shown as not saved, can be looked at as lines of the file, and is saved with the revision it was made against', async () => {
  const page = await config('server');
  assert.equal(foot(page), '', 'nothing to save, so no bar');
  await page.type(field(page, 'port'), '9000');
  assert.match(foot(page), /1 change not saved/);
  assert.equal(page.text('[data-unsaved-in="server"]'), 'Not saved', 'the folded group says so');
  assert.ok(page.has('.tabs [data-tab="config"] .unsaved-mark'), 'and so does the Settings tab');

  await act(page, 'changes');
  assert.match(page.text('.review'), /2 lines added, 1 line removed/);
  assert.deepEqual(patches(page), [{ revision: 'r1', changes: { port: 9000 }, dry_run: true }]);
  await page.key('Escape');
  assert.equal(page.has('.review'), false);
  assert.equal(field(page, 'port').value, '9000', 'keeping on editing keeps the edit');

  // A new port moves the dashboard: that is said, and asked, before it is saved.
  const saved = await save(page);
  assert.equal(saved.defaultPrevented, true);
  assert.match(page.text('.review'), /After a restart, this dashboard and all your tools need the new address\./);
  assert.equal(page.document.activeElement.dataset.configAct, 'review-save');
  await act(page, 'review-save');
  assert.deepEqual(patches(page).at(-1), { revision: 'r1', changes: { port: 9000 } });
  assert.equal(page.toast(), 'Saved');
  assert.equal(foot(page), '');
  assert.equal(page.has('.tabs [data-tab="config"] .unsaved-mark'), false);
  await page.type(field(page, 'port'), '9001');
  await act(page, 'save');
  assert.equal(patches(page)[0].revision, 'r2');
});

test('a change that needs no second look is saved at once', async () => {
  const page = await config();
  await press(page, 'session-affinity');
  assert.match(foot(page), /1 change not saved/);
  await act(page, 'save');
  assert.equal(page.has('.review'), false);
  assert.deepEqual(patches(page), [{ revision: 'r1', changes: { 'session-affinity': false } }]);
  assert.equal(page.toast(), 'Saved');
  // Switched back, it is what the file says again: nothing to save.
  await press(page, 'session-affinity');
  await press(page, 'session-affinity');
  assert.equal(foot(page), '');
});

test('what the server says about a save is passed on', async () => {
  const page = await config('server');
  page.answers['PATCH /config/settings'] = (body) => (body.dry_run ? { before: '', after: 'a' } : { ...settings({ port: 9000 }), restart_fields: ['port'], restart_required: true, rewritten: true });
  await page.type(field(page, 'port'), '9000');
  await act(page, 'save');
  await act(page, 'review-save');
  assert.match(foot(page), /Saved\. Restart Fusebox to use every change\. The layout of config\.yaml couldn’t be kept, so its comments are gone\. The original is in config\.yaml\.bak\./);
  assert.match(page.text('.notice'), /Restart Fusebox to apply changes to port/);
  await act(page, 'dismiss');
  assert.equal(foot(page), '');
});

test('a save the server refuses keeps the edits and says why', async () => {
  const page = await config('server', { server: { 'PATCH /config/settings': (body) => { if (!body.dry_run) throw fail(409, 'The file changed. Reload it.'); return { before: '', after: 'x' }; } } });
  await page.type(field(page, 'port'), '9000');
  await act(page, 'save');
  await act(page, 'review-save');
  assert.match(foot(page), /The file changed\. Reload it\./);
  assert.ok(page.has('#config-foot [data-config-act="reload"]'), 'the file can be read again from the bar');
  assert.equal(field(page, 'port').value, '9000');
  assert.equal(page.find('#config-foot [data-config-act="save"]').disabled, false);
  page.answers['PATCH /config/settings'] = () => { throw fail(400, 'port: bad'); };
  await act(page, 'save');
  assert.match(foot(page), /port: bad/);
  assert.equal(page.has('.review'), false, 'a refused preview opens nothing');
  assert.equal(field(page, 'port').value, '9000');
});

test('Undo puts the saved values back; reading the file again asks before it drops edits', async () => {
  const page = await config('server');
  await page.type(field(page, 'port'), '9000');
  await act(page, 'discard');
  assert.equal(field(page, 'port').value, '8317');
  assert.equal(foot(page), '');
  await page.type(field(page, 'port'), '9000');
  await page.click('[data-cfg-open="adv:file"] summary');
  await act(page, 'reload');
  assert.match(foot(page), /Reading the file again drops your unsaved changes\./);
  assert.equal(page.document.activeElement.dataset.configAct, 'cancel-reload', 'the safe answer has the focus');
  await act(page, 'cancel-reload');
  assert.equal(field(page, 'port').value, '9000');
  await act(page, 'reload');
  await act(page, 'confirm-reload');
  assert.equal(field(page, 'port').value, '8317');
  assert.equal(foot(page), '');
});

test('settings that cannot be read offer another try', async () => {
  const page = await config('server', { server: { 'GET /config/settings': () => { throw fail(500, 'config.yaml: not YAML'); } } });
  assert.match(page.text(), /config\.yaml: not YAML/);
  page.answers['GET /config/settings'] = settings();
  await act(page, 'reload');
  assert.equal(field(page, 'port').value, '8317');
});

test('a wrong value is refused beside its field, wherever the page was by then', async () => {
  const wrong = [
    ['server', ['port'], '70000', 'Port: Enter a number from 1 to 65535.'],
    ['server', ['host'], '300.1.1.1', 'Enter an IPv4 or IPv6 address.'],
    ['server', ['auth-dir'], ' ', 'Folder for sign-ins: Fill this in.'],
    ['reach', ['request-retry'], '1.5', 'Accounts to try before giving up: Enter a number, 0 or more.'],
    ['reach', ['first-token-timeout-seconds'], '4000', 'Wait for an answer to start: Enter a number from 0 to 3600.'],
    ['finetune', ['session-affinity-idle-seconds'], '0.001', 'Forget a quiet conversation after: Enter 0.0167 or more.'],
    ['finetune', ['provider-session-idle-seconds'], '0', 'Start a new session at the provider after: Enter a number from 0.0167 to 1440.'],
    ['finetune', ['five-hour-reserve-percent'], '101', 'Keep some of the 5-hour limit for running conversations: Enter a number from 0 to 100.'],
    ['reach', ['proxy-url'], 'ftp://x', 'Proxy: Use a complete HTTP, HTTPS or SOCKS5 URL.'],
    ['sizes', ['request-limits', 'text-body-bytes'], '0', 'Largest text request: Enter a number above 0, at most 256.'],
  ];
  for (const [group, path, value, message] of wrong) {
    const page = await config(group);
    await page.type(field(page, ...path), value);
    // From somewhere else, as when the mistake was made a while ago: the fold closed, a search open.
    await page.click(`[data-cfg-open="adv:${group}"] summary`);
    await page.type('#settings-q', 'language');
    assert.equal(field(page, ...path), null, `${path} is out of sight`);
    page.sent();
    await save(page);
    assert.ok(field(page, ...path), `${path}: the page goes to the field`);
    assert.equal(field(page, ...path).getAttribute('aria-invalid'), 'true', String(path));
    assert.ok(page.document.activeElement === field(page, ...path), `${path} has the focus`);
    assert.equal(page.text(`[data-error-for="${field(page, ...path).id}"]`), message.split(': ').at(-1), String(path));
    assert.ok(foot(page).includes(message), `${path}: ${foot(page)}`);
    assert.equal(page.sent().length, 0, `${path}: nothing is sent`);
    assert.equal(page.has('.review'), false);
  }
});

test('right values of the same fields are taken', async () => {
  for (const [group, path, value] of [['server', ['host'], '::1'], ['server', ['host'], '0.0.0.0'], ['reach', ['proxy-url'], 'socks5://127.0.0.1:1080'], ['reach', ['proxy-url'], 'direct'], ['finetune', ['session-affinity-idle-seconds'], '2']]) {
    const page = await config(group);
    await page.type(field(page, ...path), value);
    await act(page, 'save');
    if (page.has('.review')) await act(page, 'review-save');
    const sent = patches(page).at(-1);
    assert.equal(sent.dry_run, undefined, `${path} = ${value}`);
    assert.deepEqual(sent.changes, { [path[0]]: path[0] === 'session-affinity-idle-seconds' ? 7200 : value }, 'hours are kept as seconds');
  }
});

test('switches, choices and what depends on them', async () => {
  const page = await config('finetune');
  assert.match(row(page, 'five-hour-reserve-percent'), /Only for “Resets soonest first”\./);
  assert.equal(field(page, 'banked-reset-policy', 'auto-redeem').disabled, true);
  assert.match(row(page, 'banked-reset-policy.auto-redeem'), /This needs “Resets soonest first” and “Show saved resets” above\./);
  await act(page, 'choice', '[data-value*="smart-quota"]');
  assert.doesNotMatch(row(page, 'five-hour-reserve-percent'), /Only for/);
  assert.equal(page.find('[data-config-act="choice"][data-value*="smart-quota"]').getAttribute('aria-pressed'), 'true');
  await press(page, 'banked-resets');
  assert.equal(field(page, 'banked-reset-policy', 'auto-redeem').disabled, false);
  await press(page, 'banked-resets');
  assert.equal(field(page, 'session-affinity-idle-seconds').disabled, false);
  await press(page, 'session-affinity');
  assert.equal(field(page, 'session-affinity-idle-seconds').disabled, true);
  assert.match(row(page, 'routing'), /Which account gets the next request/);
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes, { routing: 'smart-quota', 'session-affinity': false });
});

test('working hours for starting limits early need days and times that make sense', async () => {
  const page = await config();
  assert.equal(page.has('[data-setting="window-starter.start"]'), false, 'no hours to set while it is off');
  await act(page, 'choice', '[data-path*="window-starter"][data-value*="working-hours"]');
  for (const day of [1, 2, 3, 4, 5]) await act(page, 'window-day', `[data-day="${day}"]`);
  await act(page, 'save');
  assert.match(row(page, 'window-starter.weekdays'), /Choose at least one working day/);
  await act(page, 'window-day', '[data-day="6"]');
  await page.type(field(page, 'window-starter', 'start'), '18:00');
  await act(page, 'save');
  assert.match(row(page, 'window-starter.start'), /Enter a start time different from the end time/);
  await page.type(field(page, 'window-starter', 'start'), '9');
  await act(page, 'save');
  assert.match(row(page, 'window-starter.start'), /Enter a 24-hour time, such as 09:00/);
  assert.equal(patches(page).length, 0);
  await page.type(field(page, 'window-starter', 'start'), '09:00');
  await act(page, 'save');
  const { weekdays, start, mode } = patches(page)[0].changes['window-starter'];
  assert.deepEqual({ weekdays, start, mode }, { weekdays: [6], start: '09:00', mode: 'working-hours' });
});

test('an API key is added with its headers, and what is missing is pointed at', async () => {
  const page = await config('keys');
  const keys = () => page.text('#settings-keys');
  await act(page, 'provider', '[data-provider="gemini"]');
  await act(page, 'add-provider');
  assert.match(page.document.activeElement.id, /gemini-api-key-0-label/);
  await act(page, 'add-header');
  await page.type('[data-header-path]', '');
  await act(page, 'save');
  assert.equal(page.has('.review'), false);
  assert.match(keys(), /Enter an API key\./);
  await page.type(field(page, 'gemini-api-key', 0, 'api-key'), 'made-up');
  await page.type('[data-header-path]', 'X-Team');
  await page.type(field(page, 'gemini-api-key', 0, 'headers', 'X-Team'), 'blue');
  await page.type(field(page, 'gemini-api-key', 0, 'base-url'), 'not a url');
  await act(page, 'save');
  assert.match(keys(), /Use a complete HTTP or HTTPS URL/);
  assert.equal(patches(page).length, 0);
  await page.type(field(page, 'gemini-api-key', 0, 'base-url'), '');
  assert.match(foot(page), /1 change not saved/);
  assert.equal(page.text('[data-unsaved-in="keys"]'), 'Not saved');
  await act(page, 'save');
  const [entry] = patches(page)[0].changes['gemini-api-key'];
  assert.equal(entry['api-key'], 'made-up');
  assert.equal(entry['base-url'], null, 'an empty box means the provider’s own address');
  assert.deepEqual(entry.headers, { 'X-Team': 'blue' });
});

test('a saved key is not on the page until it is asked for', async () => {
  const page = await config('claude-api-key.0');
  const key = () => field(page, 'claude-api-key', 0, 'api-key');
  assert.ok(key(), 'the address of a key opens it');
  assert.equal(key().value, '');
  assert.match(key().getAttribute('placeholder'), /Saved key/);
  assert.doesNotMatch(page.document.body.innerHTML, /made-up-claude/);
  const reveal = '[data-config-act="reveal"][data-path*="claude-api-key"]';
  await page.click(reveal);
  assert.equal(key().value, 'made-up-claude');
  assert.equal(key().type, 'text');
  await page.click(reveal);
  assert.equal(key().type, 'password');
});

test('an OpenAI-compatible provider takes keys, models and aliases, and can be removed', async () => {
  const page = await config('keys');
  const keys = () => page.text('#settings-keys');
  await act(page, 'provider', '[data-provider="compat"]');
  await page.click('[data-cfg-open="openai-compatibility:0"] summary');
  const path = '[data-path*="openai-compatibility"]';
  await act(page, 'add-string', `${path}[data-path*="api-keys"]`);
  await act(page, 'add-alias', path);
  await act(page, 'save');
  assert.match(keys(), /Enter an API key or remove this row/);
  assert.match(keys(), /Enter an upstream model name/);
  await act(page, 'remove', '[data-path*="api-keys\\",1"]');
  await page.type(field(page, 'openai-compatibility', 0, 'models', 1, 'name'), 'org/big');
  await page.type(field(page, 'openai-compatibility', 0, 'models', 1, 'alias'), 'big');
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes['openai-compatibility'][0].models, [{ name: 'llama-9' }, { name: 'org/big', alias: 'big' }]);
  await page.click('.cfg-provider-foot [data-config-act="remove"]');
  assert.match(keys(), /None yet\. OpenRouter, Ollama and other services that work like OpenAI’s go here\./);
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes, { 'openai-compatibility': [] });
});

test('webhooks: added, tested, refused, and shown by host only', async () => {
  let ok = false;
  const page = await config('notifications', { server: { 'POST /push/webhooks/test': () => { if (!ok) throw fail(502, 'HTTP 404 from Discord'); return {}; } } });
  await page.type('#hook-draft', 'discord.com/x');
  await act(page, 'hook-add');
  assert.match(page.text('.hook-add'), /Paste the whole https:\/\/ address the service gave you\./);
  const url = 'https://discord.com/api/webhooks/1/hidden-part';
  await page.type('#hook-draft', url);
  assert.match(page.text('.hook-add'), /Sends as Discord/);
  await page.key('Enter');
  assert.match(page.text('.hook-row'), /Discord ?discord\.com/);
  assert.doesNotMatch(page.text(), /hidden-part/);
  await act(page, 'hook-test');
  assert.match(page.text('.hook-row'), /HTTP 404 from Discord/);
  ok = true;
  await act(page, 'hook-test');
  assert.match(page.text('.hook-row'), /Sent/);
  assert.deepEqual(plain(page.sent().map((c) => [c.path, c.body])), [['/push/webhooks/test', { url }], ['/push/webhooks/test', { url }]]);
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes.notifications.webhooks, [url]);
});

test('learned client versions are shown and can be forgotten', async () => {
  const page = await config('reach', { server: { 'GET /client-identities': { claude: { version: '9.8.7' } }, 'POST /client-identities/reset': { claude: { version: '1.0.0' } } } });
  const versions = () => row(page, 'client-identities');
  await act(page, 'identity-reload');
  assert.match(versions(), /9\.8\.7/);
  await act(page, 'identity-reset');
  assert.match(versions(), /1\.0\.0/);
  page.answers['POST /client-identities/reset'] = () => { throw fail(500, 'cannot forget'); };
  await act(page, 'identity-reset');
  assert.match(versions(), /cannot forget/);
});

test('a new dashboard key is used by this browser from then on', async () => {
  const page = await config('access');
  await page.type(field(page, 'management-key'), 'next-key');
  await act(page, 'save');
  assert.match(page.text('.review'), /Other browsers and tools that use the dashboard have to enter the new key\. This browser stays signed in\./);
  await act(page, 'review-save');
  assert.equal(page.storage.get('fusebox.key'), 'next-key');
  const from = page.calls.length;
  await page.advance(1000);
  assert.ok(page.calls.slice(from).every((c) => c.key === 'next-key'));
  assert.match(page.sockets.at(-1).url, /key=next-key/);
  assert.equal(page.sockets.length, 2, 'the live connection starts again with it');
});

// ---------------------------------------------------------------- HiBox's own settings

test('the MCP switch is under Access and turns the /mcp endpoint on and off', async () => {
  const page = await config('access');
  assert.match(page.text('#settings-access'), /Tools for agents \(MCP\)/);
  assert.match(row(page, 'mcp.enabled'), /at \/mcp which models it can serve/);
  const mcp = () => field(page, 'mcp', 'enabled');
  assert.equal(mcp().getAttribute('role'), 'switch');
  assert.equal(mcp().getAttribute('aria-checked'), 'false', 'off while the file says nothing');
  await press(page, 'mcp', 'enabled');
  assert.equal(mcp().getAttribute('aria-checked'), 'true');
  assert.ok(page.document.activeElement === mcp(), 'the switch keeps the focus');
  assert.match(foot(page), /1 change not saved/);
  // Off again is what the file says: nothing to save, and nothing written about it.
  await press(page, 'mcp', 'enabled');
  assert.equal(foot(page), '');
  assert.equal(page.S.config.values.mcp, undefined);
  await press(page, 'mcp', 'enabled');
  await act(page, 'save');
  assert.deepEqual(patches(page), [{ revision: 'r1', changes: { mcp: { enabled: true } } }]);
  assert.equal(page.toast(), 'Saved');
  assert.equal(mcp().getAttribute('aria-checked'), 'true');
});

test('switching MCP off keeps who may see accounts by name', async () => {
  const page = await config('mcp.enabled', { values: { mcp: { enabled: true, 'account-details': ['laptop'] } } });
  await page.advance(10);
  assert.equal(page.document.activeElement.dataset.setting, 'mcp.enabled', 'its address opens the page at the switch');
  assert.equal(field(page, 'mcp', 'enabled').getAttribute('aria-checked'), 'true');
  await press(page, 'mcp', 'enabled');
  await act(page, 'save');
  assert.deepEqual(patches(page), [{ revision: 'r1', changes: { mcp: { enabled: false, 'account-details': ['laptop'] } } }]);
});

test('a client’s new conversation can start where its cache is', async () => {
  const page = await config('finetune');
  const cache = () => field(page, 'session-affinity-client-cache');
  assert.match(row(page, 'session-affinity-client-cache'), /Start a client’s new conversation where its cache is/);
  assert.equal(cache().getAttribute('aria-checked'), 'false', 'off unless the file says otherwise');
  assert.equal(cache().disabled, false);
  await press(page, 'session-affinity-client-cache');
  assert.equal(cache().getAttribute('aria-checked'), 'true');
  await press(page, 'session-affinity-client-cache');
  assert.equal(foot(page), '', 'on and off again is no change');
  assert.equal(Object.hasOwn(page.S.config.values, 'session-affinity-client-cache'), false);
  await press(page, 'session-affinity-client-cache');
  assert.equal(page.text('[data-unsaved-in="finetune"]'), 'Not saved');
  await act(page, 'save');
  assert.deepEqual(patches(page), [{ revision: 'r1', changes: { 'session-affinity-client-cache': true } }]);
  // Saved as on, it can be switched off again.
  assert.equal(cache().getAttribute('aria-checked'), 'true');
  await press(page, 'session-affinity-client-cache');
  await act(page, 'save');
  assert.deepEqual(patches(page), [{ revision: 'r2', changes: { 'session-affinity-client-cache': false } }]);
});

test('without conversations kept on one account there is no cache to start at', async () => {
  const off = await config('finetune', { values: { 'session-affinity': false } });
  assert.equal(field(off, 'session-affinity-client-cache').disabled, true);
  // One that is on can still be switched off.
  const on = await config('finetune', { values: { 'session-affinity': false, 'session-affinity-client-cache': true } });
  assert.equal(field(on, 'session-affinity-client-cache').disabled, false);
  assert.equal(field(on, 'session-affinity-client-cache').getAttribute('aria-checked'), 'true');
});

test('both HiBox switches are found by their old names', async () => {
  const page = await config();
  const found = async (words) => { await page.type('#settings-q', words); return page.all('#settings-list [data-setting]').map((el) => el.dataset.setting); };
  assert.deepEqual(await found('mcp'), ['mcp.enabled']);
  assert.deepEqual(await found('session-affinity-client-cache'), ['session-affinity-client-cache']);
  assert.ok((await found('tiếng việt')).includes('language'));
});

test('Settings offers Vietnamese beside English and Chinese, and waits for unsaved settings', async () => {
  const page = await config('look');
  const choices = () => page.all('[data-config-act="look-language"]').map((b) => [b.dataset.section, b.textContent, b.getAttribute('aria-pressed')]);
  assert.deepEqual(choices(), [['en', 'English', 'true'], ['vi', 'Tiếng Việt', 'false'], ['zh', '中文', 'false']]);
  await press(page, 'session-affinity');
  await act(page, 'look-language', '[data-section="vi"]');
  assert.equal(page.opened.language, undefined);
  assert.match(foot(page), /Save or undo your changes first; another language loads the page again\./);
  await act(page, 'discard');
  await act(page, 'look-language', '[data-section="en"]');
  assert.equal(page.opened.language, undefined, 'the language it is in already does nothing');
  await act(page, 'look-language', '[data-section="vi"]');
  assert.equal(page.opened.language, 'vi');
});

// ---------------------------------------------------------------- the file itself

test('the file is edited, reviewed and written back; the other settings wait meanwhile', async () => {
  const page = await config('file', { server: { 'PUT /config': { revision: 'r2', restart_required: false } } });
  assert.equal(page.find('#cfg-yaml').value, 'port: 8317\n');
  await page.type('#cfg-yaml', 'port: 9000\n');
  assert.match(foot(page), /The settings file has changes that aren’t saved/);
  assert.ok(page.has('.tabs [data-tab="config"] .unsaved-mark'));
  assert.equal(page.find('[data-setting="session-affinity"]').inert, true, 'the form waits for the file');
  assert.equal(page.find('[data-setting="yaml"]').inert, false);
  await act(page, 'save');
  assert.match(page.text('.review'), /Save the settings file\?/);
  assert.match(page.text('.review'), /1 line added, 1 line removed/);
  await act(page, 'review-save');
  assert.deepEqual(plain(page.sent().map((c) => [c.method, c.path, c.body])), [['PUT', '/config', { text: 'port: 9000\n', revision: 'r1' }]]);
  assert.equal(page.toast(), 'Saved');
  assert.equal(foot(page), '');
  assert.equal(page.find('[data-setting="session-affinity"]').inert, false);
});

test('the file waits while other settings are unsaved', async () => {
  const page = await config('file');
  await press(page, 'session-affinity');
  assert.equal(page.find('#cfg-yaml').readOnly, true);
  assert.equal(page.find('#file-wait').hidden, false);
  assert.match(page.text('#file-wait'), /Save or undo your other changes first\./);
  await act(page, 'discard');
  assert.equal(page.find('#cfg-yaml').readOnly, false);
});

test('a file the server refuses stays as typed; Undo brings the saved one back', async () => {
  const page = await config('file', { server: { 'PUT /config': () => { throw fail(400, 'line 1: expected a number'); } } });
  await page.type('#cfg-yaml', 'port: x\n');
  await act(page, 'save');
  await act(page, 'review-save');
  assert.match(foot(page), /line 1: expected a number/);
  assert.equal(page.find('#cfg-yaml').value, 'port: x\n');
  await act(page, 'discard');
  assert.equal(page.find('#cfg-yaml').value, 'port: 8317\n');
});

test('the browser is asked to warn before a page with unsaved edits closes', async () => {
  const { TestEvent } = require('./support/dom.cjs');
  const page = await config('server');
  const leave = () => { const e = new TestEvent('beforeunload'); page.window.dispatchEvent(e); return e.defaultPrevented; };
  assert.equal(leave(), false);
  await page.type(field(page, 'port'), '9000');
  assert.equal(leave(), true);
});
