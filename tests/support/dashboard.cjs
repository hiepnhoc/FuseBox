'use strict';

// The whole dashboard, run from its own index.html and scripts on the test DOM
// (./dom.cjs), against a server made of plain functions. Tests click what a person
// clicks and read what they would see and what was sent.
//
// Time stands still except through `advance(ms)`; requests are answered as soon as
// `settle()` lets them. Pages are in their English source text, without the translation
// layer, unless `language` asks for it.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDocument, Target, TestEvent, TestFormData, TestMutationObserver } = require('./dom.cjs');

const ui = (name) => fs.readFileSync(path.join(__dirname, '../../ui', name), 'utf8').replace(/\r\n/g, '\n');
// Every script index.html names, in its order; the language layer loads on its own.
const SCRIPTS = [...ui('index.html').matchAll(/<script defer src="\/ui\/([\w.-]+)"/g)].map((m) => m[1]).filter((f) => !f.startsWith('i18n'));
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const inFuture = (ms) => new Date(Date.now() + ms).toISOString();
const HOUR = 3600e3;

// ---------------------------------------------------------------- sample data

const counters = (extra = {}) => ({ requests: 0, failures: 0, cancelled: 0, usage_missing: 0, usage_partial: 0, input_tokens: 0, output_tokens: 0, cache_tokens: 0, ...extra });

// An account as /api/accounts gives it (src/accounts.rs, src/mgmt.rs).
const account = (extra = {}) => ({
  id: 'claude:one', provider: 'claude', label: 'one@example.com', email: 'one@example.com', kind: 'oauth', group: null, file: 'claude-one.json',
  disabled: false, watch: null, cooldowns: {}, cooldown_kinds: {}, quota_reset_unknown: false, last_error: null, last_error_id: null, last_error_until: null,
  last_used: null, expires_at: inFuture(5 * HOUR), counters: counters(), priority: 0,
  quota: { windows: [
    { name: '5h', used: 40, resets_at: inFuture(2 * HOUR) },
    { name: 'week', used: 20, resets_at: inFuture(72 * HOUR) },
  ], updated_at: new Date().toISOString(), plan: 'max_20x' },
  banked_resets: null, google_hold: null, window_starter: null, models: ['claude-sonnet-5-6'], model_map: [], base_url: null, takes_billing: true, billing: null,
  banked_reset_plan: null, quota_attribution: { basis: 'estimate', current: [], previous: [] }, window_starter_supported: false, window_starter_selected: false, ...extra,
});

const accounts = () => [
  account(),
  account({ id: 'codex:two', provider: 'codex', label: 'two@example.com', email: 'two@example.com', file: 'codex-two.json', models: ['gpt-6-luna'],
    quota: { windows: [{ name: '5h', used: 90, resets_at: inFuture(HOUR) }, { name: 'week', used: 50, resets_at: inFuture(48 * HOUR) }], updated_at: new Date().toISOString(), plan: 'plus' } }),
  account({ id: 'compat-local:three', provider: 'openai-compat', label: 'local mad…', email: null, kind: 'api-key', group: 'local', file: null, expires_at: null, takes_billing: false,
    quota: { windows: [], updated_at: null }, models: ['llama-9'], model_map: [{ name: 'llama-9' }, { name: 'org/other', alias: 'other' }], base_url: 'http://127.0.0.1:9/v1' }),
];

// A line of the request log (src/metrics.rs).
let requestId = 0;
const request = (extra = {}) => ({
  id: ++requestId, ts: new Date().toISOString(), client: 'claude', client_app: null, model: 'claude-sonnet-5-6', provider: 'claude', account: 'one@example.com', account_id: 'claude:one',
  status: 200, error: null, failure_kind: null, latency_ms: 2400, ttft_ms: 800, stream_ms: 1600, input_tokens: 1200, output_tokens: 300, cache_tokens: 9000, cache_write_tokens: 0,
  usage_completeness: 'complete', attempts: 1, chunks: 0, transport: 'http', speed: 'standard', session_id: 'abcdef0123456789', session_source: 'session-id', routing_strategy: 'least-used',
  routing_reason: 'session_pinned', routing_warning: null, routing_attempts: [], source: { ip: '127.0.0.1', via: 'direct' }, key_label: 'Laptop', ...extra,
});

function overview(extra = {}) {
  const now = Math.floor(Date.now() / 60000);
  const zero = { requests: 0, failed: 0, cancelled: 0, usage_missing: 0, usage_partial: 0, tokens: 0, input_tokens: 0, output_tokens: 0, cache_tokens: 0, timed_output: 0, stream_ms: 0 };
  return {
    version: '0.0.0-test', started_at: new Date(Date.now() - HOUR).toISOString(), uptime_secs: 3600, base_url: 'http://127.0.0.1:8317', client_keys: [], named_clients: 1,
    routing: 'least-used', banked_resets: false, banked_reset_policy: { 'expiry-priority-hours': 168, 'auto-redeem': false },
    window_starter: { mode: 'off', accounts: [], model: 'claude-haiku-4-5-20251001', timezone: 'UTC', weekdays: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' },
    session_affinity: true, request_retry: 3, management_key: true,
    totals: { requests: 3, ok: 3, failed: 0, cancelled: 0, usage_missing: 0, usage_partial: 0, input_tokens: 3600, output_tokens: 900, cache_tokens: 27000 }, active: 0,
    series: Array.from({ length: 60 }, (_, i) => ({ ...zero, minute: now - 59 + i })),
    accounts: { total: 3, active: 3, cooling: 0, disabled: 0, signin: 0, providers: { claude: 1, codex: 1, 'openai-compat': 1 } }, models: 3, config_path: '/home/me/config.yaml', auth_dir: '/home/me/.fusebox', ...extra,
  };
}

const models = () => [
  { id: 'claude-sonnet-5-6', provider: 'claude', capabilities: {}, codex_catalog: false },
  { id: 'gpt-6-luna', provider: 'codex', capabilities: {}, codex_catalog: false },
  { id: 'gpt-7', provider: 'codex', capabilities: {}, codex_catalog: false, added: true },
  { id: 'llama-9', provider: 'openai-compat', capabilities: {}, codex_catalog: false },
];
const step = (id, upstream, extra = {}) => ({ account: id, upstream, state: 'ready', fallback: false, next: true, ...extra });
const routes = () => ({
  routing: 'least-used', session_affinity: true, request_retry: 3, background_model: null, removed_models: [], groups: { big: { models: ['claude-sonnet-5-6', 'llama-9'], balance: false } },
  models: { 'claude-sonnet-5-6': [step('claude:one', 'claude-sonnet-5-6')], 'gpt-6-luna': [step('codex:two', 'gpt-6-luna')], 'gpt-7': [step('codex:two', 'gpt-7')], 'llama-9': [step('compat-local:three', 'llama-9')] },
});

// /api/config/settings: `values` as the server fills them in, `defaults` the same without
// anything set (src/config_edit.rs).
const settingsDefaults = () => ({
  host: '127.0.0.1', port: 8317, 'auth-dir': '~/.fusebox', 'api-keys': [], 'named-clients': [], usage: { enabled: true, database: null, 'retention-days': 90 }, 'management-key': '', 'proxy-url': '',
  'request-retry': 3, 'first-token-timeout-seconds': 120, routing: 'least-used', 'latency-routing': false, 'five-hour-reserve-percent': 30, 'session-affinity': true, 'session-affinity-idle-seconds': 86400,
  'session-affinity-rebind-on': 'quota', 'session-affinity-subagents': true, 'provider-session-idle-seconds': 1800, 'prompt-cache': { scope: 'session', namespace: '', 'on-incompatible': 'drop' },
  'codex-websockets': true, 'claude-cloak': true, 'claude-subscription-fast-mode': false, 'banked-resets': false, 'banked-reset-policy': { 'expiry-priority-hours': 168, 'auto-redeem': false },
  'window-starter': { mode: 'off', accounts: [], model: 'claude-haiku-4-5-20251001', timezone: 'UTC', weekdays: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' }, debug: false, 'log-format': 'text',
  'claude-api-key': [], 'codex-api-key': [], 'gemini-api-key': [], 'vertex-api-key': [], 'kimi-api-key': [], 'xai-api-key': [], 'meta-api-key': [], 'openai-compatibility': [], tls: { enable: false, cert: '', key: '' },
  notifications: { 'sign-in-expired': true, 'provider-exhausted': true, 'account-used-up': false, 'runs-out-early': false, 'account-errors': false, 'client-new-address': true, 'banked-resets': true, renewals: true, 'renewals-day-before': false, webhooks: [] },
  'model-groups': {}, 'model-capabilities': {}, 'background-model': null, 'management-allow-remote': null, 'force-model-prefix': false, 'oauth-model-alias': {}, 'oauth-excluded-models': {}, 'extra-models': {},
  'shutdown-timeout': 30, translation: { 'allow-service-tier': false }, embeddings: { concurrency: 1, 'cache-seconds': 0, 'cache-bytes': 16777216 },
  'request-limits': { 'text-body-bytes': 268435456, 'media-body-bytes': 268435456, 'max-in-flight': 0, 'max-in-flight-body-bytes': 0 },
  'stream-limits': { 'event-bytes': 16777216, 'media-event-bytes': 67108864, 'bootstrap-bytes': 2097152, 'pre-output-timeout-seconds': 0 },
});
const settings = (values = {}) => ({
  values: { ...settingsDefaults(), 'management-key': 'test-key', 'named-clients': [{ id: 'laptop', label: 'Laptop', key: 'fbx_abcdefghijklmnopqrstuvwx' }],
    'claude-api-key': [{ 'api-key': 'made-up-claude', 'base-url': null, label: 'Work key' }],
    'openai-compatibility': [{ name: 'local', 'base-url': 'http://127.0.0.1:9/v1', 'api-keys': ['made-up'], models: [{ name: 'llama-9' }], headers: {} }],
    'model-groups': { big: ['claude-sonnet-5-6', 'llama-9'] }, ...values },
  defaults: settingsDefaults(), revision: 'r1', path: '/home/me/config.yaml', ignored: [], restart_fields: [], restart_required: false,
});

// /api/usage/forecast before there is a history to forecast from (src/forecast.rs).
const forecast = (extra = {}) => ({ ready: false, reason: 'history', limits: {}, clients: {}, ...extra });

// /api/usage/dashboard for today (src/usage/store/dashboard.rs): two models, one client.
const usageRow = (id, provider, dollars, calls) => ({
  id, provider, accounts: 1, observations: calls, estimated_cost_nanos: dollars * 1e9, known_cost_nanos: dollars * 1e9, unpriced: 0, partial: 0, missing_usage: 0, models: [],
  tokens: { input: 1200 * calls, output: 300 * calls, cache_read: 9000 * calls, cache_write: 0 }, cache: { read: 9000 * calls, input: 10200 * calls },
});
function usage() {
  const day = new Date().toLocaleDateString('en-CA');
  return {
    range: { start: day, end: day, timezone: 'UTC' }, pricing: { version: 'test' },
    facets: { models: ['claude-sonnet-5-6', 'gpt-6-luna'], providers: ['claude', 'codex'], accounts: [], clients: [{ id: 'laptop', label: 'Laptop' }] },
    combined: {
      totals: { observations: 3, estimated_cost_nanos: 3e9, known_cost_nanos: 3e9, unpriced: 0, partial: 0, missing_usage: 0, tokens: { input: 3600, output: 900, cache_read: 27000, cache_write: 0 }, cache: { read: 27000, input: 30600 } },
      trend: [], trends: { provider: [], model: [] }, summarized_before_ms: null, proxy_first_event_at_ms: null, stack: 'provider',
      breakdowns: { model: [usageRow('claude-sonnet-5-6', 'claude', 2, 2), usageRow('gpt-6-luna', 'codex', 1, 1)], provider: [usageRow('claude', 'claude', 2, 2), usageRow('codex', 'codex', 1, 1)], account: [], client: [usageRow('laptop', 'claude', 3, 3)] },
    },
  };
}

// ---------------------------------------------------------------- page

const pathIn = (url) => url.replace(/^\/api/, '');

// Opens the dashboard at `hash`. `server` maps "METHOD /path" (without /api; the query is
// optional) to an answer, or to a function of (body, url) that returns or throws one.
// `fail(status, message)` makes an error answer.
async function open(hash = '#/overview', { server = {}, stored = { key: 'test-key', served: '1' }, phone = false, wait = true, userAgent = 'Linux', language = null } = {}) {
  const document = createDocument(ui('index.html'));
  const window = new Target();
  // Called without `window.` in front.
  for (const name of ['addEventListener', 'removeEventListener', 'dispatchEvent']) window[name] = window[name].bind(window);
  document.defaultView = window;
  const storage = new Map(Object.entries(stored).map(([k, v]) => [`fusebox.${k}`, v]));
  const calls = [];
  const sockets = [];
  const copied = [];
  const opened = { reloads: 0, downloads: [] };

  const answers = {
    'GET /overview': overview(), 'GET /accounts': accounts(), 'GET /requests': [request(), request({ model: 'gpt-6-luna', provider: 'codex', account_id: 'codex:two', account: 'two@example.com' })],
    'GET /models': models(), 'GET /routes': routes(), 'GET /config/settings': settings(), 'GET /config': { text: 'port: 8317\n', revision: 'r1' },
    'GET /usage/status': { health: { state: 'disabled', message: null }, imports: [], collectors: [] }, 'GET /clients/usage': { clients: {}, last_used: {}, shared_last_used: [] },
    'GET /client-identities': {}, 'GET /push': { subscriptions: [], public_key: null },
    'GET /usage/forecast': forecast(), 'GET /usage/dashboard': usage(), 'GET /usage/entrypoints': { breakdown: [], trend: [] }, 'GET /usage/speed': { breakdown: [], trend: [] },
    'GET /procs': { available: false, error: 'The process table is only read on macOS.' }, 'GET /healthz': { ok: true }, ...server,
  };
  const fetch = async (url, options = {}) => {
    const method = options.method || 'GET';
    const target = pathIn(String(url));
    const body = options.body == null ? undefined : JSON.parse(options.body);
    calls.push({ method, path: target, body, key: options.headers?.authorization?.replace('Bearer ', '') });
    let status = 200, answer;
    try {
      answer = answers[`${method} ${target}`] ?? answers[`${method} ${target.split('?')[0]}`];
      if (answer === undefined && /\/activity$/.test(target)) answer = { series: [], sessions: [] };
      if (typeof answer === 'function') answer = await answer(body, target, options);
      if (answer === undefined) throw fail(404, `no such endpoint: ${method} ${target}`);
    } catch (e) {
      if (!e.status) throw e;
      status = e.status;
      answer = { error: e.message };
    }
    if (answer?.body?.getReader) return { ok: true, status, statusText: '', headers: new Map(Object.entries(answer.headers || {})), body: answer.body, json: async () => ({}) };
    return { ok: status < 400, status, statusText: `HTTP ${status}`, headers: new Map(), json: async () => plain(answer), text: async () => JSON.stringify(answer) };
  };

  // Timers wait for advance().
  let now = 0, timerId = 0;
  const timers = new Map();
  const setTimer = (fn, ms = 0, every = 0) => { timers.set(++timerId, { fn, at: now + Math.max(0, Number(ms) || 0), every }); return timerId; };
  const settle = async (rounds = 12) => { for (let i = 0; i < rounds; i++) await new Promise((done) => setImmediate(done)); };
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort(([, x], [, y]) => x.at - y.at)[0];
      if (!next) break;
      const [id, t] = next;
      now = Math.max(now, t.at);
      if (t.every) t.at = now + t.every; else timers.delete(id);
      t.fn();
      await settle(4);
    }
    now = end;
    await settle();
  }

  class Socket {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this); }
    close() { if (this.readyState < 2) { this.readyState = 3; this.onclose?.(); } }
  }
  const media = (query) => Object.assign(new Target(), { matches: phone && query.includes('max-width'), media: query });
  const medias = new Map();
  let at = hash;
  const location = {
    origin: 'http://127.0.0.1:8317', protocol: 'http:', host: '127.0.0.1:8317', pathname: '/', get href() { return `${this.origin}/${at}`; },
    get hash() { return at; },
    set hash(value) { const next = value.startsWith('#') ? value : `#${value}`; if (next === at) return; at = next; queueMicrotask(() => window.hear(new TestEvent('hashchange'))); },
    reload() { opened.reloads++; },
  };
  const context = Object.assign(window, {
    document, location, console, URLSearchParams, AbortController, TextDecoder, TextEncoder, Intl, performance, structuredClone, queueMicrotask, DOMException, btoa, atob,
    URL: Object.assign(class extends URL {}, { createObjectURL: (blob) => { opened.downloads.push(blob.parts.join('')); return 'blob:test'; }, revokeObjectURL() {} }),
    Blob: class { constructor(parts) { this.parts = parts; } },
    fetch, WebSocket: Socket, FormData: TestFormData, crypto: globalThis.crypto,
    history: { replaceState: (state, title, url) => { at = url; }, pushState: (state, title, url) => { at = url; } },
    localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    navigator: { platform: 'Linux', userAgent, languages: ['en'], maxTouchPoints: 0, clipboard: { writeText: async (text) => { copied.push(text); } } },
    matchMedia: (query) => { if (!medias.has(query)) medias.set(query, media(query)); return medias.get(query); },
    CSS: { escape: (s) => String(s).replace(/[^\w-]/g, (c) => `\\${c}`) },
    setTimeout: (fn, ms) => setTimer(fn, ms), clearTimeout: (id) => timers.delete(id), setInterval: (fn, ms) => setTimer(fn, ms, ms), clearInterval: (id) => timers.delete(id),
    requestAnimationFrame: (fn) => setTimer(fn, 16), cancelAnimationFrame: (id) => timers.delete(id),
    getComputedStyle: () => ({ overflowX: 'visible', overflowY: 'visible' }), scrollTo() {}, scrollY: 0, innerWidth: phone ? 390 : 1280, innerHeight: 900, isSecureContext: false,
    fuseboxLanguage: { current: 'en', names: { en: 'English', vi: 'Tiếng Việt', zh: '中文' }, show: (t) => t, set: (code) => { opened.language = code; } },
  });
  context.window = context;
  vm.createContext(context);
  if (language) {
    Object.assign(context, { MutationObserver: TestMutationObserver, Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, NodeFilter: { FILTER_ACCEPT: 1, FILTER_REJECT: 2, SHOW_ELEMENT: 1, SHOW_TEXT: 4 } });
    context.navigator.languages = [language];
    vm.runInContext(ui('i18n.js'), context, { filename: 'ui/i18n.js' });
    const dictionary = document.head.children.at(-1);
    if (dictionary.onload) { vm.runInContext(ui(dictionary.src.replace('/ui/', '')), context); dictionary.onload(); }
  }
  for (const name of SCRIPTS) vm.runInContext(ui(name), context, { filename: `ui/${name}` });
  const run = (code) => vm.runInContext(code, context);
  if (wait) await settle();

  const find = (selector) => document.querySelector(selector);
  const need = (target) => {
    const el = typeof target === 'string' ? find(target) : target;
    if (!el) throw new Error(`The page has no ${target}`);
    return el;
  };
  const text = (target = '#view') => (typeof target === 'string' ? document.querySelectorAll(target).map((el) => read(el)).join(' ') : read(target)).replace(/\s+/g, ' ').trim();
  const page = {
    document, window: context, S: run('S'), run, calls, sockets, copied, opened, storage, answers, settle, advance, find, text,
    all: (selector) => document.querySelectorAll(selector),
    // For assertions: comparing an element itself would print the whole page when it fails.
    has: (selector) => !!find(selector),
    hash: () => at,
    // The requests sent since the last `sent()`, except plain reads of the pages' data.
    sent: () => calls.splice(0).filter((c) => c.method !== 'GET'),
    async go(next) { location.hash = next; await settle(); },
    async click(target) { need(target).click(); await settle(); },
    async type(target, value) { const el = need(target); el.value = value; el.dispatchEvent(new TestEvent('input')); await settle(); },
    async key(key, extra = {}) { const event = new TestEvent('keydown', { key, ...extra }); document.activeElement.dispatchEvent(event); await settle(); return event; },
    async change(target, value) { const el = need(target); el.value = value; el.dispatchEvent(new TestEvent('change')); await settle(); },
    // The account list is read again a moment after something changed it.
    async reread() { await advance(300); },
    async submit(target) { need(target).requestSubmit(); await settle(); },
    async live(type, data, extra = {}) { sockets.at(-1).onmessage({ data: JSON.stringify({ type, data, ...extra }) }); await settle(); },
    toast: () => (find('#toast').hidden ? '' : find('#toast').textContent),
  };
  return page;
}

// What a person reads: text with a space between elements.
function read(el) {
  if (el.data != null) return el.data;
  if (el.localName === 'script' || el.localName === 'style') return '';
  return el.childNodes.map(read).join(['span', 'b', 'i', 'a', 'small', 'code'].includes(el.localName) ? '' : ' ') + ' ';
}

function fail(status, message) { return Object.assign(new Error(message), { status }); }

module.exports = { open, fail, plain, account, accounts, request, overview, models, routes, settings, forecast, usage, inFuture, HOUR };
