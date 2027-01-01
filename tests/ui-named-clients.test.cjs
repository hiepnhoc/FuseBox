const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// Clients: the list, one client's panel and the form for a new one, in the whole dashboard.
const { dashboard } = require('./ui-load.cjs');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
const line = (start) => { const at = app.indexOf(start); assert.ok(at >= 0, `app.js no longer has ${start}`); const to = app.indexOf('\n', at); assert.ok(to > at, `app.js no longer ends ${start}`); return app.slice(at, to); };
// A whole top-level function from app.js, up to its closing brace.
const fn = (name) => { const at = app.indexOf(`function ${name}(`); assert.ok(at >= 0, `app.js no longer has function ${name}`); const to = app.indexOf('\n}\n', at); assert.ok(to > at, `app.js no longer ends function ${name}`); return app.slice(at, to + 2); };
const helpers = [line("const esc = (v) =>"), line("const HIDDEN = '"), line('const secret = (key) =>'), line('const plural = (n, word')].join('\n');
const clone = (v) => JSON.parse(JSON.stringify(v));

// The settings as a server keeps them: a save needs the revision it was made against.
function server(values) {
  const srv = { values: clone(values), revision: 1, saves: [], usage: null, fail: null };
  srv.answer = () => ({ values: clone(srv.values), defaults: {}, revision: `r${srv.revision}` });
  srv.save = (changes) => { Object.assign(srv.values, clone(changes)); srv.revision++; };
  srv.api = async (at, opts = {}) => {
    if (at === '/clients/usage') return clone(srv.usage || { clients: {}, last_used: {}, shared_last_used: [] });
    if (at !== '/config/settings') return new Promise(() => {});
    if (opts.method !== 'PATCH') return srv.answer();
    const body = JSON.parse(opts.body);
    if (srv.fail) throw Object.assign(new Error(srv.fail), { status: 400 });
    if (body.revision !== `r${srv.revision}`) throw Object.assign(new Error('The config changed since you opened it.'), { status: 409 });
    if (body.dry_run) return { before: 'a', after: 'b' };
    srv.saves.push(body.changes);
    srv.save(body.changes);
    return srv.answer();
  };
  return srv;
}

function clients(values, { private: hidden = false, usage = null, forecast = null, origin = 'https://fusebox.test', fail = null, srv = server(values) } = {}) {
  const d = dashboard();
  const url = new URL(origin);
  const toasts = [];
  Object.assign(d.context.location, { hash: '#/clients', origin, host: url.host, hostname: url.hostname, port: url.port, protocol: url.protocol });
  Object.assign(srv, { usage, fail });
  Object.assign(d.context, { api: srv.api, toast: (text) => toasts.push(text), setupHTML: (key, uid) => `<div class="stub-setup" data-key="${key}" data-uid="${uid}">setup</div>`, refreshAccounts() {}, crypto: globalThis.crypto });
  d.set({ private: hidden, route: 'clients', accounts: [], forecast, forecastAt: Date.now(), overview: { client_keys: [], named_clients: 0, totals: {}, series: [] } });
  const S = d.raw('S');
  d.context.__config = srv.answer();
  d.raw('acceptConfig(__config)');
  Object.assign(S.config, { clientUsage: usage, clientUsageAt: Date.now() });
  const run = d.raw;
  const list = () => run('clientsListHTML()');
  const panel = (id) => { S.side ||= { kind: 'client', id }; return run(`clientBodyHTML(${JSON.stringify(id)})`); };
  // What a person sees, and what a screen reader reads out.
  const visible = (html) => `${html.replace(/<[^>]*>/g, ' ')} ${[...html.matchAll(/(?:aria-label|placeholder)="([^"]*)"/g)].map((m) => m[1]).join(' ')}`.replace(/\s+/g, ' ');
  // A form with its fields as typed: every field it has in the page, the rest left alone.
  const form = (id, part, fields) => ({ dataset: { id, part }, elements: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { value: v }])) });
  const type = (id, fields) => { for (const [k, v] of Object.entries(fields)) d.call('setDraft', id, k, v); };
  return {
    S, d, srv, config: S.config, get named() { return S.config.named; }, saves: srv.saves, toasts, location: d.context.location, run, list, panel, visible, form, type,
    // Typed in the form, then sent.
    save: async (fnName, f) => { type(f.dataset.id, Object.fromEntries(Object.entries(f.elements).map(([k, e]) => [k, e.value]))); d.context.__form = f; await run(`${fnName}(__form)`); },
    values: () => S.config.values,
  };
}

// A forecast made today, by the calendar here.
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = () => ({ date: localDay() });
const whombat = { id: 'whombat-cybex', label: 'Whombat · Cybex BV', key: 'wbgw_0123456789abcdefghij' };
const laptop = { id: 'laptop', label: 'Laptop', key: 'fbx_abcdefghijklmnopqrstuvwx' };
const shared = 'fbx_sharedkeysharedkey01';
const other = 'fbx_sharedkeysharedkey02';

test('ids come from the label: lowercase, a-z0-9 and dashes, unique, at most 40', () => {
  const { run } = clients({});
  const id = (label, taken = []) => run(`namedClientId(${JSON.stringify(label)}, ${JSON.stringify(taken)})`);
  assert.equal(id('Whombat · Cybex BV'), 'whombat-cybex-bv');
  assert.equal(id('  Café Büro  '), 'cafe-buro');
  assert.equal(id('!!!'), 'client');
  assert.equal(id('Laptop', ['laptop']), 'laptop-2');
  assert.equal(id('Laptop', ['laptop', 'laptop-2']), 'laptop-3');
  const long = 'A very long name for a tool that goes on and on and on';
  for (const taken of [[], [id(long)]]) {
    const value = id(long, taken);
    assert.ok(value.length <= 40, value);
    assert.match(value, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(!taken.includes(value));
  }
});

test('new keys are fbx_ client keys, never collector keys', () => {
  const { run } = clients({});
  for (let i = 0; i < 20; i++) assert.match(run('generateClientKey()'), /^fbx_[a-z0-9]{24}$/);
});

test('keys are masked until shown, and copy buttons carry the real key', () => {
  const page = clients({ 'api-keys': [shared], 'named-clients': [whombat, laptop] });
  let html = page.panel(whombat.id);
  assert.ok(page.visible(html).includes('wbgw_01…ghij'));
  assert.ok(!page.visible(html).includes(whombat.key));
  assert.ok(html.includes(`data-text="${whombat.key}"`));
  page.run(`namedAction('named-reveal', '${whombat.id}')`);
  html = page.panel(whombat.id);
  assert.ok(page.visible(html).includes(whombat.key) && page.visible(html).includes('Hide'));
  assert.ok(!page.visible(page.panel(laptop.id)).includes(laptop.key), 'only the one that was asked for');
  assert.ok(!page.visible(page.list()).includes(shared), 'a key without a name is masked too');
  assert.ok(!page.visible(page.panel('~0')).includes(shared));
  page.run('SIDES.client.close("whombat-cybex")');
  assert.ok(!page.visible(page.panel(whombat.id)).includes(whombat.key), 'closing the panel hides it again');
});

test('privacy hides labels, ids, addresses and keys, even a shown key', () => {
  const at = new Date().toISOString();
  const usage = { clients: {}, last_used: { [whombat.id]: at }, addresses: { [whombat.id]: [{ ip: '10.9.8.7', via: 'direct', first: at, last: at, requests: 3 }] }, connected: [{ label: whombat.label, ip: '10.9.8.7', via: 'direct', in_flight: 1, last: at }] };
  const page = clients({ 'api-keys': [shared], 'named-clients': [{ ...whombat, addresses: ['10.9.8.0/24'] }, laptop] }, { private: true, usage });
  page.named.shown[whombat.id] = true;
  const text = [page.list(), page.panel(whombat.id), page.panel('~0'), page.run('connectedHTML()'), page.run(`SIDES.client.title('${whombat.id}') + SIDES.client.sub('${whombat.id}')`)].map(page.visible).join(' ');
  for (const hidden of [whombat.label, whombat.id, whombat.key, laptop.key, 'Laptop', 'wbgw_01', 'fbx_sha', '10.9.8']) assert.ok(!text.includes(hidden), hidden);
  assert.ok(text.includes('••••••'));
  const html = page.panel(whombat.id);
  assert.ok(!html.includes('named-reveal'));
  assert.ok(html.includes(`data-text="${whombat.key}"`), 'copying still gives the real key');
  assert.equal(page.run(`SIDES.client.hash('${whombat.id}')`), '#/clients', 'the address does not name it either');
});

test('removing the last key warns that keys turn off; replacing and removing always ask', () => {
  const asks = (values, id) => { const page = clients(values); page.panel(id); page.run(`namedAction('named-remove', '${id}')`); assert.equal(page.saves.length, 0); return page.visible(page.panel(id)); };
  const off = 'Fusebox will accept requests without a key again.';
  assert.ok(asks({ 'api-keys': [], 'named-clients': [whombat] }, whombat.id).includes(off));
  const kept = asks({ 'api-keys': [shared], 'named-clients': [whombat] }, whombat.id);
  assert.ok(kept.includes('Remove Whombat · Cybex BV?') && !kept.includes(off));
  assert.ok(!asks({ 'api-keys': [], 'named-clients': [whombat, laptop] }, 'laptop').includes(off));
  assert.ok(asks({ 'api-keys': [shared], 'named-clients': [] }, '~0').includes(off));
  const last = asks({ 'api-keys': [shared], 'named-clients': [laptop] }, '~0');
  assert.ok(last.includes('Tools that use it stop working.') && !last.includes(off));
});

test('removing takes out only that client or key', async () => {
  const page = clients({ 'api-keys': [shared, other], 'named-clients': [whombat, laptop] });
  await page.run(`namedAction('named-remove', 'laptop'); namedAction('named-remove-yes', 'laptop')`);
  assert.deepEqual(page.saves[0], { 'named-clients': [whombat] });
  await page.run(`namedAction('named-remove', '~0'); namedAction('named-remove-yes', '~0')`);
  assert.deepEqual(page.saves[1], { 'api-keys': [other] });
});

test('adding the first client says Fusebox will ask for keys', () => {
  const says = (values) => { const page = clients(values); return page.visible(page.run('newClientHTML()')); };
  assert.ok(says({ 'api-keys': [], 'named-clients': [] }).includes('Fusebox only accepts requests with a key'));
  assert.ok(!says({ 'api-keys': [shared], 'named-clients': [] }).includes('only accepts requests with a key'));
  const { run } = clients({});
  assert.equal(run(`namedLabelProblem('${laptop.label}', [${JSON.stringify(laptop)}])`), 'Another client already has this name.');
  assert.equal(run("namedLabelProblem('', [])"), 'Enter a name.');
});

test('the list shows each key with when it was last used, those without a name last', () => {
  const page = clients({ 'api-keys': [shared, other], 'named-clients': [laptop] },
    { usage: { last_used: { laptop: new Date(Date.now() - 120000).toISOString() }, shared_last_used: [null, new Date().toISOString()] } });
  const text = page.visible(page.list());
  assert.ok(text.includes('3 keys'));
  assert.ok(text.includes('fbx_sha…ey01') && text.includes('fbx_sha…ey02'));
  assert.ok(!text.includes(shared) && !text.includes(other));
  assert.ok(text.indexOf('Laptop') < text.indexOf('fbx_sha…ey01'));
  assert.ok(text.includes('Give it a name to track it and set a budget'));
  assert.ok(text.includes('Used 2m ago') && text.includes('Not used yet') && text.includes('Used just now'));
});

test('naming a key makes it a client with the same key, in one save', async () => {
  const page = clients({ 'api-keys': [shared, other], 'named-clients': [laptop] });
  assert.ok(page.visible(page.panel('~1')).includes('Whose key is this?'));
  await page.save('nameSharedKey', page.form('~1', 'name', { label: 'MacBook Pro' }));
  assert.equal(page.saves.length, 1, 'the key never stops working');
  assert.deepEqual(page.saves[0]['api-keys'], [shared]);
  assert.deepEqual(page.saves[0]['named-clients'], [laptop, { id: 'macbook-pro', label: 'MacBook Pro', key: other }]);
  assert.ok(!page.list().includes('ey02'));
  assert.deepEqual(clone(page.S.side), { kind: 'client', id: 'macbook-pro' }, 'the panel goes on with the client');
});

test('a key needs a name no other client has', async () => {
  const page = clients({ 'api-keys': [shared], 'named-clients': [laptop] });
  await page.save('nameSharedKey', page.form('~0', 'name', { label: ' laptop ' }));
  assert.equal(page.saves.length, 0);
  assert.ok(page.visible(page.panel('~0')).includes('Another client already has this name.'));
});

test('a new client shows its key, its setup, and waits for its first request', async () => {
  const page = clients({ 'api-keys': [], 'named-clients': [laptop] });
  page.S.side = { kind: 'new-client', id: '' };
  page.named.create.label = 'Build server';
  await page.run('addNamedClient()');
  const added = page.saves[0]['named-clients'].at(-1);
  assert.equal(added.id, 'build-server');
  assert.match(added.key, /^fbx_[a-z0-9]{24}$/);
  assert.deepEqual(clone(page.S.side), { kind: 'client', id: 'build-server' });
  const html = page.panel('build-server');
  assert.ok(html.includes(`data-key="${added.key}" data-uid="-side"`), 'the setup carries the new key');
  assert.ok(page.visible(html).includes(added.key), 'shown once, to copy');
  assert.ok(page.visible(html).includes('Waiting for the first request…'));
  // Someone else's request says nothing about this client.
  page.run(`clientsRequests([{ key: 'laptop', status: 200 }])`);
  assert.equal(page.named.fresh.state, 'waiting');
  page.run(`clientsRequests([{ key: 'build-server', status: 502, error: 'no account' }])`);
  assert.ok(page.visible(page.run('freshHTML()')).includes('it failed') && page.run('freshHTML()').includes('no account'));
  page.run(`clientsRequests([{ key: 'build-server', status: 200 }])`);
  assert.ok(page.visible(page.run('freshHTML()')).includes('It works.'));
});

test('the last use of a removed client of the same name is not the new one’s first request', async () => {
  let used = '2026-12-01T10:00:00Z';
  const page = clients({ 'named-clients': [] });
  page.d.context.api = async (at) => (at === '/clients/usage' ? { clients: {}, last_used: { laptop: used } } : page.srv.answer());
  page.named.fresh = { id: 'laptop', state: 'waiting', error: '' };
  await page.run('loadClientUsage(true)');
  await page.run('loadClientUsage(true)');
  assert.equal(page.named.fresh.state, 'waiting');
  used = '2026-12-27T10:00:00Z';
  await page.run('loadClientUsage(true)');
  assert.equal(page.named.fresh.state, 'works', 'also when the live line missed it');
});

test('a new client needs a name of its own, and a failed save keeps what was typed', async () => {
  let page = clients({ 'named-clients': [laptop] });
  page.named.create.label = 'laptop';
  await page.run('addNamedClient()');
  assert.equal(page.saves.length, 0);
  assert.equal(page.named.create.error, 'Another client already has this name.');
  page = clients({ 'named-clients': [laptop] }, { fail: 'disk full' });
  page.named.create.label = 'Build server';
  await page.run('addNamedClient()');
  const text = page.run('newClientHTML()');
  assert.ok(text.includes('value="Build server"') && text.includes('disk full'));
});

test('the setup names an address the tool can reach, or says that there is none', () => {
  const origin = (values, at, far) => clients(values, { origin: at }).run(`clientOrigin(${far})`);
  // Where the dashboard was opened from another computer, its own address works for all.
  assert.equal(origin({ host: '127.0.0.1' }, 'https://box.example.ts.net', true), 'https://box.example.ts.net');
  assert.equal(origin({ host: '0.0.0.0', port: 8317 }, 'http://127.0.0.1:8317', false), 'http://127.0.0.1:8317');
  assert.equal(origin({ host: '192.168.1.20', port: 8317 }, 'http://localhost:8317', true), 'http://192.168.1.20:8317');
  assert.equal(origin({ host: 'fd00::5', port: 8317 }, 'http://[::1]:8317', true), 'http://[fd00::5]:8317');
  assert.equal(origin({ host: '0.0.0.0', port: 8317 }, 'http://127.0.0.1:8317', true), 'http://your-fusebox-computer:8317');
  const note = (host, at = 'http://127.0.0.1:8317') => clients({ host }, { origin: at }).run('farNoteHTML(true)');
  assert.ok(note('127.0.0.1').includes('listens only on this computer') && note('127.0.0.1').includes('#/settings/host'));
  assert.ok(note('0.0.0.0').includes('your-fusebox-computer'));
  assert.ok(!note('127.0.0.1', 'https://box.example.ts.net').includes('listens only'));
});

test('replacing a key keeps the client’s id, name and limits', async () => {
  const limited = { ...laptop, 'requests-per-minute': 60 };
  const page = clients({ 'named-clients': [whombat, limited] });
  page.panel('laptop');
  page.run('namedAction("named-replace", "laptop")');
  assert.equal(page.saves.length, 0, 'asks first');
  assert.ok(page.visible(page.panel('laptop')).includes('stop working until you give them the new one.'));
  await page.run('namedAction("named-replace-yes", "laptop")');
  const [first, saved] = page.saves[0]['named-clients'];
  assert.deepEqual({ ...saved, key: 'new' }, { ...limited, key: 'new' });
  assert.notEqual(saved.key, laptop.key);
  assert.deepEqual(first, whombat);
  const text = page.visible(page.panel('laptop'));
  assert.ok(text.includes('The old one no longer works') && text.includes(saved.key));
});

test('renaming changes the label only', async () => {
  const page = clients({ 'named-clients': [whombat, laptop] });
  await page.save('renameNamedClient', page.form('laptop', 'name', { label: whombat.label }));
  assert.equal(page.saves.length, 0, 'not a name another client has');
  await page.save('renameNamedClient', page.form('laptop', 'name', { label: 'Old laptop' }));
  assert.deepEqual(page.saves[0]['named-clients'][1], { ...laptop, label: 'Old laptop' });
});

// The setup snippets, from app.js: a client's key, or a placeholder while keys are on.
function snippets(overview) {
  const context = { S: { private: false, overview, models: [] }, location: { origin: 'https://fusebox.test' }, URL };
  vm.createContext(context);
  vm.runInContext(`${helpers}\n${fn('setupModelsFor')}\n${fn('setupModel')}\n${fn('codexUsageOriginSafe')}\n${fn('snippet')}`, context);
  return (kind, key) => vm.runInContext(`snippet(${JSON.stringify(kind)}, ${JSON.stringify(key ?? null)})`, context);
}

test('setup snippets carry the client’s key, never a shared one', () => {
  const keyed = snippets({ client_keys: [shared], named_clients: 1 });
  assert.ok(keyed('claude', laptop.key).text.includes(`ANTHROPIC_AUTH_TOKEN=${laptop.key}`));
  assert.ok(keyed('claude').text.includes('ANTHROPIC_AUTH_TOKEN=your-client-key'));
  assert.ok(!keyed('curl').text.includes(shared));
  assert.ok(keyed('codex', laptop.key).text.includes('env_key = "FUSEBOX_KEY"'));
  const open = snippets({ client_keys: [], named_clients: 0 });
  assert.ok(open('claude').text.includes('ANTHROPIC_AUTH_TOKEN=fbx_local'));
  assert.ok(open('sdk').note.includes('No key is required'));
  assert.ok(!open('codex').text.includes('env_key'));
});

test('learning from a client requires an explicit opt-in and can be revoked', async () => {
  const page = clients({ 'api-keys': [], 'named-clients': [laptop] });
  const on = () => /aria-checked="(\w+)"[^>]*data-config-act="named-trust-identity"/.exec(page.panel(laptop.id))[1];
  assert.equal(on(), 'false');
  await page.run(`namedAction('named-trust-identity', '${laptop.id}')`);
  assert.equal(page.values()['named-clients'][0]['trust-client-identity'], true);
  assert.equal(on(), 'true');
  await page.run(`namedAction('named-trust-identity', '${laptop.id}')`);
  assert.equal(page.values()['named-clients'][0]['trust-client-identity'], false);
  assert.equal(page.values()['named-clients'][0].key, laptop.key);
});

test('saving limits keeps fields the form does not know or show, and writes the model map', async () => {
  const withMap = { ...laptop, 'usd-per-month': 50, 'model-map': { 'claude-*': 'claude-sonnet-5-5' }, 'trust-client-identity': true, 'future-field': 'keep-me' };
  const page = clients({ 'named-clients': [withMap] });
  assert.ok(page.panel('laptop').includes('value="claude-* = claude-sonnet-5-5"'), 'the form shows the map it would save');
  await page.save('saveLimits', page.form('laptop', 'limits', { 'model-map': 'claude-opus-* = claude-sonnet-5-5, gpt-6-astra=gpt-6-astra-mini(low)', 'requests-per-minute': '30', models: '' }));
  assert.equal(page.saves.length, 1);
  assert.deepEqual(page.toasts, ['Saved']);
  const saved = page.saves[0]['named-clients'][0];
  assert.deepEqual(saved['model-map'], { 'claude-opus-*': 'claude-sonnet-5-5', 'gpt-6-astra': 'gpt-6-astra-mini(low)' });
  assert.equal(saved['requests-per-minute'], 30);
  assert.equal(saved['usd-per-month'], 50, 'the budget has a form of its own');
  assert.equal(saved['future-field'], 'keep-me', 'an unknown field survives a limits save');
  assert.equal(saved['trust-client-identity'], true);
  assert.equal(saved.key, laptop.key);
  // A mapping without `=` is refused in the form, not saved half-parsed; what was typed stays.
  await page.save('saveLimits', page.form('laptop', 'limits', { 'model-map': 'claude-opus-5-5', 'requests-per-minute': '45' }));
  assert.equal(page.saves.length, 1, 'no second save');
  assert.ok(page.visible(page.panel('laptop')).includes('asked = given'));
  assert.ok(page.panel('laptop').includes('value="claude-opus-5-5"') && page.panel('laptop').includes('value="45"'));
});

test('a client’s other limits are counted while they are folded away', () => {
  const page = clients({ 'named-clients': [{ ...laptop, 'usd-per-month': 10, models: ['claude-*'], 'requests-per-minute': 60 }, whombat] });
  const text = page.visible(page.panel('laptop'));
  assert.ok(text.includes('More limits 2 set'), 'the budget is not one of them');
  assert.match(page.panel('laptop'), /name="models"[^>]*\s+value="claude-\*"/);
  assert.ok(!page.visible(page.panel(whombat.id)).includes(' set '));
});

test('a draft and the focus keep live updates away from the panel', () => {
  const page = clients({ 'named-clients': [laptop] });
  assert.equal(page.run('SIDES.client.keep("laptop")'), false);
  page.type('laptop', { 'usd-per-month': '12' });
  assert.equal(page.run('SIDES.client.keep("laptop")'), true);
  assert.ok(page.panel('laptop').includes('value="12"'));
  page.type('laptop', { 'usd-per-month': '' });
  assert.equal(page.run('SIDES.client.keep("laptop")'), false, 'typed back to what is saved is no draft');
});

test('unsaved settings survive a client save, and an unsaved settings file stops it', async () => {
  const page = clients({ routing: 'least-used', port: 8317, 'named-clients': [laptop] });
  page.config.values.routing = 'round-robin';
  await page.save('saveLimits', page.form('laptop', 'budget', { 'usd-per-month': '20', 'tokens-per-day': '' }));
  assert.deepEqual(Object.keys(page.saves[0]), ['named-clients'], 'only the client is saved');
  assert.equal(page.config.values.routing, 'round-robin');
  assert.equal(page.run('JSON.stringify(configChanges())'), '{"routing":"round-robin"}');
  page.config.raw = { text: 'port: 1', saved: 'port: 2' };
  await page.save('saveLimits', page.form('laptop', 'budget', { 'usd-per-month': '30' }));
  assert.equal(page.saves.length, 1);
  assert.ok(page.visible(page.panel('laptop')).includes('Save or undo that first'));
});

test('learned identity inspection escapes values and respects privacy mode', () => {
  const page = clients({});
  page.run(`S.config.identities = { source: '<script>private-client</script>' }`);
  const html = page.run('clientIdentitiesHTML()');
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
  page.run('S.private = true');
  assert.ok(!page.run('clientIdentitiesHTML()').includes('private-client'));
});

test('a client that is blocked says why, in the list and in its panel', () => {
  const monthly = { ...laptop, 'usd-per-month': 100 };
  const daily = { ...whombat, 'tokens-per-day': 5000000 };
  const both = { id: 'ci-bot', label: 'CI Bot', key: 'fbx_cibot0123456789abcdef', 'tokens-per-day': 100000, 'usd-per-month': 50 };
  const rate = { id: 'rate-only', label: 'Rate Only', key: 'fbx_rateonly0123456789abcd', 'requests-per-minute': 30 };
  const load = (list, usage) => clients({ 'named-clients': list }, { usage: { clients: Object.fromEntries(Object.entries(usage).map(([id, u]) => [id, { tokens_today: 0, usd_month: 0, unpriced_month: 0, unknown_tokens_today: 0, accounting: 'ready', ...u }])) } });

  // A request without a price makes the known total a lower bound, never a plain "$0.00".
  let page = load([monthly], { laptop: { unpriced_month: 1 } });
  let text = page.visible(page.list());
  assert.ok(text.includes('at least $0.00 of $100.00'), text);
  assert.ok(text.includes('Blocked: 1 request this month has no known price'));
  assert.ok(page.panel('laptop').includes('data-config-act="named-usage" data-id="laptop" data-scope="month"'));
  assert.ok(page.visible(page.panel('laptop')).includes('usage.pricing-overrides'));
  page = load([monthly], { laptop: { usd_month: 12.5, unpriced_month: 2 } });
  assert.ok(page.visible(page.list()).includes('at least $12.50 of $100.00'));
  assert.ok(page.visible(page.list()).includes('2 requests this month have no known price'));

  // Missing counts only matter to the limit they belong to.
  page = load([monthly, daily, rate], { laptop: { usd_month: 4, unknown_tokens_today: 3 }, 'whombat-cybex': { tokens_today: 200, unpriced_month: 4 }, 'rate-only': { unpriced_month: 5, unknown_tokens_today: 5, accounting: 'disabled' } });
  text = page.visible(page.list());
  assert.ok(!text.includes('Blocked'), text);
  assert.ok(text.includes('$4.00 of $100.00') && text.includes('200 of 5M tokens today'));

  page = load([daily], { 'whombat-cybex': { unknown_tokens_today: 2 } });
  assert.ok(page.visible(page.list()).includes('at least 0 of 5M tokens today'));
  assert.ok(page.visible(page.list()).includes('Blocked: 2 requests today didn’t report their tokens'));
  assert.ok(page.panel(whombat.id).includes('data-scope="day"'));

  page = load([both], { 'ci-bot': { tokens_today: 500, usd_month: 1, unpriced_month: 1, unknown_tokens_today: 1 } });
  text = page.visible(page.list());
  assert.ok(text.includes('1 request today didn’t report its tokens') && text.includes('1 request this month has no known price'));
  assert.ok(page.panel('ci-bot').includes('data-scope="month"'));

  // When nothing can be added up, no amount is shown.
  for (const [state, phrase, cls, collection] of [['disabled', 'Usage history is switched off', 'err', false], ['unavailable', 'The usage history can’t be read', 'err', true],
    ['stale', 'The usage totals are out of date', 'err', true], ['refreshing', 'Fusebox is adding up what was used', 'warn', false]]) {
    page = load([monthly], { laptop: { accounting: state } });
    text = page.visible(page.list());
    assert.ok(!text.includes('$0.00'), `${state}: ${text}`);
    assert.ok(text.includes(`Blocked: ${phrase}`), state);
    assert.ok(page.list().includes(`class="then ${cls}">Blocked`), state);
    assert.equal(page.panel('laptop').includes('data-config-act="named-collection"'), collection, state);
  }

  // A limit that was reached shows the real total and until when.
  page = load([monthly, daily], { laptop: { usd_month: 100 }, 'whombat-cybex': { tokens_today: 5000000 } });
  text = page.visible(page.list());
  assert.ok(text.includes('Budget used up $100.00 of $100.00'), text);
  assert.ok(text.includes('5M of 5M tokens today') && text.includes('Blocked: Today’s tokens are used up'));
  assert.ok(page.visible(page.panel('laptop')).includes('refused until next month, unless you raise the budget'));
  // A key past its last day is refused whatever its budget.
  page = load([{ ...monthly, expires: '2001-01-31' }], { laptop: { usd_month: 5 } });
  assert.ok(page.visible(page.list()).includes('Stopped working after 31 January'));
  // Incomplete pre-upgrade monthly history blocks monthly budgets without hiding daily-only keys.
  page = load([monthly, daily], {
    laptop: { accounting: 'ready', usd_month: 12, monthly_history_incomplete: true },
    'whombat-cybex': { accounting: 'ready', tokens_today: 1000, monthly_history_incomplete: true },
  });
  text = page.visible(page.list());
  assert.ok(text.includes('Blocked: Earlier usage this month wasn’t tracked for budgets'), text);
  assert.ok(!text.includes('12% of its budget'), 'must not display partial monthly % as trustworthy');
  assert.ok(!page.run("namedBudgetState(S.config.values['named-clients'][1])?.blocked"), 'daily-only client stays unblocked');
  // Summarized unpriced rows tell the user honestly that repricing cannot fix them.
  page = load([monthly], { laptop: { accounting: 'ready', unpriced_month: 1, unpriced_summarized_month: 1 } });
  assert.ok(page.visible(page.panel('laptop')).includes('already summarized and can no longer be repriced'));
});

test('the forecast says where a budget is heading', () => {
  const n = 1e9;
  const soon = new Date(Date.now() + 3 * 864e5);
  const client = { ...laptop, 'usd-per-month': 100 };
  const usage = { clients: { laptop: { tokens_today: 0, usd_month: 88, accounting: 'ready' }, 'whombat-cybex': { usd_month: 9, accounting: 'ready' } } };
  const at = (f) => { const page = clients({ 'named-clients': [client, whombat] }, { usage, forecast: { ready: true, day: today(), clients: { 'whombat-cybex': { so_far: 9 * n, likely: 11.4 * n }, laptop: { so_far: 88 * n, blocked: false, ...f } } } }); return [page.visible(page.list()), page.visible(page.panel('laptop'))]; };
  const day = soon.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });
  let [list, panel] = at({ likely: 100 * n, out_at: soon.toISOString() });
  assert.ok(list.includes(`Likely used up about ${day}`) && panel.includes(`Likely used up about ${day}`), list);
  assert.ok(list.includes('88% of its budget'));
  assert.ok(list.includes('$9.00 likely $11, no budget'));
  [list] = at({ likely: 95 * n, out_at: null });
  assert.ok(list.includes('Likely $95 by the end of'));
  // Without a forecast nothing is promised.
  const page = clients({ 'named-clients': [client] }, { usage, forecast: { ready: false, reason: 'history' } });
  assert.ok(!page.visible(page.list()).includes('ikely'));
});

test('See spending opens the period its amount covers, and keeps the client out of the address', () => {
  const usage = { clients: { laptop: { usd_month: 3, tokens_today: 6000, accounting: 'ready' } } };
  const page = clients({ 'named-clients': [{ ...laptop, 'tokens-per-day': 5000 }] }, { private: true, usage });
  const html = page.panel('laptop');
  const scopes = [...html.matchAll(/data-config-act="named-usage" data-id="laptop" data-scope="(\w+)" aria-label="([^"]*)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(scopes, [['month', 'See spending this month'], ['day', 'See spending today']]);
  const open = (scope) => { page.run(`namedAction('named-usage', 'laptop', { dataset: { scope: '${scope}' } })`); return [page.run('Usage.preset'), page.run('Usage.filters.client'), page.run('Usage.range.start')]; };
  const today = page.run('UsageTools.date(new Date())');
  assert.deepEqual(open('day'), ['1', 'laptop', today]);
  assert.deepEqual(open('month'), ['month', 'laptop', `${today.slice(0, 8)}01`]);
  assert.ok(!page.location.hash.includes('laptop'));
});

test('the budget in Codex needs a monthly budget, is left out when off, and changes nothing else', async () => {
  const rich = { ...laptop, 'usd-per-month': 100, 'requests-per-minute': 60, 'model-map': { 'claude-*': 'claude-sonnet-5-5' }, 'trust-client-identity': true, 'future-field': 'keep-me' };
  const page = clients({ 'named-clients': [whombat, rich] });
  const button = (id) => /<button[^>]*data-config-act="named-codex-usage"[^>]*>/.exec(page.panel(id))[0];
  assert.match(button(whombat.id), / disabled/);
  assert.match(button(rich.id), /aria-checked="false"/);
  assert.doesNotMatch(button(rich.id), / disabled/);
  await page.run(`namedAction('named-codex-usage', '${whombat.id}')`);
  assert.equal(page.saves.length, 0, 'nothing to show without a budget');
  await page.run(`namedAction('named-codex-usage', '${rich.id}')`);
  assert.deepEqual(page.saves[0]['named-clients'], [whombat, { ...rich, 'codex-usage': true }]);
  assert.match(button(rich.id), /aria-checked="true"/);
  await page.run(`namedAction('named-codex-usage', '${rich.id}')`);
  assert.deepEqual(page.saves[1]['named-clients'], [whombat, rich], 'off leaves the field out instead of writing false');
  // Taking the budget off takes this with it.
  await page.run(`namedAction('named-codex-usage', '${rich.id}')`);
  await page.save('saveLimits', page.form('laptop', 'budget', { 'usd-per-month': '', 'tokens-per-day': '' }));
  const cleared = page.saves[3]['named-clients'][1];
  assert.ok(!Object.hasOwn(cleared, 'usd-per-month') && !Object.hasOwn(cleared, 'codex-usage'));
  assert.equal(cleared['future-field'], 'keep-me');
});

// ---- two tabs, one file

const two = (values, options = {}) => { const srv = server(values); return [clients(values, { ...options, srv }), clients(values, { ...options, srv }), srv]; };
const limited = { ...laptop, 'usd-per-month': 10, 'tokens-per-day': 1000, models: ['claude-*'] };

test('two tabs change different things of the same client: both stay', async () => {
  const [a, b, srv] = two({ 'named-clients': [limited, whombat] });
  await a.save('saveLimits', a.form('laptop', 'budget', { 'usd-per-month': '50' }));
  await b.save('saveLimits', b.form('laptop', 'budget', { 'tokens-per-day': '2000' }));
  assert.deepEqual(srv.values['named-clients'][0], { ...limited, 'usd-per-month': 50, 'tokens-per-day': 2000 });
  await a.save('renameNamedClient', a.form('laptop', 'name', { label: 'Old laptop' }));
  await b.run("namedAction('named-trust-identity', 'whombat-cybex')");
  assert.equal(srv.values['named-clients'][0].label, 'Old laptop');
  assert.equal(srv.values['named-clients'][1]['trust-client-identity'], true);
});

test('two tabs change the same field of the same client: the second is told, and nothing is written over', async () => {
  const [a, b, srv] = two({ 'named-clients': [limited] });
  await a.save('saveLimits', a.form('laptop', 'budget', { 'usd-per-month': '50' }));
  const form = b.form('laptop', 'budget', { 'usd-per-month': '20' });
  await b.save('saveLimits', form);
  assert.equal(srv.values['named-clients'][0]['usd-per-month'], 50, 'theirs is still there');
  const html = b.panel('laptop');
  assert.ok(b.visible(html).includes('“A month, in dollars” was changed to 50 somewhere else.'), b.visible(html));
  assert.ok(html.includes('value="20"'), 'what was typed is still there too');
  // Undo keeps theirs; saving again is a choice.
  await b.save('saveLimits', form);
  assert.equal(srv.values['named-clients'][0]['usd-per-month'], 20);
  await a.save('renameNamedClient', a.form('laptop', 'name', { label: 'One' }));
  await b.save('renameNamedClient', b.form('laptop', 'name', { label: 'Two' }));
  assert.equal(srv.values['named-clients'][0].label, 'One');
  b.run("namedAction('named-undo', 'laptop', { dataset: { section: 'name' } })");
  assert.ok(b.panel('laptop').includes('value="One"'));
});

test('a field typed before the page took in a newer value is still a clash, without a refused save', async () => {
  const [a, b, srv] = two({ 'named-clients': [limited] });
  b.type('laptop', { 'usd-per-month': '20' });
  await a.save('saveLimits', a.form('laptop', 'budget', { 'usd-per-month': '50' }));
  await b.run("namedAction('named-trust-identity', 'laptop')"); // takes in the newer file
  await b.save('saveLimits', b.form('laptop', 'budget', { 'usd-per-month': '20' }));
  assert.equal(srv.values['named-clients'][0]['usd-per-month'], 50);
  // A field nobody touched here is never sent, whatever the page still shows.
  await a.save('saveLimits', a.form('laptop', 'budget', { 'tokens-per-day': '7000' }));
  b.run("dropDraft('laptop')");
  b.type('laptop', { models: 'gpt-*' });
  b.d.context.__form = b.form('laptop', 'limits', { models: 'gpt-*', 'tokens-per-day': '1000' });
  await b.run('saveLimits(__form)');
  assert.deepEqual([srv.values['named-clients'][0].models, srv.values['named-clients'][0]['tokens-per-day']], [['gpt-*'], 7000]);
});

test('two tabs add, remove and replace: nothing comes back and nothing is lost', async () => {
  const [a, b, srv] = two({ 'api-keys': [shared, other], 'named-clients': [limited, whombat] });
  a.named.create.label = 'One';
  await a.run('addNamedClient()');
  b.named.create.label = 'Two';
  await b.run('addNamedClient()');
  assert.deepEqual(srv.values['named-clients'].map((c) => c.id), ['laptop', 'whombat-cybex', 'one', 'two']);
  a.named.create.label = 'Three';
  await a.run('addNamedClient()');
  b.named.create.label = 'Three';
  await b.run('addNamedClient()');
  assert.equal(srv.values['named-clients'].filter((c) => c.label === 'Three').length, 1);
  assert.ok(b.visible(b.run('newClientHTML()')).includes('Another client already has this name.'));
  // A removed client doesn't return with someone's older edit of it.
  await a.run("namedAction('named-remove', 'laptop'); namedAction('named-remove-yes', 'laptop')");
  await b.save('saveLimits', b.form('laptop', 'budget', { 'usd-per-month': '20' }));
  assert.ok(!srv.values['named-clients'].some((c) => c.id === 'laptop'));
  // Naming one shared key in each tab.
  await a.save('nameSharedKey', a.form('~0', 'name', { label: 'Kitchen' }));
  await b.save('nameSharedKey', b.form('~1', 'name', { label: 'Attic' }));
  assert.deepEqual(srv.values['api-keys'], []);
  assert.deepEqual(srv.values['named-clients'].slice(-2).map((c) => [c.label, c.key]), [['Kitchen', shared], ['Attic', other]]);
});

// ---- drafts

test('what is typed for a client survives another panel, closing, and another page', () => {
  const page = clients({ 'named-clients': [limited, whombat] });
  page.run("openSide('client', 'laptop')");
  page.type('laptop', { 'usd-per-month': '555' });
  page.run("openSide('client', 'whombat-cybex')");
  assert.ok(!page.panel(whombat.id).includes('555'), 'each client has its own');
  page.type(whombat.id, { 'usd-per-month': '7' });
  page.run('backSide()');
  assert.ok(page.panel('laptop').includes('value="555"'));
  page.run('closeSide()');
  assert.match(page.visible(page.list()), /Laptop Not saved/, 'the list says so');
  assert.equal(page.run('draftsWaiting()'), true, 'leaving the dashboard asks first');
  page.location.hash = '#/home';
  page.run('onRoute()');
  page.location.hash = '#/clients/laptop';
  page.run('onRoute()');
  assert.ok(page.panel('laptop').includes('value="555"'));
  assert.ok(/data-config-act="named-undo"[^>]*data-section="budget"(?![^>]* hidden)/.test(page.panel('laptop')));
  page.run("namedAction('named-undo', 'laptop', { dataset: { section: 'budget' } }); dropDraft('whombat-cybex')");
  assert.ok(page.panel('laptop').includes('value="10"'));
  assert.equal(page.run('draftsWaiting()'), false);
});

test('a saved draft is gone, a failed one stays', async () => {
  const page = clients({ 'named-clients': [limited] }, { fail: 'disk full' });
  await page.save('saveLimits', page.form('laptop', 'budget', { 'usd-per-month': '20' }));
  assert.ok(page.panel('laptop').includes('value="20"') && page.visible(page.panel('laptop')).includes('disk full'));
  page.srv.fail = null;
  await page.save('saveLimits', page.form('laptop', 'budget', { 'usd-per-month': '20' }));
  assert.equal(page.run("hasDraft('laptop')"), false);
});

// ---- privacy and the budget's month

test('turning privacy on hides a shown key for good, and errors name nobody', () => {
  const page = clients({ 'named-clients': [whombat] });
  page.panel(whombat.id);
  page.run(`namedAction('named-reveal', '${whombat.id}')`);
  assert.ok(page.visible(page.panel(whombat.id)).includes(whombat.key));
  page.S.private = true;
  page.named.failed = { part: 'budget', text: 'client Whombat · Cybex BV (whombat-cybex) at 10.1.2.3: see /home/maya/box/config.yaml or https://x.test/secret, maya@box.test' };
  const text = page.visible(page.panel(whombat.id));
  for (const hidden of [whombat.key, 'Whombat', 'whombat-cybex', '10.1.2.3', 'maya', 'secret']) assert.ok(!text.includes(hidden), `${hidden} in ${text}`);
  page.S.private = false;
  page.named.failed = null;
  assert.ok(!page.visible(page.panel(whombat.id)).includes(whombat.key), 'and it is not back when names are');
});

test('the month is the budget’s; when that is another month than here, the page says so', () => {
  const usage = (period) => ({ clients: { laptop: { usd_month: 56.33, accounting: 'ready' } }, period });
  const month = (from, to, day) => ({ day, month_start_ms: +new Date(from), month_end_ms: +new Date(to) });
  let page = clients({ 'named-clients': [laptop] }, { usage: usage(month('2026-12-01T00:00', '2027-01-01T00:00', '2026-12-27')) });
  assert.ok(page.visible(page.list()).includes('December so far'));
  assert.ok(!page.visible(page.list()).includes('Activity goes by'), 'the same month: nothing to explain');
  // The same month by another clock: what is still to come is added to what the budget counted.
  const now = new Date(), first = (add) => new Date(now.getFullYear(), now.getMonth() + add, 1, 13);
  const forecast = { ready: true, day: today(), clients: { laptop: { so_far: 57.83e9, likely: 67.83e9 } } };
  const month13 = month(first(0), first(1), localDay());
  page = clients({ 'named-clients': [laptop] }, { forecast, usage: usage(month13) });
  let text = page.visible(page.list());
  assert.ok(text.includes('$56.33') && text.includes('likely $66') && text.includes('and the likely total'), text);
  assert.ok(text.includes('Activity goes by the clock of this one') && page.visible(page.panel('laptop')).includes('Activity goes by the clock of this one'));
  // The hours in which those are two months: a January to come says nothing about December.
  const before = new Date(now.getFullYear(), now.getMonth(), 0, 12);
  page = clients({ 'named-clients': [{ ...laptop, 'usd-per-month': 100 }] }, { forecast: { ...forecast, clients: { laptop: { so_far: 0, likely: 100e9, out_at: new Date(Date.now() + 864e5).toISOString() } } }, usage: usage(month(first(-1), first(0), localDay(before))) });
  text = page.visible(page.list());
  assert.ok(text.includes(`${before.toLocaleDateString('en-GB', { month: 'long' })} so far`) && text.includes('$56.33'), text);
  assert.ok(!/ikely/.test(text + page.visible(page.panel('laptop'))), text);
});

test('yesterday’s forecast says nothing about a client either', () => {
  const usage = { clients: { laptop: { usd_month: 5, accounting: 'ready' } } };
  const forecast = { ready: true, day: { date: localDay(new Date(Date.now() - 864e5)) }, clients: { laptop: { so_far: 5e9, likely: 50e9 } } };
  const page = clients({ 'named-clients': [laptop] }, { usage, forecast });
  assert.ok(page.visible(page.list()).includes('$5.00') && !/ikely/.test(page.visible(page.list())));
});

// ---- a question is about what was there when it was asked

const desk = { id: 'desk', label: 'Desk', key: 'fbx_deskdeskdeskdeskdesk0001' };
const ask = (page, what, id = 'desk') => { page.S.side = { kind: 'client', id }; page.run(`namedAction('named-${what}', '${id}')`); };
const yes = (page, what, id = 'desk') => page.run(`namedAction('named-${what}-yes', '${id}')`);

test('removing or replacing a client someone changed since the question does nothing and asks again', async () => {
  for (const what of ['remove', 'replace']) {
    const [a, b, srv] = two({ 'named-clients': [desk, whombat] });
    ask(b, what);
    await a.save('renameNamedClient', a.form('desk', 'name', { label: 'Front desk' }));
    await a.save('saveLimits', a.form('desk', 'budget', { 'usd-per-month': '120' }));
    const before = clone(srv.values);
    await yes(b, what);
    assert.deepEqual(srv.values, before, `${what}: nothing was written`);
    const text = b.visible(b.panel('desk'));
    assert.ok(text.includes('It was changed somewhere else after you were asked.') && text.includes('“Name” was changed to Front desk somewhere else.') && text.includes('“A month, in dollars” was changed to 120 somewhere else.'), text);
    assert.ok(b.panel('desk').includes(`data-config-act="named-${what}-yes"`), 'and it is asked again');
    assert.ok(b.panel('desk').indexOf('data-failed') < b.panel('desk').indexOf(`named-${what}-yes`), 'the reason comes before the question');
    if (what === 'remove') assert.ok(text.includes('Remove Front desk?'));
    b.S.private = true;
    assert.ok(!b.visible(b.panel('desk')).includes('Front desk'), 'a name in it hides with the rest');
    b.S.private = false;
    await yes(b, what);
    if (what === 'remove') assert.deepEqual(srv.values['named-clients'].map((c) => c.id), ['whombat-cybex']);
    else assert.ok(srv.values['named-clients'][0].key !== desk.key && srv.values['named-clients'][0]['usd-per-month'] === 120);
  }
});

test('an old question never reaches another client that got the same id, nor a key that took its place', async () => {
  const other2 = { id: 'desk', label: 'Desk', key: 'fbx_anotheranotheranother01' };
  for (const what of ['remove', 'replace']) {
    const [, b, srv] = two({ 'named-clients': [desk] });
    ask(b, what);
    srv.save({ 'named-clients': [other2] });
    await yes(b, what);
    assert.deepEqual(srv.values['named-clients'], [other2]);
    assert.ok(b.visible(b.panel('desk')).includes('It has another key now, so it may be another client.'));
  }
  // Also when the page took in the newer file by itself first.
  const [, c, srv] = two({ 'api-keys': [shared, other], 'named-clients': [desk] });
  ask(c, 'remove', '~0');
  srv.save({ 'api-keys': [other] });
  await c.run('refreshSettings()');
  await yes(c, 'remove', '~0');
  assert.deepEqual(srv.values['api-keys'], [other], 'the first key without a name is another one now');
  // Gone already: nothing to do, and it says so.
  const [, d, srv2] = two({ 'named-clients': [desk, whombat] });
  ask(d, 'remove');
  srv2.save({ 'named-clients': [whombat] });
  await yes(d, 'remove');
  assert.deepEqual(srv2.saves, []);
  assert.ok(d.visible(d.run('clientsNoteHTML()')).includes('This client was removed somewhere else.'));
  // A switch means the client on screen as well.
  const [, e, srv3] = two({ 'named-clients': [desk] });
  srv3.save({ 'named-clients': [other2] });
  await e.run("namedAction('named-trust-identity', 'desk')");
  assert.deepEqual(srv3.values['named-clients'], [other2]);
});

test('a draft belongs to one client: gone or replaced, it is dropped, said once, and never applied', async () => {
  const replaced = { id: 'desk', label: 'Desk', key: 'fbx_anotheranotheranother01' };
  for (const [theirs, words] of [[[whombat], 'was removed; what you typed for it was not saved.'], [[replaced, whombat], 'has another key now, so it may be another client; what you typed for it was not saved.']]) {
    // Found out by a read, or by the save itself.
    for (const save of [false, true]) {
      const [, b, srv] = two({ 'named-clients': [desk, whombat] });
      b.S.side = { kind: 'client', id: 'desk' };
      b.type('desk', { 'usd-per-month': '25' });
      srv.save({ 'named-clients': theirs });
      if (save) await b.save('saveLimits', b.form('desk', 'budget', { 'usd-per-month': '25' })); else await b.run('loadClientUsage(true)');
      assert.deepEqual(srv.values['named-clients'], theirs);
      const note = b.visible(b.run('clientsNoteHTML()'));
      assert.ok(note.includes(`Desk ${words}`), note);
      assert.equal(note.split('not saved').length, 2, 'once');
      assert.equal(b.run("hasDraft('desk')"), false);
      assert.equal(b.run('draftsWaiting()'), false);
      b.S.private = true;
      assert.ok(!b.visible(b.run('clientsNoteHTML()')).includes('Desk'));
      b.S.private = false;
      b.run("namedAction('named-note-ok')");
      assert.equal(b.run('clientsNoteHTML()'), '');
      // Someone makes another Desk later: it starts clean.
      srv.save({ 'named-clients': [replaced] });
      await b.run('loadClientUsage(true)');
      assert.ok(!b.panel('desk').includes('value="25"'));
    }
  }
  // A key replaced here is still the same client: what is typed goes with it.
  const page = clients({ 'named-clients': [desk] });
  page.type('desk', { 'usd-per-month': '25' });
  ask(page, 'replace');
  await yes(page, 'replace');
  assert.ok(page.panel('desk').includes('value="25"'));
});

// ---- caps for Home, and a conflict that is over

test('reading the usage takes in a budget changed or removed elsewhere, and keeps what is typed and changed here', async () => {
  const usage = { clients: { desk: { usd_month: 40, accounting: 'ready' } } };
  const [, b, srv] = two({ routing: 'least-used', 'named-clients': [{ ...desk, 'usd-per-month': 40 }] }, { usage });
  const blocked = () => b.run("!!namedBudgetState(S.config.values['named-clients'][0])?.blocked");
  assert.equal(blocked(), true);
  b.config.values.routing = 'round-robin';
  b.type('desk', { 'tokens-per-day': '7' });
  srv.save({ 'named-clients': [desk] });
  await b.run('loadClientUsage(true)');
  assert.equal(blocked(), false, 'Home has nothing to warn about any more');
  assert.equal(b.run('JSON.stringify(configChanges())'), '{"routing":"round-robin"}');
  assert.ok(b.panel('desk').includes('value="7"'));
  // Nothing new: the settings stay the objects they are.
  const values = b.config.values;
  await b.run('loadClientUsage(true)');
  assert.equal(b.config.values, values);
});

test('a conflict that is settled is over at once', async () => {
  const [a, b] = two({ 'named-clients': [desk] });
  await a.save('saveLimits', a.form('desk', 'budget', { 'usd-per-month': '50' }));
  await b.save('saveLimits', b.form('desk', 'budget', { 'usd-per-month': '20' }));
  assert.ok(b.panel('desk').includes('data-failed="budget"'));
  // Their amount, typed here: there is nothing left to decide.
  await b.save('saveLimits', b.form('desk', 'budget', { 'usd-per-month': '50' }));
  assert.ok(!b.panel('desk').includes('data-failed'));
  assert.ok(!b.list().includes('Not saved'));
});

test('See its requests asks for the client itself, not for its name, also while names are hidden', () => {
  const page = clients({ 'named-clients': [laptop] }, { private: true });
  assert.ok(page.panel('laptop').includes('data-config-act="named-requests" data-id="laptop"'));
  const asked = [];
  page.d.context.openRequests = (filter) => asked.push(clone(filter));
  page.run("namedAction('named-requests', 'laptop')");
  assert.deepEqual(asked, [{ client: 'laptop' }]);
});

// ---- the panel follows what is saved, one client at a time

// The fields of the open panel, as a page has them.
function fieldsOf(page, id, names) {
  const parts = { classes: {}, save: { classList: { toggle: (_, on) => { parts.lit = on; } } }, undo: { hidden: true } };
  const form = { dataset: { id, part: 'budget' }, querySelector: (sel) => (sel.includes('submit') ? parts.save : parts.undo) };
  const fields = Object.fromEntries(names.map((name) => [name, { name, form, hasAttribute: () => false, value: page.run(`savedText('${id}', '${name}')`), defaultValue: page.run(`savedText('${id}', '${name}')`) }]));
  page.d.context.document.querySelectorAll = (sel) => (sel.includes('data-client-field') ? Object.values(fields) : sel.includes('form[') ? [form] : []);
  return { ...fields, parts };
}

test('a field nobody touched follows what is saved while another is being typed in', async () => {
  const [a, b, srv] = two({ 'named-clients': [desk] });
  b.S.side = { kind: 'client', id: 'desk' };
  b.panel('desk');
  const page = fieldsOf(b, 'desk', ['usd-per-month', 'tokens-per-day']);
  b.type('desk', { 'tokens-per-day': '5555' });
  page['tokens-per-day'].value = '5555';
  await a.save('saveLimits', a.form('desk', 'budget', { 'usd-per-month': '777' }));
  await b.run('loadClientUsage(true)');
  b.run("followSaved('desk')");
  assert.equal(page['usd-per-month'].value, '777', 'the budget someone else set is on screen');
  assert.equal(page['tokens-per-day'].value, '5555');
  assert.equal(page.parts.lit, true);
  assert.equal(srv.saves.length, 1);
});

test('an edit counts from what the field said, not from what was saved behind it', async () => {
  const [a, b, srv] = two({ 'named-clients': [desk] });
  await a.save('saveLimits', a.form('desk', 'budget', { 'usd-per-month': '777' }));
  await b.run('loadClientUsage(true)');
  b.d.call('setDraft', 'desk', 'usd-per-month', '999', '');
  b.d.context.__form = b.form('desk', 'budget', { 'usd-per-month': '999' });
  await b.run('saveLimits(__form)');
  assert.equal(srv.values['named-clients'][0]['usd-per-month'], 777);
  assert.ok(b.panel('desk').includes('data-failed="budget"'));
});

test('a field never changes under someone typing in it, also when what is typed passes the saved amount', async () => {
  const [a, b, srv] = two({ 'named-clients': [{ ...desk, 'usd-per-month': 400 }] });
  b.S.side = { kind: 'client', id: 'desk' };
  b.panel('desk');
  const page = fieldsOf(b, 'desk', ['usd-per-month']);
  const field = page['usd-per-month'];
  b.d.context.document.activeElement = field;
  b.d.context.__field = field;
  const type = (value) => { field.value = value; b.run('clientTyped(__field)'); };
  // On the way from 400 to 4000 the field says 400 again, just as someone else saves 450.
  for (const v of ['4', '40', '400']) type(v);
  await a.save('saveLimits', a.form('desk', 'budget', { 'usd-per-month': '450' }));
  await b.run('loadClientUsage(true)');
  b.run("followSaved('desk')");
  assert.equal(field.value, '400');
  type('4000');
  b.d.context.__form = b.form('desk', 'budget', { 'usd-per-month': '4000' });
  await b.run('saveLimits(__form)');
  assert.equal(srv.values['named-clients'][0]['usd-per-month'], 450, 'asked first');
  assert.ok(b.panel('desk').includes('data-failed="budget"'));

  // Passing their amount on the way is no answer to it either.
  const [c, d2, srv2] = two({ 'named-clients': [{ ...desk, 'usd-per-month': 400 }] });
  d2.S.side = { kind: 'client', id: 'desk' };
  d2.panel('desk');
  const other = fieldsOf(d2, 'desk', ['usd-per-month'])['usd-per-month'];
  Object.assign(d2.d.context, { __field: other });
  d2.d.context.document.activeElement = other;
  await c.save('saveLimits', c.form('desk', 'budget', { 'usd-per-month': '450' }));
  await d2.run('loadClientUsage(true)');
  for (const v of ['45', '450', '4500']) { other.value = v; d2.run('clientTyped(__field)'); }
  d2.d.context.__form = d2.form('desk', 'budget', { 'usd-per-month': '4500' });
  await d2.run('saveLimits(__form)');
  assert.equal(srv2.values['named-clients'][0]['usd-per-month'], 450);

  // Asked, they take the other amount: nothing is unsaved, and the field says so once it is left.
  other.value = '450'; d2.run('clientTyped(__field)');
  assert.equal(d2.run('draftsWaiting()'), false);
  d2.d.context.document.activeElement = null;
  d2.run("followSaved('desk')");
  assert.equal(other.value, '450');
});

test('a form opened while something else was being saved works again after it', () => {
  const page = clients({ 'named-clients': [desk] });
  page.config.busy = true;
  assert.equal((page.run('newClientHTML()').match(/ data-busy disabled/g) || []).length, 4);
  const button = { disabled: true, removeAttribute: (k) => { button.gone = k; } };
  page.d.context.document.querySelectorAll = (sel) => (sel.includes('[data-busy]') ? [button] : []);
  page.run('busyOver()');
  assert.equal(button.disabled, false);
  assert.equal(button.gone, 'data-busy');
});

test('the same amount saved somewhere else is nothing unsaved here', async () => {
  const [a, b] = two({ 'named-clients': [desk] });
  b.type('desk', { 'usd-per-month': '25' });
  await a.save('saveLimits', a.form('desk', 'budget', { 'usd-per-month': '25' }));
  await b.run('loadClientUsage(true)');
  assert.equal(b.run('draftsWaiting()'), false);
});

test('a panel whose client was replaced is drawn again, also under someone typing', async () => {
  const [, b, srv] = two({ 'named-clients': [desk] });
  b.S.side = { kind: 'client', id: 'desk' };
  b.panel('desk');
  let left = 0;
  const el = b.run('document.createElement()');
  Object.assign(b.d.context.document, { activeElement: Object.assign(b.run('document.createElement()'), { matches: () => true, blur: () => { left++; } }), querySelector: () => Object.assign(el, { contains: () => true }) });
  assert.equal(b.run("SIDES.client.keep('desk')"), true);
  srv.save({ 'named-clients': [{ ...desk, key: 'fbx_anotheranotheranother01', 'usd-per-month': 914 }] });
  b.run('renderSide = () => {}');
  await b.run('refreshSettings()');
  assert.equal(b.run("SIDES.client.keep('desk')"), false);
  assert.equal(left, 1, 'what is typed next goes nowhere');
  // Sent from the old form before it was drawn again: refused.
  b.d.call('setDraft', 'desk', 'usd-per-month', '250', '');
  b.d.context.__form = b.form('desk', 'budget', { 'usd-per-month': '250' });
  await b.run('saveLimits(__form)');
  assert.equal(srv.values['named-clients'][0]['usd-per-month'], 914);
});

test('the form for a new client is locked while its key is being made', () => {
  const page = clients({ 'named-clients': [desk] });
  const locked = () => (page.run('newClientHTML()').match(/ disabled/g) || []).length;
  assert.equal(locked(), 0);
  page.config.busy = true;
  assert.equal(locked(), 4, 'the name, where it runs, and the button');
});

test('a save that fails is said in its own client’s panel, and in passing when that was left', async () => {
  const [a, b] = two({ 'named-clients': [{ ...desk, 'usd-per-month': 10 }, whombat] });
  b.S.side = { kind: 'client', id: 'desk' };
  b.type('desk', { 'usd-per-month': '50' });
  await a.save('saveLimits', a.form('desk', 'budget', { 'usd-per-month': '123' }));
  b.d.context.__form = b.form('desk', 'budget', { 'usd-per-month': '50' });
  const saving = b.run('saveLimits(__form)');
  b.run("S.side = { kind: 'client', id: 'whombat-cybex' }; SIDES.client.open('whombat-cybex')");
  await saving;
  assert.ok(!b.run("clientBodyHTML('whombat-cybex')").includes('data-failed'), 'not under another client');
  assert.equal(b.toasts.at(-1), 'Desk was not saved. Open it to see why.');
  b.run("S.side = { kind: 'client', id: 'desk' }; SIDES.client.open('desk')");
  const html = b.run("clientBodyHTML('desk')");
  assert.ok(html.includes('data-failed="budget"') && html.includes('changed to 123'));
  assert.ok(html.includes('value="50"'));
});

test('a name typed for a new client survives another page', () => {
  const page = clients({ 'named-clients': [desk] });
  page.d.raw("render = () => {}; S.config.named.create.label = 'Kitchen lap'");
  page.d.context.location.hash = '#/home';
  page.run('onRoute()');
  page.d.context.location.hash = '#/clients';
  page.run('onRoute()');
  assert.equal(page.run('S.config.named.create.label'), 'Kitchen lap');
});

test('a save that fails after people went to another page or client still says why when it is opened', async () => {
  const [a, b] = two({ 'named-clients': [{ ...desk, 'usd-per-month': 10 }, whombat] });
  b.d.raw('render = () => {}');
  b.S.side = { kind: 'client', id: 'desk' };
  b.type('desk', { 'usd-per-month': '50' });
  await a.save('saveLimits', a.form('desk', 'budget', { 'usd-per-month': '123' }));
  b.d.context.__form = b.form('desk', 'budget', { 'usd-per-month': '50' });
  const saving = b.run('saveLimits(__form)');
  b.d.context.location.hash = '#/home';
  b.run('S.side = null; onRoute()');
  await saving;
  b.run("SIDES.client.open('whombat-cybex'); SIDES.client.close('whombat-cybex'); S.side = { kind: 'client', id: 'desk' }; SIDES.client.open('desk')");
  assert.ok(b.run("clientBodyHTML('desk')").includes('changed to 123'));
});

test('a new client that couldn’t be saved after its panel was closed is said, and its name kept', async () => {
  const page = clients({ 'named-clients': [desk] }, { fail: 'disk full' });
  page.S.side = { kind: 'new-client', id: '' };
  page.named.create.label = 'Kitchen';
  const saving = page.run('addNamedClient()');
  page.S.side = null;
  await saving;
  assert.equal(page.toasts.at(-1), 'The new client was not saved. Open “Add a client” to see why.');
  page.S.side = { kind: 'new-client', id: '' };
  page.run("SIDES['new-client'].open()");
  const html = page.run('newClientHTML()');
  assert.ok(html.includes('disk full') && html.includes('value="Kitchen"'));
  assert.equal(page.run('editsWaiting()'), true, 'loading the page again asks about the name');
});

test('what is done for one client leaves another one’s failed save alone', () => {
  const page = clients({ 'named-clients': [desk, whombat] });
  page.S.side = { kind: 'client', id: 'whombat-cybex' };
  const fail = () => { page.named.failed = { part: 'budget', id: 'desk', lines: ['Not saved.'] }; };
  for (const act of ["namedAction('named-remove', 'whombat-cybex')", "namedAction('named-keep', 'whombat-cybex')", "namedAction('named-undo', 'whombat-cybex', { dataset: { section: 'budget' } })", "settledPart('budget')"]) {
    fail();
    page.run(act);
    assert.equal(page.named.failed?.id, 'desk', act);
  }
  page.S.side = { kind: 'client', id: 'desk' };
  page.run("namedAction('named-undo', 'desk', { dataset: { section: 'budget' } })");
  assert.equal(page.named.failed, null);
});

// ---------------------------------------------------------------- HiBox
//
// What HiBox adds to a client: a list of limits over time with a bar each, a cap on what runs
// at once and an extra for now (docs/hibox-client-limits.md); budgets that warn about a gap
// in the accounting without closing the key; finding and ordering clients; recording content.

const asPlain = (value) => JSON.parse(JSON.stringify(value));
// The Limits form and the config agree: both read tests/fixtures/hibox-limits-form.json.
const formCases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/hibox-limits-form.json'), 'utf8'));
// One line of a limits list, and the answer it comes in, as /api/clients/usage gives them.
const win = (over) => ({ unit: 'usd', every: 'week', limit: 20, used: 5, percent: 25, reached: false, ...over });
const usageOf = (windows, more = {}) => ({ limits: { strict: false, windows: 'ready' }, clients: {}, windows, last_used: {}, shared_last_used: [], running: {}, ...more });
const spent = (more) => ({ tokens_today: 0, usd_month: 0, unpriced_month: 0, unknown_tokens_today: 0, accounting: 'ready', ...more });
const six = ['Build server', 'Laptop', 'Desktop', 'Phone', 'CI runner', 'Whombat'].map((label) => ({ id: label.toLowerCase().replace(/ /g, '-'), label, key: `fbx_${label.length}abcdefghijklmnop` }));
const rowsOf = (html) => [...html.matchAll(/data-act="open-client" data-id="([^"]+)"/g)].map((m) => m[1]);
const panelOf = (page, id) => { page.S.side = { kind: 'client', id }; return page.panel(id); };

test('HiBox: without strict limits, missing prices and token counts warn and leave the key open', () => {
  const monthly = { ...laptop, 'usd-per-month': 100 };
  const daily = { ...whombat, 'tokens-per-day': 5000000 };
  const limits = { strict: false, timezone: 'Asia/Ho_Chi_Minh' };

  // Gaps alone: a warning that the total is a lower bound, never "blocked".
  let page = clients({ 'named-clients': [monthly, daily] }, { usage: { limits, clients: {
    laptop: spent({ usd_month: 12.5, unpriced_month: 2 }), 'whombat-cybex': spent({ tokens_today: 200, unknown_tokens_today: 3 }) } } });
  let list = page.visible(page.list());
  assert.ok(!list.includes('Blocked'), list);
  assert.ok(list.includes('at least $12.50 of $100.00'), list);
  assert.ok(list.includes('Budget not exact: 2 requests this month have no known price'), list);
  assert.ok(list.includes('Budget not exact: 3 requests today didn’t report their tokens'), list);
  assert.equal(page.run(`namedBudgetState(${JSON.stringify(monthly)})`).blocked, false);
  assert.deepEqual(asPlain(page.run('clientNeeds()')), [], 'Home has nothing to say about a key that is open');
  let panel = panelOf(page, 'laptop');
  assert.ok(page.visible(panel).includes('Budget not exact. 2 requests this month have no known price.'), page.visible(panel));
  assert.ok(page.visible(panel).includes('Counted as nothing, so the real use is higher.'));
  assert.match(panel, /class="notice warn client-blocked"[\s\S]*data-config-act="named-usage" data-id="laptop" data-scope="month">See these requests</);
  assert.ok(page.visible(panel).includes('Days, weeks and months start in this time zone: Asia/Ho_Chi_Minh'));
  assert.match(panelOf(page, 'whombat-cybex'), /data-config-act="named-usage" data-id="whombat-cybex" data-scope="day">See these requests</);

  // A cap that is reached is still a block, gaps or not, and the gaps are not what blocks it.
  page = clients({ 'named-clients': [monthly, daily] }, { usage: { limits, clients: {
    laptop: spent({ usd_month: 100, unpriced_month: 2 }), 'whombat-cybex': spent({ tokens_today: 5000000, unknown_tokens_today: 3 }) } } });
  list = page.visible(page.list());
  assert.ok(list.includes('Budget used up'), list);
  assert.ok(list.includes('Blocked: Today’s tokens are used up'), list);
  assert.ok(!list.includes('no known price') && !list.includes('didn’t report'), list);
  panel = page.visible(panelOf(page, 'laptop'));
  assert.ok(panel.includes('This month’s budget is used up.') && panel.includes('Its requests are refused until next month, unless you raise the budget.'), panel);
  assert.ok(page.visible(panelOf(page, 'whombat-cybex')).includes('Its requests are refused until midnight, server time, unless you raise the limit.'));
  assert.equal(page.run('clientNeeds().length'), 2);

  // A server that says nothing about its rules is read as strict, as Fusebox is.
  page = clients({ 'named-clients': [monthly] }, { usage: { clients: { laptop: spent({ usd_month: 12.5, unpriced_month: 2 }) } } });
  assert.ok(page.visible(page.list()).includes('Blocked: 2 requests this month have no known price'));
  assert.ok(!page.visible(panelOf(page, 'laptop')).includes('time zone'));
});

test('HiBox: each line of a limits list shows its use; spent is red with its reset, near is amber', async () => {
  const bao = {
    ...laptop,
    limits: [{ usd: 2, every: '5h' }, { usd: 20, every: 'week' }, { tokens: 5000000, every: 'day' }, { usd: 5, every: 'day', models: ['claude-opus-*'] }],
    'max-parallel': 2,
    boost: { usd: 10, until: '2026-12-31' },
  };
  const windows = [
    win({ every: '5h', limit: 2, used: 2.31, percent: 115, reached: true, warn: 80, resets_at: '2026-12-24T08:30:00Z' }),
    win({ limit: 30, used: 12.5, percent: 41, boost: 10, unpriced: 2, resets_at: '2026-12-27T17:00:00Z' }),
    win({ unit: 'tokens', every: 'day', limit: 5000000, used: 4200000, percent: 84, warn: 80, resets_at: '2026-12-24T17:00:00Z' }),
    win({ every: 'day', models: ['claude-opus-*'], limit: 5, used: 0, percent: 0, resets_at: '2026-12-24T17:00:00Z' }),
  ];
  const usage = (state) => usageOf({ laptop: windows, 'whombat-cybex': [win({ unit: 'requests', every: '1h', limit: 100, used: 3, percent: 3, default: true })] }, { limits: { strict: false, windows: state }, running: { laptop: 1 } });
  let page = clients({ 'named-clients': [bao, whombat] }, { usage: usage('ready') });
  for (const html of [page.list(), panelOf(page, 'laptop')]) {
    const seen = page.visible(html);
    assert.ok(seen.includes('$2.31 of $2.00 in 5 hours (spent)'), seen);
    assert.ok(seen.includes('$12.50 of $30.00 this week (boosted by $10.00, 2 requests without a price)'), seen);
    assert.ok(seen.includes('4.2M of 5M tokens today'), seen);
    assert.ok(seen.includes('$0.00 of $5.00 today on claude-opus-*'), seen);
    assert.ok(seen.includes('1 of 2 at once'), seen);
    assert.equal(html.match(/class="lbar err"/g).length, 1);
    assert.equal(html.match(/class="lbar warn"/g).length, 1);
    assert.equal(html.match(/<b class="err">115%<\/b>/g).length, 1);
  }
  assert.ok(page.visible(page.list()).includes('3 of 100 requests in 1 hour (default)'));
  assert.ok(!page.visible(page.list()).includes('no budget'), 'a client with limits is not said to have no budget');
  assert.ok(page.visible(panelOf(page, 'laptop')).includes('Change these under “More limits”.'));

  // While the use can't be read the figures would mislead: say why instead.
  page = clients({ 'named-clients': [bao] }, { usage: usage('refreshing') });
  assert.ok(page.visible(page.list()).includes('4 limits not checked: usage totals are refreshing'), page.visible(page.list()));
  assert.ok(!page.visible(page.list()).includes('in 5 hours'));

  // A client without a list has no such line, and an older server sends none.
  page = clients({ 'named-clients': [laptop] }, { usage: { clients: {} } });
  assert.ok(!page.list().includes('client-win') && !panelOf(page, 'laptop').includes('client-win'));

  // Saving the budget keeps the list, the cap and the boost.
  page = clients({ 'named-clients': [bao] });
  await page.save('saveLimits', page.form('laptop', 'budget', { 'usd-per-month': '20' }));
  assert.deepEqual(page.saves[0]['named-clients'][0], { ...bao, 'usd-per-month': 20 });
});

test('HiBox: each limit has a bar as full as its use, and says when one in use is whole again', () => {
  const page = clients({ 'named-clients': [laptop] }, { usage: usageOf({ laptop: [
    win({ every: '5h', limit: 2, used: 2.31, percent: 115, reached: true, resets_at: '2026-12-24T08:30:00Z' }),
    win({ percent: 41, used: 8.2, resets_at: '2026-12-27T17:00:00Z' }),
    win({ percent: 0, used: 0, resets_at: '2026-12-27T17:00:00Z' }),
  ] }) });
  const html = page.list();
  const bars = [...html.matchAll(/<b[^>]*>(\d+)%<\/b>.*?role="meter" aria-label="([^"]*)" aria-valuemin="0" aria-valuemax="100" aria-valuenow="(\d+)">((?:<i[^>]*><\/i>)+)/g)].map((m) => [m[1], m[3], (m[4].match(/class="on"/g) || []).length, m[2]]);
  // Over the limit the bar is full and the figure says by how much.
  assert.deepEqual(bars.map((b) => b.slice(0, 3)), [['115', '100', 20], ['41', '41', 8], ['0', '0', 0]]);
  assert.equal(bars[1][3], '$8.20 of $20.00 this week', 'the bar is read out as what it measures');
  // Only a limit that is spent or in use says when it is whole again.
  assert.equal(html.match(/<span class="rs">resets [^<]+<\/span>/g).length, 2);
});

test('HiBox: with enough clients the list can be searched and put in order', () => {
  const windows = { laptop: [win({ percent: 90 })], phone: [win({ percent: 30 }), win({ percent: 55 })] };
  const page = clients({ 'api-keys': [shared], 'named-clients': six }, { usage: usageOf(windows, { last_used: { desktop: '2026-12-25T10:00:00Z', phone: '2026-12-24T10:00:00Z' } }) });
  const order = () => rowsOf(page.list());
  assert.match(page.list(), /<input id="client-find" type="search" value="" placeholder="Find a client"/);
  assert.match(page.list(), /<label class="sr-only" for="client-order">Order<\/label><select id="client-order"><option value="" selected>As configured<\/option><option value="name">Name<\/option><option value="used">Closest to a limit<\/option><option value="recent">Last used<\/option>/);
  assert.deepEqual(order(), [...six.map((c) => c.id), '~0'], 'a key without a name comes last');

  page.named.order = 'name';
  assert.deepEqual(order(), ['build-server', 'ci-runner', 'desktop', 'laptop', 'phone', 'whombat', '~0']);
  assert.match(page.list(), /<option value="name" selected>/);
  page.named.order = 'used';
  assert.deepEqual(order().slice(0, 2), ['laptop', 'phone']);
  page.named.order = 'recent';
  assert.deepEqual(order().slice(0, 2), ['desktop', 'phone']);

  // By name or by id, whatever the case; a key without a name has nothing to be found by.
  page.named.order = '';
  page.named.find = 'RUN';
  assert.deepEqual(order(), ['ci-runner']);
  page.named.find = 'build-';
  assert.deepEqual(order(), ['build-server'], 'the id, which the name does not spell that way');
  page.named.find = 'nothing like it';
  assert.deepEqual(order(), []);
  assert.ok(page.visible(page.list()).includes('No client matches.'));
  assert.ok(page.visible(page.list()).includes('7 keys'), 'the count is of all keys, found or not');
  // The field stays while it holds text, so the search can be undone.
  assert.match(page.list(), /id="client-find" type="search" value="nothing like it"/);

  // What is searched for is data: it is written into the page as text.
  page.named.find = '"><img src=x>';
  assert.ok(!page.list().includes('<img'));
});

test('HiBox: a short list has no search field, unless it is being searched', () => {
  const page = clients({ 'named-clients': [laptop, whombat] });
  assert.doesNotMatch(page.list(), /client-find|client-order/);
  page.named.find = 'lap';
  assert.match(page.list(), /client-find/);
  assert.deepEqual(rowsOf(page.list()), ['laptop']);
});

test('HiBox: the client closest to a limit comes first, and one without limits last', () => {
  const list = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, label: id.toUpperCase(), key: `fbx_${id}abcdefghijklmnopqrs` }));
  list[4]['usd-per-month'] = 10;
  const windows = { a: [win({ percent: 10 }), win({ percent: 70 })], b: [win({ percent: 95 })], c: [win({ percent: 130, reached: true })] };
  const page = clients({ 'named-clients': list }, { usage: usageOf(windows, { clients: { e: spent({ usd_month: 8 }) } }) });
  assert.deepEqual(list.map((c) => page.run(`namedFullest(${JSON.stringify(c)})`)), [70, 95, 130, 0, 80], 'the fullest of its limits or its budget, and nothing for none');
  const shown = () => asPlain(page.run('namedShown(namedClients()).map((c) => c.id)'));
  page.named.order = 'used';
  assert.deepEqual(shown(), ['c', 'b', 'e', 'a', 'd']);
  page.named.order = '';
  assert.deepEqual(shown(), ['a', 'b', 'c', 'd', 'e'], 'unordered, it is the order of the config');
  page.named.order = 'no-such-order';
  assert.deepEqual(shown(), ['a', 'b', 'c', 'd', 'e'], 'an order it does not know changes nothing');
  // While the lists can't be checked their figures order nothing.
  page.config.clientUsage.limits.windows = 'stale';
  assert.deepEqual(list.map((c) => page.run(`namedFullest(${JSON.stringify(c)})`)), [0, 0, 0, 0, 80]);
});

test('HiBox: a limits line is read as it is written, and written as it is read', () => {
  const { run } = clients({});
  const read = (text) => JSON.parse(run(`JSON.stringify(parseLimitLine(${JSON.stringify(text)}))`));
  assert.deepEqual(read('$2 every 5h'), { usd: 2, every: '5h' });
  assert.deepEqual(read('$20 every week'), { usd: 20, every: 'week' });
  assert.deepEqual(read('5M tokens every day'), { tokens: 5000000, every: 'day' });
  assert.deepEqual(read('300k tokens every 24 hours'), { tokens: 300000, every: '24h' });
  assert.deepEqual(read('500 requests every month'), { requests: 500, every: 'month' });
  assert.deepEqual(read('  $5  every day on claude-opus-*, claude-fable-* '), { usd: 5, every: 'day', models: ['claude-opus-*', 'claude-fable-*'] });
  for (const bad of ['2 every 5h', '$0 every day', '$2 every 5', '$2 every 200h', '$2 every 0h', '$2 every 2 day', '1.5 tokens every day', 'every day', '$2']) {
    assert.equal(typeof read(bad), 'string', bad);
  }
  for (const line of [{ usd: 2, every: '5h' }, { usd: 0.5, every: 'week' }, { tokens: 5000000, every: 'day' }, { requests: 500, every: '24h' }, { usd: 5, every: 'day', models: ['claude-opus-*', 'gpt-6-*'] }]) {
    assert.deepEqual(read(run(`limitLineText(${JSON.stringify(line)})`)), line);
  }
  const boost = (text) => JSON.parse(run(`JSON.stringify(parseBoost(${JSON.stringify(text)}))`));
  assert.deepEqual(boost('$10 until 2026-12-31'), { usd: 10, until: '2026-12-31' });
  assert.deepEqual(boost('$10, 2M tokens until 2026-12-31'), { usd: 10, tokens: 2000000, until: '2026-12-31' });
  assert.equal(typeof boost('$10'), 'string');
  assert.equal(typeof boost('$10 until next week'), 'string');
  assert.equal(run(`boostText(${JSON.stringify({ usd: 10, tokens: 2000000, until: '2026-12-31' })})`), '$10, 2000000 tokens until 2026-12-31');
});

test('HiBox: every line the form writes is read back as the same limit', () => {
  const { run } = clients({});
  const parse = (text) => asPlain(run(`parseLimitLine(${JSON.stringify(text)})`));
  const write = (value) => run(`limitLineText(${JSON.stringify(value)})`);
  for (const { text, value } of formCases.lines) {
    assert.deepEqual(parse(text), value, text);
    assert.equal(write(value), text, `written as it is read: ${text}`);
  }
  // What a person may type besides: short forms, other spacing, other case.
  for (const { text, value } of formCases.also_read) {
    assert.deepEqual(parse(text), value, text);
    assert.deepEqual(parse(write(value)), value, `once saved, "${text}" is read the same again`);
  }
});

test('HiBox: a line the config would refuse is refused in the form, with a reason', () => {
  const { run } = clients({});
  for (const text of formCases.refused.lines_text) {
    const answer = run(`parseLimitLine(${JSON.stringify(text)})`);
    assert.equal(typeof answer, 'string', `"${text}" was read as ${JSON.stringify(answer)}`);
    assert.match(answer, /^(write it as|the window is)/, text);
  }
  // Which of the two reasons: the amount, or the window.
  assert.match(run('parseLimitLine("$2 every 169h")'), /^the window is 1h to 168h/);
  assert.match(run('parseLimitLine("$2 every hour")'), /^the window is 1h to 168h/);
  assert.match(run('parseLimitLine("$0 every day")'), /^write it as/);
});

test('HiBox: an extra is read and written the same, and a wrong one says what is wrong', () => {
  const { run } = clients({});
  const parse = (text) => run(`parseBoost(${JSON.stringify(text)})`);
  for (const { text, value } of formCases.boosts) {
    assert.deepEqual(asPlain(parse(text)), value, text);
    assert.equal(run(`boostText(${JSON.stringify(value)})`), text);
  }
  for (const text of formCases.refused.boosts_text) assert.equal(typeof parse(text), 'string', `"${text}" was read as ${JSON.stringify(parse(text))}`);
  // A day the calendar does not have is named, not moved to the next month.
  assert.equal(parse('$10 until 2026-02-31'), '2026-02-31 is not a day');
  assert.equal(parse('$10 until 2027-02-29'), '2027-02-29 is not a day');
  assert.equal(parse('$10 until 2026-13-01'), '2026-13-01 is not a day');
  // Two amounts in one unit: the first would be lost without a word.
  assert.equal(parse('$10, $5 until 2026-12-31'), 'name each of dollars, tokens and requests once');
  assert.equal(parse('$10 until tomorrow'), 'write it as “$10 until 2026-12-31”');
});

test('HiBox: a very small amount is written in digits the form can read back', () => {
  const { run } = clients({});
  assert.equal(run('limitLineText({ usd: 0.000000001, every: "day" })'), '$0.000000001 every day');
  assert.equal(run('limitLineText({ usd: 0.00000025, every: "day" })'), '$0.00000025 every day');
  assert.equal(run('limitLineText({ usd: 0.5, every: "day" })'), '$0.5 every day');
  assert.equal(run('limitLineText({ usd: 1200, every: "month" })'), '$1200 every month');
  assert.equal(run('boostText({ usd: 0.000000001, until: "2026-12-31" })'), '$0.000000001 until 2026-12-31');
});

test('HiBox: More limits shows a limits list, what runs at once and a boost, and saves them', async () => {
  const bao = { ...laptop, limits: [{ usd: 2, every: '5h' }, { usd: 5, every: 'day', models: ['claude-opus-*'] }], 'max-parallel': 2, boost: { usd: 10, until: '2026-12-31' }, 'future-field': 'keep-me' };
  const page = clients({ 'named-clients': [bao, { ...whombat, limits: [] }] });
  let html = panelOf(page, 'laptop');
  assert.match(html, /<textarea id="limit-limits" name="limits" data-client-field[^>]*>\$2 every 5h\n\$5 every day on claude-opus-\*<\/textarea>/);
  assert.match(html, /id="limit-max-parallel" name="max-parallel"[^>]*min="0"[^>]*\s+value="2"/);
  assert.match(html, /id="limit-boost" name="boost"[^>]*type="text"[^>]*\s+value="\$10 until 2026-12-31"/);
  assert.ok(page.visible(html).includes('More limits 3 set'));
  // An empty list is a choice of its own (not even the defaults), so the form says it.
  assert.match(panelOf(page, 'whombat-cybex'), /<textarea id="limit-limits"[^>]*>none<\/textarea>/);
  assert.ok(page.visible(panelOf(page, 'whombat-cybex')).includes('More limits 1 set'));

  // A line that cannot be read is named by its number, nothing is sent, and what was typed stays.
  await page.save('saveLimits', page.form('laptop', 'limits', { limits: '$2 every 5h\ntwo dollars a day', 'max-parallel': '2' }));
  assert.equal(page.saves.length, 0);
  html = panelOf(page, 'laptop');
  assert.match(html, /<p class="note err" role="alert" data-failed="limits"><span>Limits, line 2: write it as “\$2 every 5h”, “5M tokens every day” or “500 requests every week”\.<\/span><\/p>/);
  assert.match(html, /two dollars a day<\/textarea>/);

  await page.save('saveLimits', page.form('laptop', 'limits', { limits: '$3 every 5h\n\n1M tokens every day', 'max-parallel': '0', boost: '$5 until 2027-01-15' }));
  assert.equal(page.saves.length, 1);
  const [saved] = page.saves[0]['named-clients'];
  assert.deepEqual(saved.limits, [{ usd: 3, every: '5h' }, { tokens: 1000000, every: 'day' }]);
  assert.equal(saved['max-parallel'], 0, 'nought takes the client out of the default, so it is written');
  assert.deepEqual(saved.boost, { usd: 5, until: '2027-01-15' });
  assert.equal(saved['future-field'], 'keep-me');
  assert.equal(saved.key, laptop.key);
  assert.doesNotMatch(panelOf(page, 'laptop'), /data-failed="limits"/, 'what was wrong is over');
  assert.match(panelOf(page, 'laptop'), /<textarea id="limit-limits"[^>]*>\$3 every 5h\n1000000 tokens every day<\/textarea>/);

  // Emptied fields leave the settings; "none" keeps an empty list.
  await page.save('saveLimits', page.form('laptop', 'limits', { limits: ' None ', 'max-parallel': '', boost: '' }));
  const [again] = page.saves[1]['named-clients'];
  assert.deepEqual(again.limits, []);
  assert.ok(!('boost' in again) && !('max-parallel' in again));
  await page.save('saveLimits', page.form('laptop', 'limits', { limits: '' }));
  assert.ok(!('limits' in page.saves[2]['named-clients'][0]));
  assert.deepEqual(page.saves[2]['named-clients'][1], { ...whombat, limits: [] }, 'the other client is as it was');
});

test('HiBox: the form names the line that is wrong, and saves nothing', async () => {
  const page = clients({ 'named-clients': [laptop] });
  const wrong = async (fields) => {
    page.run("dropDraft('laptop')");
    await page.save('saveLimits', page.form('laptop', 'limits', fields));
    return page.named.failed?.lines[0];
  };
  assert.equal(await wrong({ limits: '$2 every 5h\n\n$20 every fortnight\n$5 every day' }), 'Limits, line 2: write it as “$2 every 5h”, “5M tokens every day” or “500 requests every week”.');
  assert.equal(await wrong({ limits: '$2 every 500h' }), 'Limits: the window is 1h to 168h, day, week or month.', 'one line needs no number');
  assert.equal(await wrong({ boost: '$10 until 2026-02-31' }), 'Extra for now: 2026-02-31 is not a day.');
  assert.equal(await wrong({ 'max-parallel': '1.5' }), 'Requests at once: enter a whole number, or leave it empty.');
  assert.equal(await wrong({ 'max-parallel': '-1' }), 'Requests at once: enter a whole number, or leave it empty.');
  assert.equal(page.named.failed.part, 'limits', 'said in the form it is in');
  assert.deepEqual(page.saves, [], 'nothing was saved');
  // Letters in a number field: the browser gives an empty value and says it is bad.
  page.run("dropDraft('laptop')");
  const form = page.form('laptop', 'limits', { 'max-parallel': '' });
  form.elements['max-parallel'].validity = { badInput: true };
  page.d.context.__form = form;
  await page.run('saveLimits(__form)');
  assert.equal(page.named.failed.lines[0], 'Requests at once: enter a whole number, or leave it empty.');
  assert.deepEqual(page.saves, []);
});

test('HiBox: two tabs change the limits list of the same client: the second is told', async () => {
  const srv = server({ 'named-clients': [{ ...laptop, limits: [{ usd: 2, every: '5h' }] }] });
  const a = clients(null, { srv }), b = clients(null, { srv });
  await a.save('saveLimits', a.form('laptop', 'limits', { limits: '$3 every 5h' }));
  await b.save('saveLimits', b.form('laptop', 'limits', { limits: '$9 every week' }));
  assert.equal(srv.saves.length, 1, 'nothing is written over');
  assert.match(b.visible(panelOf(b, 'laptop')), /“Limits” was changed to \$3 every 5h somewhere else\./);
  assert.match(panelOf(b, 'laptop'), /\$9 every week<\/textarea>/, 'what was typed stays');
});

test('HiBox: recording a client’s content is one switch, said in the list, and left out of the file when off', async () => {
  const page = clients({ 'named-clients': [{ ...laptop, 'usd-per-month': 5, 'future-field': 'keep-me' }, whombat] });
  const on = () => /aria-checked="(\w+)"[^>]*data-config-act="named-record-content"/.exec(panelOf(page, 'laptop'))[1];
  assert.equal(on(), 'false');
  assert.ok(!page.visible(page.list()).includes('Content recorded'));
  assert.match(panelOf(page, 'laptop'), /<span id="named-record-content-label">Record content<\/span>/);

  await page.run("namedAction('named-record-content', 'laptop')");
  assert.deepEqual(page.saves[0]['named-clients'][0], { ...laptop, 'usd-per-month': 5, 'future-field': 'keep-me', 'record-content': true });
  assert.deepEqual(page.saves[0]['named-clients'][1], whombat, 'only this client is recorded');
  assert.deepEqual(page.toasts, ['What this client asks and is answered is now kept. Tell the people who use its key.']);
  assert.equal(on(), 'true');
  assert.equal(page.list().match(/Content recorded/g).length, 1);

  await page.run("namedAction('named-record-content', 'laptop')");
  assert.ok(!('record-content' in page.saves[1]['named-clients'][0]), 'the setting is left out, not set to false');
  assert.equal(page.toasts[1], 'This client is no longer recorded. What was kept stays until it is deleted or ages out.');
  assert.equal(on(), 'false');
  assert.ok(!page.list().includes('Content recorded'));
});

test('HiBox: renaming a client keeps its id, its key and every setting it has', async () => {
  const bao = { ...laptop, limits: [{ usd: 2, every: '5h' }], 'max-parallel': 2, boost: { usd: 10, until: '2026-12-31' }, 'record-content': true, 'usd-per-month': 50, models: ['claude-*'] };
  const page = clients({ 'named-clients': [bao, whombat] });
  // The form draws without a list of taken ids: it keeps the id it has.
  assert.match(panelOf(page, 'laptop'), /<form class="client-form" id="client-name" data-id="laptop" data-part="name"/);
  await page.save('renameNamedClient', page.form('laptop', 'name', { label: '  Bao’s desk ' }));
  assert.deepEqual(page.saves, [{ 'named-clients': [{ ...bao, label: 'Bao’s desk' }, whombat] }]);
  assert.ok(page.visible(page.list()).includes('Bao’s desk'));
  // A name another client has is refused, and nothing is sent.
  await page.save('renameNamedClient', page.form('laptop', 'name', { label: whombat.label.toUpperCase() }));
  assert.equal(page.saves.length, 1);
  assert.ok(page.visible(panelOf(page, 'laptop')).includes('Another client already has this name.'));
});
