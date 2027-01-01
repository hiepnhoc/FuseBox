const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// playground.js on its own, with the few app.js helpers it calls stubbed.
function load() {
  const listeners = {};
  const elements = {};
  const patched = [];
  const context = {
    S: { play: null, models: [{ id: 'claude-sonnet-5-5', provider: 'claude' }, { id: 'gemini-3.8-flash', provider: 'gemini' }], accounts: [], requests: [], config: { values: null }, key: '', private: false },
    PROVIDER: { claude: 'Claude', codex: 'Codex' }, HIDDEN: '••', DROPPED_CONTROL: { verbosity_unsupported: 'Verbosity' },
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    isErr: (r) => r.status >= 400, who: (s) => s, hideEmails: (s) => s, privateText: (s) => String(s ?? ''), acctLabel: (a) => a.label,
    fmt: (n) => String(n), tokRate: (n, t) => Math.round(n * 1000 / t),
    ms: (n) => `${n} ms`,
    foldHTML: (id, title, body) => `<details><summary>${title}</summary>${body}</details>`,
    patchChanged: (id) => patched.push(id),
    accountById: (id) => context.S.accounts.find((a) => a.id === id),
    modelInfo: (id) => context.S.models.find((m) => m.id === id) || {},
    modelListed: (id) => context.S.models.some((m) => m.id === id),
    modelNow: () => ({ next: {} }),
    isFallback: () => false, modelRoute: () => [], serviceName: (a) => a.provider, patch: (id) => patched.push(id),
    openSide: (kind, id) => { context.opened = [kind, id]; context.newPlay(id); },
    modelOptions: () => '', namedName: (c) => c.label,
    openPanel: (panel) => { context.opened = [panel]; },
    $: (sel) => elements[sel] || null,
    $$: () => [],
    document: { addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); } },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../ui/playground.js'), 'utf8'), context);
  return { context, listeners, elements, patched };
}

test('trying a model offers both ways at once, with a request of its own maker to check', () => {
  const { context, listeners } = load();
  context.openPlay();
  assert.deepEqual(context.opened, ['model', 'claude-sonnet-5-5']);
  let html = context.playHTML();
  assert.match(html, /id="play-form"/);
  assert.match(html, /Check without sending/);
  assert.match(html, /id="inspect-form"/);
  assert.match(html, /max_tokens/, 'a Claude request is filled in');
  for (const fn of listeners.input) fn({ target: { dataset: { play: 'prompt' }, value: 'typed here' } });
  assert.match(context.playHTML(), />typed here<\/textarea>/, 'what is typed survives a repaint');
  context.newPlay('gemini-3.8-flash');
  assert.match(context.S.play.request, /contents/);
});

test('without a model the search’s “Try a model” leads to connecting an account; else to the one used last', () => {
  const { context } = load();
  context.S.requests = [{ model: 'gone', status: 200 }, { model: 'claude-sonnet-5-5', status: 503 }, { model: 'gemini-3.8-flash', status: 200 }];
  context.openPlay();
  assert.deepEqual(context.opened, ['model', 'gemini-3.8-flash']);
  context.S.models = [];
  context.openPlay();
  assert.deepEqual(context.opened, ['connect']);
});

test('header lines become a map; lines without a name are ignored', () => {
  const { context } = load();
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.parseHeaderLines('user-agent: claude-cli/2.1.318 (external, cli)\n\nnot a header\nx-app:cli'))),
    { 'user-agent': 'claude-cli/2.1.318 (external, cli)', 'x-app': 'cli' },
  );
});

test('an inspection shows the model, account, path, route and redacted request', () => {
  const { context } = load();
  context.S.accounts = [{ id: 'file:b.json', label: 'Second' }];
  const html = context.inspectedHTML({
    requested_model: 'big', model: 'claude-sonnet-5-5', mapped: { client: 'agent', from: 'big', to: 'claude-sonnet-5-5' },
    account: { id: 'file:a.json', label: 'Work', provider: 'claude', subscription: true, upstream_model: 'claude-sonnet-5-5' },
    shape: { path: 'translated', wire: 'messages', upstream_stream: true },
    dropped_controls: ['verbosity_unsupported'],
    route: [{ account: 'file:a.json', state: 'ready', next: true }, { account: 'file:b.json', state: 'cooling' }],
    request: { url: 'https://api.anthropic.com/v1/messages', headers: [['authorization', '<redacted>']], body: { model: 'claude-sonnet-5-5' }, bytes: 27 },
    notes: ['Nothing was sent.'],
  });
  assert.match(html, /big<\/span> → /);
  assert.match(html, /Renamed by client <b>agent<\/b>/);
  assert.match(html, /data-id="file:a.json">Work<\/button> <span class="meta"><span>Claude subscription<\/span> · <span class="mono">claude-sonnet-5-5/);
  assert.match(html, /Translated<\/span> <span class="meta">messages · streamed/);
  assert.match(html, /Left out.*Verbosity/);
  assert.match(html, /After that.*Second<\/span> <span class="meta">paused/, 'the next account in line, by its name');
  assert.match(html, /authorization: &lt;redacted&gt;/);
  assert.match(html, /Nothing was sent\./);
});

test('a refusal is shown first, and nothing else is required', () => {
  const { context } = load();
  const html = context.inspectedHTML({ requested_model: 'nope', refusal: { status: 404, message: 'no available account serves model `nope`' } });
  assert.match(html, /^\s*<div class="inspect-out"[^>]*>\s*<p class="play-out err"><span>Refused with 404<\/span>: no available account serves model `nope`<\/p>/);
});

test('a body that is not JSON is explained without calling the server', async () => {
  const { context } = load();
  let called = false;
  context.fetch = async () => { called = true; };
  context.openPlay();
  context.S.play.request = '{ not json';
  await context.runInspect(true);
  assert.equal(called, false);
  assert.match(context.playResultHTML(), /The request isn’t JSON: .*Expected property/);
  context.S.private = true;
  assert.doesNotMatch(context.playResultHTML(), /Expected/, 'the reason quotes the request, so it goes with privacy');
});

test('checking without sending asks about exactly what Send would send', async () => {
  const { context } = load();
  const asked = [];
  context.fetch = async (url, opts) => { asked.push([url, JSON.parse(opts.body)]); return { ok: true, json: async () => ({ model: 'm' }) }; };
  context.newPlay('claude-sonnet-5-5');
  Object.assign(context.S.play, { prompt: 'Hello', model: 'claude-sonnet-5-5(high)' });
  await context.runInspect();
  assert.deepEqual(asked, [['/api/inspect', { format: 'chat', body: { model: 'claude-sonnet-5-5(high)', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'Hello' }] } }]]);
  assert.equal(context.S.play.inspected.model, 'm');
  // A request of one's own goes as it is, with its headers and client.
  Object.assign(context.S.play, { request: '{"contents":[]}', headers: 'x-app: cli', client: 'ci' });
  await context.runInspect(true);
  assert.deepEqual(asked[1][1], { body: { contents: [] }, headers: { 'x-app': 'cli' }, client: 'ci', model: 'claude-sonnet-5-5(high)' });
});

// ---------------------------------------------------------------- HiBox: one account, images and videos
//
// These open the whole dashboard (tests/support/dashboard.cjs) at a model's panel, click
// what a person clicks and read what they would see and what was sent.

const { open, fail, account, accounts, models, routes, inFuture, HOUR } = require('./support/dashboard.cjs');

// An answer streamed the way /api/playground streams it.
function streamed(words, { account: by = 'two@example.com', usage = { prompt_tokens: 7, completion_tokens: 3 } } = {}) {
  const blocks = [...words.map((w) => ({ choices: [{ delta: { content: w } }] })), { choices: [], usage }].map((v) => `data: ${JSON.stringify(v)}\n\n`);
  blocks.push('data: [DONE]\n\n');
  const chunks = blocks.map((b) => new TextEncoder().encode(b));
  return { headers: { 'x-fusebox-account': by }, body: { getReader: () => ({ read: async () => (chunks.length ? { value: chunks.shift(), done: false } : { done: true }) }) } };
}

const step = (id, upstream, extra = {}) => ({ account: id, upstream, state: 'ready', fallback: false, next: false, ...extra });
const codex = (n, extra = {}) => account({ id: `codex:${n}`, provider: 'codex', label: `${n}@example.com`, email: `${n}@example.com`, file: `codex-${n}.json`, models: ['gpt-6-luna'], ...extra });
function threeCodex() {
  const r = routes();
  r.models['gpt-6-luna'] = [step('codex:two', 'gpt-6-luna', { next: true }), step('codex:four', 'gpt-6-luna', { state: 'cooling', until: inFuture(HOUR) }), step('codex:five', 'gpt-6-luna', { state: 'disabled' })];
  return { 'GET /accounts': [...accounts(), codex('four'), codex('five', { disabled: true })], 'GET /routes': r };
}
const options = (page, selector) => page.all(`${selector} option`).map((o) => [o.getAttribute('value'), o.textContent]);

test('Send can go to one account: the box lists the accounts that serve the model, and the pick is sent', async () => {
  const page = await open('#/models/gpt-6-luna', { server: { ...threeCodex(), 'POST /playground': () => streamed(['Hel', 'lo.'], { account: 'four@example.com' }) } });
  const listed = options(page, '#play-account');
  assert.deepEqual(listed.map(([value]) => value), ['', 'codex:two', 'codex:four'], 'in the order routing asks them; one that is switched off is left out');
  assert.equal(listed[0][1], 'Any account (routing picks)');
  assert.match(listed[1][1], /^two@example\.com · ChatGPT/);
  assert.match(listed[2][1], /^four@example\.com · ChatGPT.* · Paused until /, 'an account that is paused says so, and can still be asked');
  assert.doesNotMatch(page.text('#play-account'), /one@example\.com|five@example\.com/, 'accounts without the model are not offered');

  page.sent();
  await page.change('#play-account', 'codex:four');
  await page.type('#play-prompt', 'Say hello');
  await page.submit('#play-form');
  assert.deepEqual(page.sent().map((c) => [c.method, c.path, c.body]), [['POST', '/playground', { model: 'gpt-6-luna', prompt: 'Say hello', account: 'codex:four' }]]);
  assert.match(page.text('#play-result'), /Hello\./);
  assert.match(page.text('#play-result'), /Answered by four@example\.com/);
  assert.equal(page.find('#play-account').value, 'codex:four', 'the pick stays for the next question');

  await page.change('#play-account', '');
  await page.submit('#play-form');
  assert.deepEqual(page.sent().map((c) => c.body), [{ model: 'gpt-6-luna', prompt: 'Say hello' }], 'any account: routing picks, nothing is named');
});

test('a check says that it shows routing’s pick when Send is set to one account', async () => {
  const inspected = { model: 'gpt-6-luna', account: { id: 'codex:two', label: 'two@example.com', provider: 'codex', subscription: true, upstream_model: 'gpt-6-luna' } };
  const page = await open('#/models/gpt-6-luna', { server: { ...threeCodex(), 'POST /inspect': inspected } });
  await page.click('[data-act="check-play"]');
  assert.doesNotMatch(page.text('#play-result'), /account you picked/);
  await page.change('#play-account', 'codex:four');
  await page.click('[data-act="check-play"]');
  assert.match(page.text('#play-result'), /Send goes only to the account you picked\. This is where routing would send it\./);
});

test('a pick that stops serving the model goes back to any account; a fallback has no account box', async () => {
  const server = threeCodex();
  const page = await open('#/models/gpt-6-luna', { server });
  await page.change('#play-account', 'codex:four');
  const r = routes();
  r.models['gpt-6-luna'] = [step('codex:two', 'gpt-6-luna', { next: true })];
  page.S.routes = page.run(`(${JSON.stringify(r)})`);
  page.run('patchModelSide(S.side.id)');
  assert.deepEqual(options(page, '#play-account').map(([value]) => value), ['', 'codex:two']);
  assert.equal(page.S.play.account, '');
  await page.go('#/models/big');
  assert.ok(page.has('#play-form'), 'a fallback can be tried');
  assert.equal(page.has('#play-account'), false, 'it picks among its models itself');
});

const media = () => {
  const r = routes();
  r.models['muse-video'] = [step('compat-local:three', 'muse-video', { next: true })];
  r.models['muse-image'] = [step('compat-local:three', 'muse-image', { next: true })];
  return { 'GET /routes': r, 'GET /models': [...models(), { id: 'muse-video', provider: 'openai-compat', capabilities: {}, codex_catalog: false }, { id: 'muse-image', provider: 'openai-compat', capabilities: {}, codex_catalog: false }] };
};

test('what a model makes is read from its name', async () => {
  const page = await open('#/models/gpt-6-luna');
  const kind = (id) => page.run(`playKindOf(${JSON.stringify(id)})`);
  assert.deepEqual(['muse-image', 'gpt-image-2', 'imagen-5', 'muse-video', 'grok-imagine-video-1.5', 'muse-chat', 'gpt-6-luna'].map(kind), ['image', 'image', 'image', 'video', 'video', 'text', 'text']);
  assert.equal(page.find('#play-kind').value, 'text');
  assert.ok(page.has('[data-act="check-play"]'));
});

test('an image or video model asks for a shape instead of an account, and the sample question follows', async () => {
  const page = await open('#/models/muse-video', { server: media() });
  assert.equal(page.find('#play-kind').value, 'video');
  assert.match(page.find('#play-prompt').value, /^A small boat/);
  assert.ok(page.has('#play-shape') && page.has('#play-seconds'));
  assert.equal(page.has('#play-account'), false, 'an image or a video goes wherever routing sends it');
  assert.equal(page.has('[data-act="check-play"]'), false, 'there is no text request to check');
  assert.equal(page.text('#play-acts [type="submit"]'), 'Make video');
  assert.match(page.text('#play-opts'), /A video takes about a minute\./);

  await page.change('#play-kind', 'image');
  assert.match(page.find('#play-prompt').value, /^A red apple/, 'an untouched sample question is swapped');
  assert.ok(page.has('#play-shape'));
  assert.equal(page.has('#play-seconds'), false);
  assert.equal(page.text('#play-acts [type="submit"]'), 'Make image');

  await page.type('#play-prompt', 'my own words');
  await page.change('#play-kind', 'text');
  assert.equal(page.find('#play-prompt').value, 'my own words', 'a typed question is kept');
  assert.equal(page.text('#play-acts [type="submit"]'), 'Send');
  assert.ok(page.has('#play-account') && page.has('[data-act="check-play"]'));
});

test('a video is started, asked about until it has a file, and shown', async () => {
  const replies = [{ id: 'muse_video_1', status: 'running' }, { id: 'muse_video_1', status: 'succeeded', model: 'muse-video', result: { url: '/v1/media/a.mp4' } }];
  const page = await open('#/models/muse-video', { server: { ...media(),
    'POST /playground/video': { id: 'muse_video_1', status: 'queued' }, 'GET /playground/video/muse_video_1': () => replies.shift() } });
  await page.type('#play-prompt', 'a boat');
  await page.change('#play-shape', '720x1280');
  await page.type('#play-seconds', '99');
  page.calls.length = 0;
  await page.submit('#play-form');
  const asked = () => page.calls.filter((c) => c.path.startsWith('/playground')).map((c) => [c.method, c.path, c.body]);
  assert.deepEqual(asked(), [['POST', '/playground/video', { model: 'muse-video', prompt: 'a boat', size: '720x1280', seconds: 60 }]], 'a video is at most a minute long');
  assert.match(page.text('#play-result'), /Making a video…/);
  assert.equal(page.text('#play-acts [type="submit"]'), 'Making…');
  assert.ok(page.has('[data-act="stop-play"]'));
  assert.equal(page.has('#play-result video'), false);

  await page.advance(3000);
  assert.equal(page.has('#play-result video'), false, 'still running');
  await page.advance(3000);
  assert.deepEqual(asked().slice(1), [['GET', '/playground/video/muse_video_1', undefined], ['GET', '/playground/video/muse_video_1', undefined]]);
  const video = page.find('#play-result video');
  assert.equal(video.getAttribute('src'), '/v1/media/a.mp4');
  assert.ok(video.hasAttribute('controls'));
  assert.equal(page.find('#play-result figcaption a').getAttribute('href'), '/v1/media/a.mp4');
  assert.match(page.text('#play-result'), /Open video/);
  assert.match(page.text('#play-result'), /Made in .* by muse-video/);
  assert.equal(page.text('#play-acts [type="submit"]'), 'Make video');
});

test('images come as links or as bytes, with the question as their description', async () => {
  const page = await open('#/models/muse-image', { server: { ...media(),
    'POST /playground/image': { id: 'muse_image_1', status: 'succeeded', result: { data: [{ url: '/v1/media/a.webp' }, { b64_json: 'AAAA' }] } } } });
  await page.type('#play-prompt', 'an apple');
  page.calls.length = 0;
  await page.submit('#play-form');
  assert.deepEqual(page.calls.filter((c) => c.method === 'POST').map((c) => [c.path, c.body]), [['/playground/image', { model: 'muse-image', prompt: 'an apple' }]], 'the model picks the shape unless one is chosen');
  assert.deepEqual(page.all('#play-result img').map((img) => [img.getAttribute('src'), img.getAttribute('alt')]), [['/v1/media/a.webp', 'an apple'], ['data:image/png;base64,AAAA', 'an apple']]);
});

test('a job that fails says why, one without a file says so, and Stop only stops the waiting', async () => {
  let answer = { id: 'muse_image_2', status: 'failed', error: { message: 'muse.ai refused the prompt' } };
  const page = await open('#/models/muse-image', { server: { ...media(), 'POST /playground/image': () => answer, 'GET /playground/image/muse_image_3': { id: 'muse_image_3', status: 'running' } } });
  await page.submit('#play-form');
  assert.match(page.text('#play-result [role="alert"]'), /muse\.ai refused the prompt/);
  assert.equal(page.has('#play-result img'), false);

  answer = { id: 'muse_image_2', status: 'succeeded', result: { data: [] } };
  await page.submit('#play-form');
  assert.match(page.text('#play-result [role="alert"]'), /The job finished without a file/);

  answer = () => { throw fail(503, 'no available account serves model `muse-image`'); };
  page.answers['POST /playground/image'] = answer;
  await page.submit('#play-form');
  assert.match(page.text('#play-result [role="alert"]'), /no available account serves model `muse-image`/);

  page.answers['POST /playground/image'] = { id: 'muse_image_3', status: 'queued' };
  await page.submit('#play-form');
  await page.click('[data-act="stop-play"]');
  assert.match(page.text('#play-result'), /Stopped waiting\. It may still be made on the server\./);
  assert.equal(page.has('#play-result [role="alert"]'), false);
  assert.equal(page.text('#play-acts [type="submit"]'), 'Make image');
  page.calls.length = 0;
  await page.advance(10000);
  assert.deepEqual(page.calls.filter((c) => c.path.startsWith('/playground')), [], 'nothing is asked after Stop');
});

// ---------------------------------------------------------------- HiBox: a question, clicked through
//
// These were in ui-requests-models.test.cjs for the card on the Models page; the same
// behaviour in the model's panel.

const pieces = (chunks, by = 'one@example.com') => ({ headers: { 'x-fusebox-account': by }, body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: new TextEncoder().encode(chunks.shift()) } : { done: true }) }) } });

test('an answer arrives in pieces, with who answered and what it used', async () => {
  const page = await open('#/models/claude-sonnet-5-6', { server: { 'POST /playground': () => pieces([
    'data: {"choices":[{"delta":{"content":"Hel', 'lo"}}]}\n\ndata: not json\n\n', 'data: {"choices":[{"delta":{"content":" <b>there</b>"}}]}\n\ndata: {"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n']) } });
  page.sent();
  await page.type('#play-prompt', 'Hi');
  await page.submit('#play-form');
  assert.equal(page.find('#play-out').textContent, 'Hello <b>there</b>', 'a piece cut in the middle is put together; what is not JSON is passed over; markup stays text');
  assert.equal(page.has('#play-out b'), false);
  assert.match(page.text('#play-result'), /Answered by one@example\.com/);
  assert.match(page.text('#play-result'), /12 tokens in, 3 out/);
  assert.match(page.text('#play-result'), /It counts as a request from the client “dashboard”\./);
  assert.deepEqual(page.sent().map((c) => [c.method, c.path, c.body]), [['POST', '/playground', { model: 'claude-sonnet-5-6', prompt: 'Hi' }]]);
});

test('a refusal and a failure half way are both shown', async () => {
  let answer = () => { throw fail(429, 'no quota left'); };
  const page = await open('#/models/claude-sonnet-5-6', { server: { 'POST /playground': () => answer() } });
  await page.submit('#play-form');
  assert.match(page.text('#play-result [role="alert"]'), /no quota left/);
  answer = () => pieces(['data: {"choices":[{"delta":{"content":"Half"}}]}\n\n', 'data: {"error":{"message":"the stream broke"}}\n\n']);
  await page.submit('#play-form');
  assert.match(page.text('#play-result [role="alert"]'), /the stream broke/);
  assert.doesNotMatch(page.text('#play-result'), /no quota left/, 'the answer before is gone');
  assert.equal(page.find('#play-out').textContent, 'Half', 'what had arrived stays');
  assert.equal(page.text('#play-acts [type="submit"]'), 'Send');
});

test('Stop ends the wait, and closing the panel ends the try', async () => {
  const page = await open('#/models/claude-sonnet-5-6', { server: { 'POST /playground': (body, url, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new DOMException('Stopped', 'AbortError')))) } });
  await page.submit('#play-form');
  assert.equal(page.text('#play-acts [type="submit"]'), 'Answering…');
  assert.match(page.text('#play-result'), /Waiting for the first word…/);
  await page.click('[data-act="stop-play"]');
  assert.match(page.text('#play-result'), /Stopped\./);
  assert.equal(page.has('#play-result [role="alert"]'), false);
  await page.click('[data-act="close-side"]');
  assert.equal(page.S.play, null);
});
