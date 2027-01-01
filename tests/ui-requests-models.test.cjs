'use strict';

// The Requests, Models and Processes pages, clicked through on the whole dashboard
// (tests/support/dashboard.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, request, models, routes, plain } = require('./support/dashboard.cjs');

const bodies = (page) => plain(page.sent().map((c) => [`${c.method} ${c.path}`, c.body ?? null]));

// ---------------------------------------------------------------- requests

const log = () => [
  request({ model: 'good-one' }),
  request({ model: 'broken-one', status: 500, error: 'it broke', session_id: 'ffff000011112222' }),
  request({ model: 'stopped-one', status: 499, failure_kind: 'client_cancelled' }),
  request({ model: 'moved-one', attempts: 2, account_id: 'codex:two', account: 'two@example.com', provider: 'codex',
    routing_attempts: [{ account: 'one@example.com', reason: 'rate_limited' }, { account: 'two@example.com', reason: 'least_used' }] }),
];
const shown = (page) => page.all('#req-body [data-req]').map((r) => r.querySelector('.m, .l2').textContent);

for (const phone of [false, true]) {
  test(`requests: the chips count and narrow the list (${phone ? 'phone' : 'desktop'})`, async () => {
    const page = await open('#/requests', { phone, server: { 'GET /requests': log() } });
    assert.deepEqual(shown(page), ['good-one', 'broken-one', 'stopped-one', 'moved-one']);
    const chip = (id) => page.click(`[data-act="req-chip"][data-id="${id}"]`);
    await chip('errors');
    assert.deepEqual(shown(page), ['broken-one']);
    assert.match(page.text('#req-list'), /it broke/);
    await chip('cancelled');
    assert.deepEqual(shown(page), ['stopped-one']);
    await chip('all');
    await page.type('#req-filter', 'MOVED');
    assert.deepEqual(shown(page), ['moved-one']);
    assert.match(page.text('[data-act="req-chip"][data-id="all"]'), /All 1/);
    await page.type('#req-filter', 'nothing like it');
    assert.match(page.text('#req-list'), /No requests match/);
  });

  test(`requests: a row opens to say why, one at a time, and narrows to its session (${phone ? 'phone' : 'desktop'})`, async () => {
    const page = await open('#/requests', { phone, server: { 'GET /requests': log() } });
    const row = (n) => `#req-body [data-req="${page.S.requests[n].id}"]`;
    await page.click(`${row(0)} .req-toggle`);
    assert.match(page.text(row(0)), /1,200 in|1\.2k in/i);
    await page.click(`${row(1)} .req-toggle`);
    assert.equal(page.all('#req-body .open').length, 1);
    await page.click(`${row(1)} [data-act="filter-session"]`);
    assert.deepEqual(shown(page), ['broken-one']);
    assert.equal(page.hash(), '#/requests?sess=ffff000011112222');
    await page.click('[data-act="clear-pill"]');
    assert.equal(page.hash(), '#/requests');
    assert.equal(shown(page).length, 4);
    await page.click(`${row(3)} .req-toggle`);
    await page.click(`${row(3)} [data-act="open-acc"]`);
    assert.equal(page.hash(), '#/accounts/codex%3Atwo');
  });
}

test('requests: an account in the address narrows the list', async () => {
  const page = await open('#/requests?acc=codex%3Atwo', { server: { 'GET /requests': log() } });
  assert.deepEqual(shown(page), ['moved-one']);
  assert.match(page.text('.pill'), /two@example\.com/);
});

test('requests: Pause holds new ones back and counts them', async () => {
  const page = await open('#/requests', { server: { 'GET /requests': log() } });
  await page.click('[data-act="pause"]');
  await page.live('request', request({ model: 'later-one' }));
  await page.advance(1000);
  assert.ok(!shown(page).includes('later-one'));
  assert.match(page.text('[data-act="pause"]'), /Resume · 1 new/);
  await page.click('[data-act="pause"]');
  assert.equal(shown(page)[0], 'later-one');
  await page.live('request', request({ model: 'next-one' }));
  await page.advance(1000);
  assert.equal(shown(page)[0], 'next-one', 'and they come in live again');
});

test('requests: clearing the filter empties its box too', async () => {
  const page = await open('#/requests', { server: { 'GET /requests': log() } });
  await page.type('#req-filter', 'broken');
  await page.go('#/models');
  await page.go('#/requests');
  assert.equal(page.find('#req-filter').value, 'broken');
  await page.click('[data-act="clear-filter"]');
  assert.equal(shown(page).length, 4);
  assert.equal(page.find('#req-filter').value, '');
});

// ---------------------------------------------------------------- models

test('models: the filter keeps what matches and can be cleared', async () => {
  const page = await open('#/models');
  await page.type('#model-filter', 'llama');
  assert.match(page.text('#models-root'), /llama-9/);
  assert.doesNotMatch(page.text('#models-root'), /gpt-6-luna/);
  await page.type('#model-filter', 'zzz');
  assert.match(page.text('#models-root'), /No model matches “zzz”/);
});

test('models: one is added for the provider its name points to, and taken off again', async () => {
  let taken = true;
  const page = await open('#/models', { server: {
    'POST /models/added': () => { if (taken) throw fail(409, 'gpt-8 is listed already'); return { ok: true }; }, 'DELETE /models/added': { ok: true },
  } });
  await page.click('#add-model-btn');
  const input = '#models-panel input[name="model"]';
  await page.type(input, 'gpt-8');
  assert.equal(page.find('[data-act="add-model-provider"][aria-pressed="true"]').dataset.id, 'codex');
  await page.submit('#models-panel form');
  assert.match(page.text('#models-panel'), /gpt-8 is listed already/);
  assert.equal(page.find(input).value, 'gpt-8');
  await page.click('[data-act="add-model-provider"][data-id="claude"]');
  await page.type(input, 'gpt-9');
  assert.equal(page.find('[data-act="add-model-provider"][aria-pressed="true"]').dataset.id, 'claude', 'a choice by hand stands');
  taken = false;
  await page.submit('#models-panel form');
  assert.equal(page.toast(), 'Added gpt-9');
  assert.equal(page.has('#models-panel form'), false);
  await page.click('[data-act="remove-model"][data-id="gpt-7"]');
  assert.deepEqual(bodies(page).slice(1), [['POST /models/added', { provider: 'claude', model: 'gpt-9' }], ['DELETE /models/added', { provider: 'codex', model: 'gpt-7' }]]);
  assert.equal(page.toast(), 'Removed gpt-7');
});

test('models: Refresh model lists says what changed, or why not', async () => {
  let answer = { asked: 2, new: ['gpt-8'], gone: ['gpt-5'] };
  const page = await open('#/models', { server: { 'POST /models/check': () => { if (!answer) throw fail(502, 'no answer'); return answer; } } });
  const check = async () => { await page.click('[data-act="check-models"]'); return page.toast(); };
  assert.equal(await check(), 'New: gpt-8. No longer listed: gpt-5.');
  answer = { asked: 2, new: [] };
  assert.equal(await check(), 'Asked 2 accounts; nothing new.');
  answer = { asked: 0, new: [] };
  assert.equal(await check(), 'Every account was checked in the last 10 minutes.');
  answer = null;
  assert.equal(await check(), 'no answer');
  assert.equal(page.find('[data-act="check-models"]').disabled, false);
});

test('models: one that keeps failing is marked as it happens, and leads to its errors', async () => {
  const page = await open('#/models');
  const broken = () => request({ model: 'llama-9', provider: 'openai-compat', account_id: 'compat-local:three', status: 503, error: 'overloaded' });
  for (let i = 0; i < 3; i++) await page.live('request', broken());
  await page.advance(1000);
  assert.match(page.text('#models-root'), /llama-9 failed 3 times in the last hour: 503, overloaded/);
  await page.click('[data-act="view-model"]');
  assert.equal(page.hash(), '#/requests');
  assert.equal(page.S.reqChip, 'errors');
  assert.equal(page.S.filter, 'llama-9');
});

test('models: a note about a model that is known by now stays away once dismissed', async () => {
  const at = new Date(Date.now() - 1000).toISOString();
  const page = await open('#/models', { server: { 'GET /routes': { ...routes(), removed_models: [{ model: 'gpt-7', at }] }, 'GET /models': models() } });
  assert.match(page.text('#models-panel'), /now knows gpt-7, so it was removed/);
  await page.click('[data-act="dismiss-removed"]');
  assert.equal(page.text('#models-panel'), '');
  assert.equal(page.storage.get('fusebox.removedSeen'), at);
});

// ---------------------------------------------------------------- playground

const stream = (chunks) => ({ headers: { 'x-fusebox-account': 'one@example.com' }, body: { getReader: () => ({ read: async () => (chunks.length ? { done: false, value: new TextEncoder().encode(chunks.shift()) } : { done: true }) }) } });

test('playground: an answer arrives in pieces, with who answered and what it used', async () => {
  const page = await open('#/models', { server: { 'POST /playground': () => stream([
    'data: {"choices":[{"delta":{"content":"Hel', 'lo"}}]}\n\ndata: not json\n\n', 'data: {"choices":[{"delta":{"content":" <b>there</b>"}}]}\n\ndata: {"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\ndata: [DONE]\n\n'])  } });
  await page.click('[data-act="open-play"]');
  await page.type('#play-prompt', 'Hi');
  await page.submit('#play-form');
  assert.equal(page.find('#play-out').textContent, 'Hello <b>there</b>');
  assert.match(page.text('#play-meta'), /Answered by one@example\.com .*12 in · 3 out/);
  assert.deepEqual(bodies(page), [['POST /playground', { model: 'claude-sonnet-5-6', prompt: 'Hi' }]]);
});

test('playground: a refusal and a failure half way are both shown', async () => {
  let answer = () => { throw fail(429, 'no quota left'); };
  const page = await open('#/models', { server: { 'POST /playground': () => answer() } });
  await page.click('[data-act="open-play"]');
  await page.submit('#play-form');
  assert.match(page.text('#models-play'), /no quota left/);
  answer = () => stream(['data: {"error":{"message":"the stream broke"}}\n\n']);
  await page.submit('#play-form');
  assert.match(page.text('#models-play'), /the stream broke/);
});

test('playground: Stop ends the wait', async () => {
  const page = await open('#/models', { server: { 'POST /playground': (body, url, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(new DOMException('Stopped', 'AbortError')))) } });
  await page.click('[data-act="open-play"]');
  await page.submit('#play-form');
  await page.click('[data-act="stop-play"]');
  assert.match(page.text('#play-meta'), /Stopped\./);
  await page.click('[data-act="close-play"]');
  assert.equal(page.S.play, null);
});

// ---------------------------------------------------------------- processes

const table = () => ({
  available: true, hook_seen: true, system: { load1: 1, num_cpu: 8, cpu_percent: 10, mem_used: 2 ** 30, mem_total: 2 ** 34, alerts: null },
  agents: [{ key: 'claude:10', kind: 'claude', pid: 10, name: 'project', cwd: '/home/me/project', status: 'busy', tool: '', subagents: [], tree_cpu: 12, tree_rss: 2 ** 28, started: new Date().toISOString(), pids: [10, 11], procs: [], alerts: [] }],
  others: [],
});

test('processes: a signal is sent after a yes, and the table is read again', async () => {
  let refuse = false;
  const page = await open('#/procs', { server: { 'GET /procs': table(), 'POST /procs/signal': () => { if (refuse) throw fail(400, 'not yours'); return { sent: 2 }; } } });
  assert.match(page.text(), /project/);
  const ask = '[data-act="procs-ask"][data-action="term"]';
  await page.click(ask);
  await page.click('[data-act="procs-cancel"]');
  assert.deepEqual(bodies(page), []);
  await page.click(ask);
  await page.click('[data-act="procs-do"]');
  assert.deepEqual(bodies(page), [['POST /procs/signal', { action: 'term', pids: [10, 11] }]]);
  assert.match(page.text('#procs-msg'), /End \(SIGTERM\) sent to .*2 processes/);
  const reads = page.calls.length;
  await page.advance(500);
  assert.ok(page.calls.slice(reads).some((c) => c.path.startsWith('/procs?')));
  refuse = true;
  await page.click(ask);
  await page.click('[data-act="procs-do"]');
  assert.match(page.text('#procs-msg'), /failed: not yours/);
});

test('processes: the table is read only while its page is open', async () => {
  const page = await open('#/procs', { server: { 'GET /procs': table() } });
  const reads = async () => { const from = page.calls.length; await page.advance(20_000); return page.calls.slice(from).filter((c) => c.path.startsWith('/procs?')).length; };
  assert.ok(await reads() > 1);
  await page.go('#/models');
  assert.equal(await reads(), 0);
});

// ---------------------------------------------------------------- recorded content

const kept = (over = {}) => ({ at: '2027-01-01T03:04:05Z', id: 7, client: 'laptop', provider: 'codex', model: 'gpt-x', status: 200,
  latency_ms: 1200, input_tokens: 10, output_tokens: 20, question: 'is <b>this</b> safe?', answer: 'It is.', ...over });

for (const phone of [false, true]) {
  test(`requests: recorded content is read, narrowed to a client and deleted after a yes (${phone ? 'phone' : 'desktop'})`, async () => {
    let stored = [kept(), kept({ id: 3, client: 'desktop', at: '2026-12-31T01:00:00Z', status: 502, question: 'x'.repeat(40), question_cut: true, answer: '', tools: ['shell', 'read'] })];
    const asked = [];
    const page = await open('#/requests', { phone, server: {
      'GET /requests': log(),
      'GET /content': (_, url) => {
        asked.push(url);
        const client = new URLSearchParams(url.split('?')[1]).get('client');
        return { records: stored.filter((r) => !client || r.client === client), recorded: ['laptop'], keep: { 'keep-days': 3, 'max-mb': 20, 'max-chars': 4000 } };
      },
      'DELETE /content': (_, url) => { const n = stored.length; stored = url.includes('client=laptop') ? stored.filter((r) => r.client !== 'laptop') : []; return { removed: n - stored.length }; },
    } });
    assert.equal(asked.length, 0, 'nothing is read until it is asked for');
    await page.click('[data-act="req-content"]');
    assert.deepEqual(asked, ['/content?limit=50']);
    assert.equal(page.find('#req-list'), null, 'the request log makes way');
    const items = () => page.all('.content-item').map((el) => page.text(el));
    assert.equal(items().length, 2);
    assert.match(items()[0], /laptop gpt-x 200 .*Asked is <b>this<\/b> safe\? Answered It is\./);
    assert.equal(page.all('.content-item b').length, 0, 'what was asked is shown as text, never run as a page');
    assert.match(items()[1], /desktop gpt-x 502 .*Asked x{40} … Answered Nothing Tools called ?: shell, read/);
    assert.match(page.text('#req-content'), /Kept 3 days, up to 20 MB; longer text is cut at 4000 characters\./);
    assert.equal(page.find('[data-act="content-older"]'), null, 'a short page has nothing older');

    await page.click('[data-act="content-client"][data-id="laptop"]');
    assert.equal(asked.at(-1), '/content?limit=50&client=laptop');
    assert.equal(items().length, 1);
    await page.click('[data-act="content-clear"]');
    assert.deepEqual(page.sent(), [], 'asking is not deleting');
    await page.click('[data-act="content-clear-no"]');
    await page.click('[data-act="content-clear"]');
    await page.click('[data-act="content-clear-yes"]');
    assert.deepEqual(bodies(page), [['DELETE /content?client=laptop', null]]);
    assert.match(page.text('#req-content'), /Nothing recorded yet/);
    await page.click('[data-act="content-client"][data-id=""]');
    assert.equal(items().length, 1, 'the other client’s stays');

    await page.click('[data-act="req-content"]');
    assert.equal(shown(page).length, 4, 'and back to the log');
  });
}

test('requests: recorded content pages back, says when nobody is recorded, and shows a failure', async () => {
  const full = Array.from({ length: 50 }, (_, i) => kept({ id: 100 - i, at: `2027-01-01T03:00:${String(59 - i).padStart(2, '0')}Z` }));
  const asked = [];
  let broken = false;
  const page = await open('#/requests', { server: {
    'GET /requests': log(),
    'GET /content': (_, url) => {
      asked.push(url);
      if (broken) throw fail(500, 'Could not read the content log');
      return url.includes('before=') ? { records: [kept({ id: 1, at: '2026-12-31T00:00:00Z', answer: 'the oldest' })], recorded: ['laptop'], keep: null } : { records: full, recorded: ['laptop'], keep: null };
    },
  } });
  await page.click('[data-act="req-content"]');
  await page.click('[data-act="content-older"]');
  assert.equal(asked.at(-1), `/content?limit=50&before=${encodeURIComponent('2027-01-01T03:00:10Z')}`);
  assert.equal(page.all('.content-item').length, 51);
  assert.match(page.text(page.all('.content-item').at(-1)), /the oldest/);
  assert.equal(page.find('[data-act="content-older"]'), null);
  broken = true;
  await page.click('[data-act="content-client"][data-id="laptop"]');
  assert.match(page.text('.content-error'), /Could not read the content log/);

  const empty = await open('#/requests', { server: { 'GET /requests': log(), 'GET /content': { records: [], recorded: [], keep: null } } });
  await empty.click('[data-act="req-content"]');
  assert.match(empty.text('#req-content'), /No client is recorded\. Open Config, Clients/);
  assert.equal(empty.find('[data-act="content-clear"]'), null);
});
