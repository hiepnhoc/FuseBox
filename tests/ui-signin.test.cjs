'use strict';

// Adding an account from Home: every sign-in panel and the API key form, in the panel at
// the side, clicked through on the whole dashboard (tests/support/dashboard.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, accounts, account, plain } = require('./support/dashboard.cjs');

const panel = (page) => page.text('#acct-panel');
const bodies = (page) => plain(page.sent().map((c) => [`${c.method} ${c.path}`, c.body ?? null]));

const CONNECT = '#home-subs [data-act="open-panel"][data-panel="connect"]';
const CLOSE = '#drawer [data-act="close-side"]';
// The API key form is one step on from Connect an account.
async function keyForm(page) {
  await page.click(CONNECT);
  await page.click('#acct-panel [data-act="open-panel"][data-panel="key"]');
}

async function connect(provider, server) {
  const page = await open('#/home', { server });
  // Nothing may open by itself: the panel shows the link instead.
  page.tabs = [];
  page.window.open = (url) => { page.tabs.push(url); return null; };
  await page.click(CONNECT);
  await page.click(`#acct-panel [data-act="start-login"][data-provider="${provider}"]`);
  return page;
}

test('Connect an account offers every sign-in, and closing puts the page back', async () => {
  const page = await open('#/home');
  await page.click(CONNECT);
  assert.deepEqual(page.all('#acct-panel [data-act="start-login"]').map((b) => b.dataset.provider).sort(),
    ['antigravity', 'claude', 'codex', 'devin', 'kimi', 'kiro', 'meta', 'museai', 'vertex', 'xai']);
  assert.match(panel(page), /Kiro AWS Builder ID or IAM Identity Center/);
  assert.match(panel(page), /muse\.ai Meta’s Muse agent/);
  assert.match(page.find('#acct-panel [data-provider="kiro"] svg').getAttribute('class'), /logo-kiro/, 'Kiro has its own logo');
  assert.match(page.text('#side-title'), /Connect an account/);
  await page.click(CLOSE);
  assert.equal(page.has('#acct-panel'), false);
  assert.equal(page.S.panel, null);
});

test('a browser sign-in shows its link, waits, and lists the new account when it is done', async () => {
  let status = { status: 'pending' };
  const page = await connect('claude', {
    'POST /login/claude': { state: 's/1', url: 'https://claude.ai/oauth?state=s', callback: true, kind: 'redirect' },
    'GET /login/s%2F1': () => status,
  });
  assert.deepEqual(page.tabs, [], 'no tab opens by itself');
  assert.match(panel(page), /Open the sign-in link in a private window, with the account you want/);
  assert.equal(page.find('#acct-panel .link').getAttribute('href'), 'https://claude.ai/oauth?state=s');
  assert.match(panel(page), /Waiting for you to approve in the browser/);
  await page.click('#acct-panel [data-act="copy"]');
  assert.deepEqual(page.copied, ['https://claude.ai/oauth?state=s']);

  await page.advance(1500);
  assert.match(panel(page), /Waiting for you to approve/);
  status = { status: 'done', message: 'new@example.com' };
  page.answers['GET /accounts'] = [...accounts(), account({ id: 'claude:new', label: 'new@example.com', email: 'new@example.com' })];
  await page.advance(1500);
  assert.match(panel(page), /Signed in new@example\.com is ready to serve requests/);
  await page.reread();
  assert.match(page.text('#home-subs'), /new@example\.com/);
  const asked = page.calls.length;
  await page.advance(10_000);
  assert.equal(page.calls.slice(asked).filter((c) => c.path.startsWith('/login/')).length, 0, 'it stops asking');
});

test('closing the panel stops asking the server about the sign-in', async () => {
  const page = await connect('claude', { 'POST /login/claude': { state: 's1', url: 'https://claude.ai/x', callback: true }, 'GET /login/s1': { status: 'pending' } });
  await page.click(CLOSE);
  const asked = page.calls.length;
  await page.advance(10_000);
  assert.equal(page.calls.slice(asked).filter((c) => c.path.startsWith('/login/')).length, 0);
});

test('a server that cannot take the redirect asks for the address, and keeps it while waiting', async () => {
  let status = { status: 'pending' };
  let refuse = true;
  const page = await connect('codex', {
    'POST /login/codex': { state: 's2', url: 'https://auth.openai.com/x', callback: false, kind: 'redirect' },
    'GET /login/s2': () => status,
    'POST /login/s2/code': () => { if (refuse) throw fail(400, 'that address has no <code>'); return { label: 'two@example.com' }; },
  });
  assert.match(panel(page), /can't receive the redirect \(port 1455 is busy\)\. Paste the URL below/);
  await page.submit('#acct-panel form[data-form="paste"]');
  assert.deepEqual(bodies(page).slice(1), [], 'an empty box sends nothing');

  await page.type('#paste-url', ' http://localhost:1455/?bad ');
  await page.submit('#acct-panel form[data-form="paste"]');
  assert.match(panel(page), /that address has no <code>/);
  assert.equal(page.find('#acct-panel form button[type="submit"]').disabled, false, 'it can be tried again');

  refuse = false;
  await page.type('#paste-url', 'http://localhost:1455/?code=1');
  await page.submit('#acct-panel form[data-form="paste"]');
  assert.deepEqual(bodies(page), [['POST /login/s2/code', { input: 'http://localhost:1455/?bad' }], ['POST /login/s2/code', { input: 'http://localhost:1455/?code=1' }]]);
  assert.match(panel(page), /Signed in two@example\.com/);
  status = { status: 'error', message: 'too late' };
  await page.advance(5000);
  assert.match(panel(page), /Signed in/, 'a finished sign-in is not asked about again');
});

test('a device sign-in shows the code to check', async () => {
  const page = await connect('kimi', { 'POST /login/kimi': { state: 's3', url: 'https://www.kimi.com/device', kind: 'device', user_code: 'ABCD-1234' }, 'GET /login/s3': { status: 'error', message: 'The code ran out' } });
  assert.deepEqual(page.tabs, [], 'no tab opens by itself');
  assert.equal(page.find('#acct-panel .link').getAttribute('href'), 'https://www.kimi.com/device');
  assert.match(panel(page), /Check the code matches ABCD-1234/);
  await page.click('#acct-panel [data-text="ABCD-1234"]');
  assert.equal(page.toast(), 'Code copied');
  await page.advance(1500);
  assert.match(panel(page), /The code ran out/);
});

test('a sign-in that cannot start says why', async () => {
  const page = await connect('xai', { 'POST /login/xai': () => { throw fail(502, 'accounts.x.ai did not answer'); } });
  assert.match(panel(page), /accounts\.x\.ai did not answer/);
});

test('a slow answer for one provider does not land in the panel of the next', async () => {
  let answer;
  const page = await connect('claude', {
    'POST /login/claude': () => new Promise((done) => { answer = done; }),
    'POST /login/codex': { state: 'second', url: 'https://auth.openai.com/second', callback: true },
    'GET /login/second': { status: 'pending' }, 'GET /login/first': { status: 'pending' },
  });
  await page.click(CLOSE);
  await page.click(CONNECT);
  await page.click('#acct-panel [data-provider="codex"]');
  answer({ state: 'first', url: 'https://claude.ai/first', callback: true });
  await page.settle();
  assert.equal(page.find('#acct-panel .link').getAttribute('href'), 'https://auth.openai.com/second');
});

test('Kiro asks for a start URL first; empty means Builder ID', async () => {
  const page = await connect('kiro', { 'POST /login/kiro': { state: 's4', url: 'https://oidc.example/authorize', callback: true }, 'GET /login/s4': { status: 'pending' } });
  assert.equal(page.document.activeElement.name, 'start_url');
  assert.equal(page.sent().length, 0);
  await page.type('#acct-panel input[name="region"]', ' eu-west-1 ');
  await page.submit('#acct-panel form');
  assert.deepEqual(bodies(page), [['POST /login/kiro', { start_url: '', region: 'eu-west-1' }]]);
  assert.match(panel(page), /Waiting for you to approve/);
  assert.equal(page.find('#acct-panel .link').getAttribute('href'), 'https://oidc.example/authorize');
  assert.deepEqual(page.tabs, []);
});

test('Kiro with an Identity Center sends its start URL', async () => {
  const page = await connect('kiro', { 'POST /login/kiro': { state: 's6', url: 'https://oidc.example/authorize', callback: true }, 'GET /login/s6': { status: 'pending' } });
  await page.type('#acct-panel input[name="start_url"]', ' https://d-0000000000.awsapps.com/start ');
  await page.submit('#acct-panel form');
  assert.deepEqual(bodies(page), [['POST /login/kiro', { start_url: 'https://d-0000000000.awsapps.com/start', region: '' }]]);
});

test('muse.ai: a window that cannot open leaves the way to paste a token', async () => {
  const page = await connect('museai', {
    'POST /login/museai': () => { throw fail(400, 'No Chrome on this machine'); },
    'POST /museai/token': (body) => { if (!body.input.includes('token')) throw fail(400, 'That is not what the snippet copies'); return { label: 'muse.ai one' }; },
  });
  assert.equal(page.sent().length, 0, 'nothing is started before a way is chosen');
  await page.click('#acct-panel [data-act="museai-window"]');
  assert.deepEqual(bodies(page), [['POST /login/museai', {}]]);
  assert.match(panel(page), /No Chrome on this machine/);
  await page.type('#museai-token', 'nonsense');
  await page.submit('#acct-panel form[data-form="museai-token"]');
  assert.match(panel(page), /That is not what the snippet copies/);
  assert.equal(page.find('#museai-token').value, 'nonsense', 'the box keeps what was pasted');
  await page.type('#museai-token', '{"token":"made-up"}');
  await page.submit('#acct-panel form[data-form="museai-token"]');
  assert.match(panel(page), /Signed in muse\.ai one/);
  assert.deepEqual(bodies(page), [['POST /museai/token', { input: 'nonsense' }], ['POST /museai/token', { input: '{"token":"made-up"}' }]]);
});

test('muse.ai: a Chrome window that opens waits for the sign-in in it, and the snippet can be copied', async () => {
  let status = { status: 'pending' };
  const page = await connect('museai', { 'POST /login/museai': { state: 'w1', kind: 'window' }, 'GET /login/w1': () => status });
  await page.click('#acct-panel [data-toast="Snippet copied"]');
  assert.match(page.copied[0], /api\/hatch\/token/);
  await page.click('#acct-panel [data-act="museai-window"]');
  assert.match(panel(page), /Sign in to muse\.ai in the Chrome window/);
  assert.match(panel(page), /Waiting for you to sign in in that window/);
  status = { status: 'done', message: 'muse.ai two' };
  await page.advance(1500);
  assert.match(panel(page), /Signed in muse\.ai two/);
});

test('Vertex AI takes a service account key', async () => {
  let ok = false;
  const page = await connect('vertex', { 'POST /vertex': () => { if (!ok) throw fail(400, 'not a service account'); return { label: 'project-1' }; } });
  await page.type('#acct-panel textarea', '{"type":"x"}');
  await page.submit('#acct-panel form');
  assert.match(panel(page), /not a service account/);
  assert.equal(page.find('#acct-panel button[type="submit"]').disabled, false);
  ok = true;
  await page.type('#acct-panel input[name="location"]', 'global');
  await page.submit('#acct-panel form');
  assert.deepEqual(bodies(page).at(-1), ['POST /vertex', { json: '{"type":"x"}', location: 'global' }]);
  assert.match(panel(page), /project-1 is ready/);
});

test('an API key goes to the chosen provider, and a refused one stays on the form', async () => {
  let ok = false;
  const page = await open('#/home', { server: { 'POST /keys': () => { if (!ok) throw fail(400, 'The key was refused'); return { ok: true }; } } });
  await keyForm(page);
  await page.click('#acct-panel [data-act="key-provider"][data-id="gemini"]');
  await page.type('#acct-panel input[name="api_key"]', 'made-up');
  await page.submit('#acct-panel form');
  assert.match(panel(page), /The key was refused/);
  assert.equal(page.find('#acct-panel input[name="api_key"]').value, 'made-up');
  ok = true;
  await page.submit('#acct-panel form');
  assert.deepEqual(bodies(page).at(-1), ['POST /keys', { api_key: 'made-up', base_url: '', provider: 'gemini' }]);
  assert.equal(page.has('#acct-panel'), false);
  assert.equal(page.toast(), 'Key added');
});

test('models of an OpenAI-compatible server are fetched, picked and filtered; aliases survive', async () => {
  const list = Array.from({ length: 14 }, (_, i) => `org/model-${i}`);
  const page = await open('#/home', { server: { 'POST /keys/models': (body) => { if (body.base_url.includes('bad')) throw fail(502, 'nobody there'); return { models: list }; }, 'POST /keys': { ok: true } } });
  await keyForm(page);
  await page.click('#acct-panel [data-act="key-provider"][data-id="compat"]');
  await page.click('#acct-panel [data-act="fetch-models"]');
  assert.match(panel(page), /Enter the base URL first/);
  await page.type('#acct-panel input[name="base_url"]', 'http://bad.test/v1');
  await page.click('#acct-panel [data-act="fetch-models"]');
  assert.match(panel(page), /nobody there/);
  await page.type('#acct-panel input[name="base_url"]', 'http://good.test/v1');
  await page.type('#acct-panel input[name="models"]', 'short=org/model-3');
  await page.click('#acct-panel [data-act="fetch-models"]');
  assert.match(panel(page), /good\.test · 14 models/);
  assert.doesNotMatch(panel(page), /nobody there/);
  const chosen = () => page.find('#acct-panel input[name="models"]').value;
  assert.equal(page.find('[data-act="pick-model"][data-id="org/model-3"]').getAttribute('aria-pressed'), 'true');

  await page.click('[data-act="pick-model"][data-id="org/model-5"]');
  assert.equal(chosen(), 'short=org/model-3, org/model-5');
  await page.type('#acct-panel input[name="key-model-filter"]', 'model-1');
  await page.click('[data-act="pick-all-models"]');
  assert.equal(chosen(), 'short=org/model-3, org/model-5, org/model-1, org/model-10, org/model-11, org/model-12, org/model-13');
  await page.click('[data-act="pick-no-models"]');
  assert.equal(chosen(), 'short=org/model-3, org/model-5', 'only what the filter shows is taken out');
  await page.type('#acct-panel input[name="key-model-filter"]', 'zzz');
  assert.match(panel(page), /No model matches/);
  await page.submit('#acct-panel form');
  const [, sent] = bodies(page).at(-1);
  assert.equal(sent.models, 'short=org/model-3, org/model-5');
  assert.equal(sent.base_url, 'http://good.test/v1');
});

test('Sign in again starts the sign-in of that account’s provider', async () => {
  const page = await open('#/accounts/codex%3Atwo', { server: { 'POST /login/codex': { state: 's5', url: 'https://auth.openai.com/x', callback: true }, 'GET /login/s5': { status: 'pending' } } });
  await page.click('[data-act="signin-again"]');
  await page.settle();
  assert.match(page.text('#side-title'), /Sign in with ChatGPT/);
  assert.match(panel(page), /Open the sign-in link/);
  assert.equal(page.find('#acct-panel .link').getAttribute('href'), 'https://auth.openai.com/x');
});

test('Sign in again for a Kiro account asks for its start URL again', async () => {
  const kiro = account({ id: 'kiro:k', provider: 'kiro', label: 'k@example.com', email: 'k@example.com', quota: { windows: [], updated_at: null } });
  const page = await open('#/accounts/kiro%3Ak', { server: { 'GET /accounts': [kiro] } });
  await page.click('[data-act="signin-again"]');
  assert.equal(page.document.activeElement.name, 'start_url');
  assert.equal(page.sent().length, 0);
});
