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
    S: { play: null, models: [{ id: 'claude-sonnet-5-5' }, { id: 'gemini-3.8-flash' }], routes: { groups: {} }, key: '' },
    PROVIDER: { claude: 'Claude', codex: 'Codex' },
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    who: (s) => s,
    acctLabel: (a) => a.label,
    planName: (a) => a.plan || '',
    fmt: (n) => String(n),
    ms: (n) => `${n} ms`,
    patch: (id) => patched.push(id),
    $: (sel) => elements[sel] || null,
    $$: () => [],
    document: { addEventListener: (type, fn) => { listeners[type] = fn; } },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../ui/playground.js'), 'utf8'), context);
  return { context, listeners, elements, patched };
}

test('the card opens in send mode with the old playground, and switches to inspect', () => {
  const { context, elements } = load();
  context.openPlay();
  assert.equal(context.S.play.mode, 'send');
  let html = context.playHTML();
  assert.match(html, /id="play-form"/);
  assert.match(html, /aria-pressed="true">Send a prompt/);
  elements['#play-prompt'] = { value: 'typed before switching' };
  context.setPlayMode('inspect');
  assert.equal(context.S.play.prompt, 'typed before switching', 'the draft survives the switch');
  html = context.playHTML();
  assert.match(html, /id="inspect-form"/);
  assert.match(html, /Inspect, don’t send/);
  assert.match(html, /claude-sonnet-5-5/, 'a sample request is filled in');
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
  const html = context.inspectedHTML({
    requested_model: 'big', model: 'claude-sonnet-5-5', mapped: { client: 'agent', from: 'big', to: 'claude-sonnet-5-5' },
    account: { id: 'file:a.json', label: 'Work', provider: 'claude', subscription: true, upstream_model: 'claude-sonnet-5-5' },
    shape: { path: 'translated', wire: 'messages', upstream_stream: true },
    dropped_controls: ['verbosity_unsupported'],
    route: [{ account: 'file:a.json', state: 'ready', next: true }],
    request: { url: 'https://api.anthropic.com/v1/messages', headers: [['authorization', '<redacted>']], body: { model: 'claude-sonnet-5-5' }, bytes: 27 },
    notes: ['Nothing was sent.'],
  });
  assert.match(html, /big<\/span> → /);
  assert.match(html, /mapped by agent/);
  assert.match(html, /Work <span class="meta">Claude subscription · claude-sonnet-5-5/);
  assert.match(html, /Translated to messages, streamed/);
  assert.match(html, /verbosity_unsupported/);
  assert.match(html, /ready · next/);
  assert.match(html, /authorization: &lt;redacted&gt;/);
  assert.match(html, /Nothing was sent\./);
});

test('a refusal is shown first, and nothing else is required', () => {
  const { context } = load();
  const html = context.inspectedHTML({ requested_model: 'nope', refusal: { status: 404, message: 'no available account serves model `nope`' } });
  assert.match(html, /^\s*<div class="inspect-out"[^>]*>\s*<p class="msg err">Refused with 404: no available account serves model `nope`<\/p>/);
});

test('a body that is not JSON is explained without calling the server', async () => {
  const { context } = load();
  let called = false;
  context.fetch = async () => { called = true; };
  context.openPlay();
  context.S.play.request = '{ not json';
  await context.runInspect();
  assert.equal(called, false);
  assert.match(context.S.play.inspectError, /isn't JSON/);
});

test('the model box is a real list of every id, grouped, keeping the current pick', () => {
  const { context } = load();
  context.S.routes.groups = { fast: { models: ['claude-sonnet-5-5'] } };
  context.openPlay();
  const html = context.playHTML();
  assert.match(html, /<select id="play-model" required>/);
  assert.doesNotMatch(html, /datalist/);
  assert.match(html, /<optgroup label="Model groups"><option value="fast">fast<\/option><\/optgroup>/);
  assert.match(html, /<optgroup label="claude"><option value="claude-sonnet-5-5" selected>/);
  assert.match(html, /<optgroup label="gemini"><option value="gemini-3.8-flash">/);
  context.S.play.model = 'gone-model';
  assert.match(context.playHTML(), /<option value="gone-model" selected>gone-model<\/option>/);
});

test('clicking a model id fills the model box when the card is open, and only then', () => {
  const { context, patched } = load();
  assert.equal(context.pickPlayModel('gemini-3.8-flash'), false, 'closed card: the click copies instead');
  context.openPlay();
  context.setPlayMode('inspect');
  assert.equal(context.pickPlayModel('gemini-3.8-flash'), true);
  assert.equal(context.S.play.model, 'gemini-3.8-flash');
  assert.equal(context.S.play.mode, 'send', 'it goes back to sending a prompt');
  assert.match(context.playHTML(), /<option value="gemini-3.8-flash" selected>/);
  assert.ok(patched.length >= 3);
  context.S.play.busy = true;
  assert.equal(context.pickPlayModel('claude-sonnet-5-5'), false, 'not while a prompt is running');
});

test('the account box lists the accounts serving the model, and drops a pick that does not', () => {
  const { context } = load();
  context.S.accounts = [
    { id: 'c1', label: 'one@x', provider: 'codex', plan: 'Plus' },
    { id: 'c2', label: 'two@x', provider: 'codex', plan: 'Plus' },
    { id: 'c3', label: 'off@x', provider: 'codex', disabled: true },
    { id: 'k1', label: 'kiro@x', provider: 'kiro' },
  ];
  context.S.routes.models = {
    'gpt-5.5': [{ account: 'c1', state: 'ready' }, { account: 'c2', state: 'cooling' }, { account: 'c3', state: 'disabled' }],
    'claude-sonnet-5-5': [{ account: 'k1', state: 'ready' }],
  };
  context.openPlay();
  Object.assign(context.S.play, { model: 'gpt-5.5', account: 'c2' });
  const html = context.playHTML();
  assert.match(html, /<select id="play-account"><option value="">Any account \(routing picks\)<\/option>/);
  assert.match(html, /<option value="c1">one@x · Codex · Plus<\/option>/);
  assert.match(html, /<option value="c2" selected>two@x · Codex · Plus · cooling<\/option>/);
  assert.doesNotMatch(html, /off@x|kiro@x/);
  context.S.play.model = 'claude-sonnet-5-5';
  assert.match(context.playAccountOptions(context.S.play), /<option value="k1">kiro@x/);
  assert.equal(context.S.play.account, '', 'two@x does not serve Claude, so any account');
});

test('an image or video model sets what the card makes, and the sample prompt follows', () => {
  const { context, listeners, elements } = load();
  assert.equal(context.playKindOf('muse-image'), 'image');
  assert.equal(context.playKindOf('gpt-image-2'), 'image');
  assert.equal(context.playKindOf('muse-video'), 'video');
  assert.equal(context.playKindOf('grok-imagine-video-1.5'), 'video');
  assert.equal(context.playKindOf('muse-chat'), 'text');
  context.openPlay();
  assert.equal(context.S.play.kind, 'text');
  elements['#play-model'] = { value: 'muse-video' };
  listeners.change({ target: { id: 'play-model' } });
  const P = context.S.play;
  assert.equal(P.kind, 'video');
  assert.match(P.prompt, /^A small boat/, 'an untouched sample prompt is swapped');
  const html = context.playHTML();
  assert.match(html, /id="play-shape"/);
  assert.match(html, /id="play-seconds"/);
  assert.doesNotMatch(html, /id="play-account"/, 'media goes wherever routing sends it');
  assert.match(html, />Make video</);
  delete elements['#play-model'];
  P.prompt = 'my own words';
  elements['#play-kind'] = { value: 'image' };
  listeners.change({ target: { id: 'play-kind' } });
  assert.equal(P.kind, 'image');
  assert.equal(P.prompt, 'my own words', 'a typed prompt is kept');
});

test('a media job is started, polled until it has a file, and shown', async () => {
  const { context } = load();
  const calls = [];
  const replies = [
    { id: 'muse_video_1', status: 'queued' },
    { id: 'muse_video_1', status: 'running' },
    { id: 'muse_video_1', status: 'succeeded', model: 'muse-video', url: '/v1/media/a.mp4', result: { url: '/v1/media/a.mp4' } },
  ];
  Object.assign(context, {
    performance: { now: () => 0 },
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    AbortController,
    DOMException,
    encodeURIComponent,
    fetch: async (url, init) => {
      calls.push([init.method, url, init.body && JSON.parse(init.body)]);
      return { ok: true, json: async () => replies.shift() };
    },
  });
  context.openPlay();
  Object.assign(context.S.play, { model: 'muse-video', kind: 'video', prompt: 'a boat', shape: '720x1280', seconds: '99' });
  await context.runPlayMedia();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['POST', '/api/playground/video', { model: 'muse-video', prompt: 'a boat', size: '720x1280', seconds: 60 }],
    ['GET', '/api/playground/video/muse_video_1', null],
    ['GET', '/api/playground/video/muse_video_1', null],
  ]);
  const P = context.S.play;
  assert.equal(P.busy, false);
  assert.equal(P.error, '');
  assert.deepEqual(JSON.parse(JSON.stringify(P.media)), [{ type: 'video', src: '/v1/media/a.mp4', alt: 'a boat' }]);
  assert.match(context.playHTML(), /<video src="\/v1\/media\/a.mp4" controls/);
});

test('a failed job says why; images come as links or bytes', () => {
  const { context } = load();
  assert.equal(context.playJobFailed({ status: 'failed', error: { message: 'muse.ai refused' } }), 'muse.ai refused');
  assert.equal(context.playJobFailed({ status: 'running' }), '');
  assert.equal(context.playJobDone({ status: 'done', video: { url: 'https://x/v.mp4' } }), true);
  const media = context.playMediaOf({ result: { data: [{ url: '/v1/media/a.webp' }, { b64_json: 'AAAA' }] } }, 'image', 'apple');
  assert.deepEqual(JSON.parse(JSON.stringify(media)), [
    { type: 'image', src: '/v1/media/a.webp', alt: 'apple' },
    { type: 'image', src: 'data:image/png;base64,AAAA', alt: 'apple' },
  ]);
});
