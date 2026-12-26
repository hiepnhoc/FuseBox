'use strict';

// The Config page, clicked through on the whole dashboard (tests/support/dashboard.cjs):
// editing, checking, reviewing and saving settings, and the file itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, settings, plain } = require('./support/dashboard.cjs');

const field = (page, ...path) => page.document.getElementById(page.run(`configId(${JSON.stringify(path)})`));
const act = (page, name, extra = '') => page.click(`[data-config-act="${name}"]${extra}`);
const foot = (page) => page.text('#config-foot');
const press = (page, ...path) => page.click(field(page, ...path));

// A server that keeps what it is sent, as src/mgmt.rs answers: a dry run shows the file
// before and after, a save returns the settings with a new revision.
async function config(section, { values, server, ...more } = {}) {
  let now = settings(values), revision = 1;
  const page = await open(`#/config/${section}`, { ...more, server: {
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

test('an edit is previewed, reviewed and saved with the revision it was made against', async () => {
  const page = await config('server');
  assert.match(foot(page), /Changes are saved to your config file/);
  assert.equal(page.find('#config-foot [data-config-act="save"]').disabled, true);
  await page.type(field(page, 'port'), '9000');
  assert.match(foot(page), /1 setting has unsaved changes/);
  assert.ok(page.find('.cfg-nav [data-section="server"] .cfg-dot').classList.contains('on'));

  await act(page, 'save');
  assert.match(page.text('.review'), /2 lines added, 1 line removed/);
  assert.deepEqual(patches(page), [{ revision: 'r1', changes: { port: 9000 }, dry_run: true }]);
  await page.key('Escape');
  assert.equal(page.has('.review'), false);
  assert.equal(field(page, 'port').value, '9000', 'keeping on editing keeps the edit');

  const save = await page.key('s', { ctrlKey: true });
  assert.equal(save.defaultPrevented, true);
  await act(page, 'review-save');
  assert.deepEqual(patches(page).at(-1), { revision: 'r1', changes: { port: 9000 } });
  assert.match(foot(page), /Saved and applied/);
  await page.type(field(page, 'port'), '9001');
  await act(page, 'save');
  assert.equal(patches(page)[0].revision, 'r2');
});

test('what the server says about a save is passed on', async () => {
  const page = await config('server');
  page.answers['PATCH /config/settings'] = (body) => (body.dry_run ? { before: '', after: 'a' } : { ...settings({ port: 9000 }), restart_fields: ['port'], restart_required: true, rewritten: true });
  await page.type(field(page, 'port'), '9000');
  await act(page, 'save');
  await act(page, 'review-save');
  assert.match(foot(page), /Some changes need a server restart\. This file's layout couldn't be kept/);
  assert.match(page.text('.banner'), /Restart Fusebox to apply changes to port/);
});

test('a save the server refuses keeps the edits and says why', async () => {
  const page = await config('server', { server: { 'PATCH /config/settings': (body) => { if (!body.dry_run) throw fail(409, 'The file changed. Reload it.'); return { before: '', after: 'x' }; } } });
  await page.type(field(page, 'port'), '9000');
  await act(page, 'save');
  await act(page, 'review-save');
  assert.match(foot(page), /The file changed\. Reload it\./);
  assert.equal(field(page, 'port').value, '9000');
  assert.equal(page.find('#config-foot [data-config-act="save"]').disabled, false);
  page.answers['PATCH /config/settings'] = () => { throw fail(400, 'port: bad'); };
  await act(page, 'save');
  assert.match(foot(page), /port: bad/);
  assert.equal(page.has('.review'), false, 'a refused preview opens nothing');
});

test('Discard puts the saved values back; Reload asks before it drops edits', async () => {
  const page = await config('server');
  await page.type(field(page, 'port'), '9000');
  await act(page, 'discard');
  assert.equal(field(page, 'port').value, '8317');
  await page.type(field(page, 'port'), '9000');
  await act(page, 'reload');
  assert.match(page.text('.banner'), /Reloading will discard your unsaved changes/);
  await act(page, 'cancel-reload');
  assert.equal(field(page, 'port').value, '9000');
  await act(page, 'reload');
  await act(page, 'confirm-reload');
  assert.equal(field(page, 'port').value, '8317');
});

test('settings that cannot be read offer another try', async () => {
  const page = await config('server', { server: { 'GET /config/settings': () => { throw fail(500, 'config.yaml: not YAML'); } } });
  assert.match(page.text(), /config\.yaml: not YAML/);
  page.answers['GET /config/settings'] = settings();
  await act(page, 'reload');
  assert.equal(field(page, 'port').value, '8317');
});

test('a wrong value is refused beside its field, in the section that shows it', async () => {
  const wrong = [
    ['server', ['port'], '70000', 'Enter a port between 1 and 65535.'],
    ['server', ['host'], '300.1.1.1', 'Enter an IPv4 or IPv6 address.'],
    ['server', ['auth-dir'], ' ', 'Enter a credentials directory.'],
    ['routing', ['request-retry'], '1.5', 'Enter a nonnegative whole number.'],
    ['routing', ['first-token-timeout-seconds'], '4000', 'Enter 0 to 3600 seconds.'],
    ['routing', ['session-affinity-idle-seconds'], '5', 'Enter at least 60 seconds.'],
    ['routing', ['provider-session-idle-seconds'], '0', 'Enter 1 to 86400 seconds.'],
    ['connections', ['proxy-url'], 'ftp://x', 'Use a complete HTTP, HTTPS or SOCKS5 URL.'],
  ];
  for (const [section, path, value, message] of wrong) {
    const page = await config(section);
    await page.type(field(page, ...path), value);
    // From another section, as when the mistake was made a while ago.
    await act(page, 'section', '[data-section="diagnostics"]');
    page.sent();
    await act(page, 'save');
    assert.equal(page.S.config.section, section, `${path}: the page goes to the field`);
    assert.equal(field(page, ...path).getAttribute('aria-invalid'), 'true', String(path));
    assert.ok(page.document.activeElement === field(page, ...path), `${path} has the focus`);
    assert.match(foot(page), new RegExp(message.replace(/[.]/g, '\\.')), String(path));
    assert.equal(page.sent().length, 0, `${path}: nothing is sent`);
  }
});

test('right values of the same fields are taken', async () => {
  for (const [section, path, value] of [['server', ['host'], '::1'], ['server', ['host'], '0.0.0.0'], ['connections', ['proxy-url'], 'socks5://127.0.0.1:1080'], ['connections', ['proxy-url'], 'direct']]) {
    const page = await config(section);
    await page.type(field(page, ...path), value);
    await act(page, 'save');
    assert.ok(page.has('.review'), `${path} = ${value}`);
  }
});

test('a wrong model name goes to its provider’s rules', async () => {
  const page = await config('models');
  await act(page, 'oauth-provider', '[data-provider="codex"]');
  await act(page, 'add-string', '[data-path*="extra-models"]');
  await page.type(field(page, 'extra-models', 'codex', 0), 'gpt 7!');
  await act(page, 'oauth-provider', '[data-provider="claude"]');
  await act(page, 'section', '[data-section="server"]');
  await act(page, 'save');
  assert.equal(page.S.config.section, 'models');
  assert.ok(page.document.activeElement === field(page, 'extra-models', 'codex', 0));
  await page.type(field(page, 'extra-models', 'codex', 0), 'gpt-7');
  await act(page, 'save');
  assert.deepEqual(patches(page).at(-1).changes, { 'extra-models': { codex: ['gpt-7'] } });
});

test('switches, choices and what depends on them', async () => {
  const page = await config('routing');
  assert.ok(!field(page, 'five-hour-reserve-percent'));
  await act(page, 'choice', '[data-value*="smart-quota"]');
  assert.ok(field(page, 'five-hour-reserve-percent'), 'smart balancing has a reserve');
  await press(page, 'session-affinity');
  assert.equal(field(page, 'session-affinity-idle-seconds').disabled, true);
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes, { routing: 'smart-quota', 'session-affinity': false });
});

test('working hours for idle windows need days and times that make sense', async () => {
  const page = await config('routing');
  await act(page, 'choice', '[data-path*="window-starter"][data-value*="working-hours"]');
  for (const day of [1, 2, 3, 4, 5]) await act(page, 'window-day', `[data-day="${day}"]`);
  await act(page, 'save');
  assert.match(page.text('.cfg-content'), /Choose at least one working day/);
  await act(page, 'window-day', '[data-day="6"]');
  await page.type(field(page, 'window-starter', 'start'), '18:00');
  await act(page, 'save');
  assert.match(page.text('.cfg-content'), /Enter a start time different from the end time/);
  await page.type(field(page, 'window-starter', 'start'), '9');
  await act(page, 'save');
  assert.match(page.text('.cfg-content'), /Enter a 24-hour time, such as 09:00/);
  await page.type(field(page, 'window-starter', 'start'), '09:00');
  await act(page, 'save');
  const { weekdays, start, mode } = patches(page)[0].changes['window-starter'];
  assert.deepEqual({ weekdays, start, mode }, { weekdays: [6], start: '09:00', mode: 'working-hours' });
});

test('model groups are added, renamed, filled, spread and removed', async () => {
  const page = await config('routing');
  await act(page, 'group-add');
  assert.equal(page.all('[data-group-name]').at(-1).value, 'group-2');
  await act(page, 'save');
  assert.match(page.text(), /Give the group group-2 a name without spaces and at least one model/);
  await page.type(page.all('[data-group-models]').at(-1), 'gpt-6-luna, llama-9,');
  await page.type(page.all('[data-group-name]').at(-1), 'big');
  assert.equal(page.all('[data-group-name]').at(-1).validationMessage, 'Use a unique name without spaces.');
  await page.type(page.all('[data-group-name]').at(-1), 'fast');
  await act(page, 'group-balance', '[data-name="fast"]');
  await act(page, 'group-remove', '[data-name="big"]');
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes, { 'model-groups': { fast: { models: ['gpt-6-luna', 'llama-9'], balance: true } } });
});

test('an API key is added with its headers, and what is missing is pointed at', async () => {
  const page = await config('providers');
  await act(page, 'provider', '[data-provider="gemini"]');
  await act(page, 'add-provider');
  assert.match(page.document.activeElement.id, /gemini-api-key-0-label/);
  await act(page, 'add-header');
  await page.type('[data-header-path]', '');
  await act(page, 'save');
  assert.equal(page.has('.review'), false);
  assert.match(page.text('.cfg-content'), /Enter an API key\./);
  await page.type(field(page, 'gemini-api-key', 0, 'api-key'), 'made-up');
  await page.type('[data-header-path]', 'X-Team');
  await page.type(field(page, 'gemini-api-key', 0, 'headers', 'X-Team'), 'blue');
  await page.type(field(page, 'gemini-api-key', 0, 'base-url'), 'not a url');
  await act(page, 'save');
  assert.match(page.text('.cfg-content'), /Use a complete HTTP or HTTPS URL/);
  await page.type(field(page, 'gemini-api-key', 0, 'base-url'), '');
  await act(page, 'save');
  const [entry] = patches(page)[0].changes['gemini-api-key'];
  assert.equal(entry['api-key'], 'made-up');
  assert.equal(entry['base-url'], null, 'an empty box means the provider’s own address');
  assert.deepEqual(entry.headers, { 'X-Team': 'blue' });
});

test('a saved key is not on the page until it is asked for', async () => {
  const page = await config('providers');
  const key = () => field(page, 'claude-api-key', 0, 'api-key');
  assert.equal(key().value, '');
  assert.match(key().getAttribute('placeholder'), /Saved key/);
  const reveal = '[data-config-act="reveal"][data-path*="claude-api-key"]';
  await page.click(reveal);
  assert.equal(key().value, 'made-up-claude');
  assert.equal(key().type, 'text');
  await page.click(reveal);
  assert.equal(key().type, 'password');
});

test('an OpenAI-compatible provider takes keys, models and aliases, and can be removed', async () => {
  const page = await config('providers');
  await act(page, 'provider', '[data-provider="compat"]');
  const path = '[data-path*="openai-compatibility"]';
  await act(page, 'add-string', `${path}[data-path*="api-keys"]`);
  await act(page, 'add-alias', path);
  await act(page, 'save');
  assert.match(page.text('.cfg-content'), /Enter an API key or remove this row/);
  assert.match(page.text('.cfg-content'), /Enter an upstream model name/);
  await act(page, 'remove', '[data-path*="api-keys\\",1"]');
  await page.type(field(page, 'openai-compatibility', 0, 'models', 1, 'name'), 'org/big');
  await page.type(field(page, 'openai-compatibility', 0, 'models', 1, 'alias'), 'big');
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes['openai-compatibility'][0].models, [{ name: 'llama-9' }, { name: 'org/big', alias: 'big' }]);
  await act(page, 'review-cancel');
  await page.click('.cfg-provider-foot [data-config-act="remove"]');
  assert.match(page.text(), /No compatible providers configured/);
});

test('webhooks: added, tested, refused, and shown by host only', async () => {
  let ok = false;
  const page = await config('notifications', { server: { 'POST /push/webhooks/test': () => { if (!ok) throw fail(502, 'HTTP 404 from Discord'); return {}; } } });
  await page.type('#hook-draft', 'discord.com/x');
  await act(page, 'hook-add');
  assert.match(page.text('.hook-add'), /Paste the full https:\/\/ URL/);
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
  page.sent();
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes.notifications.webhooks, [url]);
});

test('model limits written by hand can be added and taken away', async () => {
  const page = await config('models');
  page.find('#metadata-model').value = 'llama-9';
  await act(page, 'metadata-add');
  await page.type(field(page, 'model-capabilities', 'llama-9', 'context_window'), '32000');
  await act(page, 'save');
  assert.deepEqual(patches(page)[0].changes, { 'model-capabilities': { 'llama-9': { context_window: 32000 } } });
  await act(page, 'review-cancel');
  await act(page, 'metadata-remove');
  assert.equal(page.find('#config-foot [data-config-act="save"]').disabled, true, 'back to what is saved');
});

test('learned client versions are shown and can be forgotten', async () => {
  const page = await config('connections', { server: { 'GET /client-identities': { claude: { version: '9.8.7' } }, 'POST /client-identities/reset': { claude: { version: '1.0.0' } } } });
  await act(page, 'identity-reload');
  assert.match(page.text('.cfg-content'), /9\.8\.7/);
  await act(page, 'identity-reset');
  assert.match(page.text('.cfg-content'), /1\.0\.0/);
  page.answers['POST /client-identities/reset'] = () => { throw fail(500, 'cannot forget'); };
  await act(page, 'identity-reset');
  assert.match(page.text('.cfg-content'), /cannot forget/);
});

test('a new dashboard key is used by this browser from then on', async () => {
  const page = await config('access');
  await page.type(field(page, 'management-key'), 'next-key');
  await act(page, 'save');
  await act(page, 'review-save');
  assert.equal(page.storage.get('fusebox.key'), 'next-key');
  const from = page.calls.length;
  await page.advance(1000);
  assert.ok(page.calls.slice(from).every((c) => c.key === 'next-key'));
  assert.match(page.sockets.at(-1).url, /key=next-key/);
  assert.equal(page.sockets.length, 2, 'the live connection starts again with it');
});

// ---------------------------------------------------------------- the file itself

test('the file is edited, reviewed and written back; leaving it unsaved is refused', async () => {
  const page = await config('yaml', { server: { 'PUT /config': { revision: 'r2', restart_required: false } } });
  await page.type('#cfg-yaml', 'port: 9000\n');
  assert.match(foot(page), /The file has unsaved changes/);
  await act(page, 'section', '[data-section="server"]');
  assert.match(foot(page), /Save or revert the file first/);
  assert.equal(page.S.config.section, 'yaml');
  await act(page, 'save');
  assert.match(page.text('.review'), /1 line added, 1 line removed/);
  await act(page, 'review-save');
  assert.deepEqual(plain(page.sent().map((c) => [c.method, c.path, c.body])), [['PUT', '/config', { text: 'port: 9000\n', revision: 'r1' }]]);
  assert.match(foot(page), /Saved and applied/);
});

test('a file the server refuses stays as typed; Revert brings the saved one back', async () => {
  const page = await config('yaml', { server: { 'PUT /config': () => { throw fail(400, 'line 1: expected a number'); } } });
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
