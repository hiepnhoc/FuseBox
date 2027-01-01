'use strict';

// Activity's requests (the live list, a request's side panel, recorded content), and the
// playground and Processes pages, clicked through on the whole dashboard
// (tests/support/dashboard.cjs). The Models page is in ui-models-page.test.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const { open, fail, request, plain } = require('./support/dashboard.cjs');

const bodies = (page) => plain(page.sent().map((c) => [`${c.method} ${c.path}`, c.body ?? null]));

// ---------------------------------------------------------------- requests

const log = () => [
  request({ model: 'good-one' }),
  request({ model: 'broken-one', status: 500, error: 'it broke', session_id: 'ffff000011112222' }),
  request({ model: 'stopped-one', status: 499, failure_kind: 'client_cancelled' }),
  request({ model: 'moved-one', attempts: 2, account_id: 'codex:two', account: 'two@example.com', provider: 'codex', routing_reason: 'quota_exhausted',
    routing_attempts: [{ account: 'one@example.com', reason: 'rate_limited' }, { account: 'two@example.com', reason: 'least_used' }] }),
];
const shown = (page) => page.all('#req-body [data-req]').map((r) => r.querySelector('.q-model').textContent);
const row = (page, n) => `#req-body [data-req="${page.S.requests[n].id}"]`;
const panel = (page) => page.text('#drawer');

for (const phone of [false, true]) {
  test(`requests: Show counts and narrows the list, and the search finds by name (${phone ? 'phone' : 'desktop'})`, async () => {
    const page = await open('#/requests', { phone, server: { 'GET /requests': log() } });
    assert.deepEqual(shown(page), ['good-one', 'broken-one', 'stopped-one', 'moved-one']);
    assert.match(page.text('.q-show'), /All 4 Failed 1 Cancelled 1 Moved(?: to another account)? 1/);
    const chip = (id) => page.click(`[data-act="req-chip"][data-id="${id}"]`);
    await chip('errors');
    assert.deepEqual(shown(page), ['broken-one']);
    assert.match(page.text('#req-list'), /it broke/);
    await chip('cancelled');
    assert.deepEqual(shown(page), ['stopped-one']);
    await chip('rerouted');
    assert.deepEqual(shown(page), ['moved-one']);
    assert.match(page.text('#req-list'), /Moved: limit used up/);
    await chip('all');
    await page.type('#req-filter', 'MOVED');
    assert.deepEqual(shown(page), ['moved-one']);
    assert.match(page.text('[data-act="req-chip"][data-id="all"]'), /All 1/);
    await page.type('#req-filter', 'nothing like it');
    assert.match(page.text('#req-list'), /No requests match/);
  });

  test(`requests: a row opens to say why, one at a time, and narrows to its conversation (${phone ? 'phone' : 'desktop'})`, async () => {
    const page = await open('#/requests', { phone, server: { 'GET /requests': log() } });
    await page.click(row(page, 0));
    assert.match(panel(page), /good-one .*Answered by one@example\.com .*Tokens 1\.2k in · 300 out · 9k cached/);
    await page.click(row(page, 1));
    assert.match(panel(page), /broken-one .*Failed 500 .*it broke/);
    assert.doesNotMatch(panel(page), /good-one/, 'one request at a time');
    await page.click('#drawer [data-act="filter-session"]');
    assert.deepEqual(shown(page), ['broken-one']);
    assert.equal(page.hash(), '#/requests?sess=ffff000011112222');
    assert.match(page.text('.only-chips'), /Only conversation ffff0000/);
    await page.click('[data-req-clear="reqSess"]');
    assert.equal(page.hash(), '#/requests');
    assert.equal(shown(page).length, 4);
    await page.click(row(page, 3));
    assert.match(panel(page), /The conversation’s account ran out, so the conversation moved here and stays here\. .*It took two tries\./);
    await page.click('#drawer [data-act="open-acc"]');
    assert.match(panel(page), /two@example\.com/);
    assert.doesNotMatch(panel(page), /How it was sent/, 'the account took the request’s place');
  });
}

test('requests: an account in the address narrows the list', async () => {
  const page = await open('#/requests?acc=codex%3Atwo', { server: { 'GET /requests': log() } });
  assert.deepEqual(shown(page), ['moved-one']);
  assert.match(page.text('.only-chip'), /Only two@example\.com/);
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

test('requests: what was searched for is still there after a visit to another page', async () => {
  const page = await open('#/requests', { server: { 'GET /requests': log() } });
  await page.type('#req-filter', 'broken');
  await page.go('#/models');
  await page.go('#/requests');
  assert.equal(page.find('#req-filter').value, 'broken');
  assert.deepEqual(shown(page), ['broken-one']);
  await page.type('#req-filter', '');
  assert.equal(shown(page).length, 4);
});

// HiBox's own routing reasons and Kiro's credits, in the list and in a request's panel.
test('requests: a request sent to the client’s cache says so, and one that left a key without credit counts as moved', async () => {
  const page = await open('#/requests', { server: { 'GET /requests': [
    request({ model: 'cache-one', routing_reason: 'client_cache', credits: 1.25 }),
    request({ model: 'credit-one', routing_reason: 'out_of_credit', account_id: 'codex:two', account: 'two@example.com', provider: 'codex' }),
    request({ model: 'plain-one', routing_reason: 'new_session' }),
  ] } });
  assert.match(page.text('[data-act="req-chip"][data-id="rerouted"]'), /1$/);
  await page.click('[data-act="req-chip"][data-id="rerouted"]');
  assert.deepEqual(shown(page), ['credit-one']);
  assert.match(page.text('#req-list'), /Moved: key out of credit/);
  await page.click(row(page, 1));
  assert.match(panel(page), /The conversation’s key has no credit left at its provider, so the conversation moved here and stays here\./);
  assert.match(panel(page), /Reason Moved: key out of credit/);
  await page.click('[data-act="req-chip"][data-id="all"]');
  await page.click(row(page, 0));
  assert.match(panel(page), /This client was last answered by this account for the same model, so the request went there to find the provider’s cache\. A new conversation stays there from now on\./);
  assert.match(panel(page), /Reason Client’s cache/);
  assert.match(panel(page), /9k cached · 1\.25 credits/);
  await page.click(row(page, 2));
  assert.doesNotMatch(panel(page), /credits|Client’s cache/);
  // The search finds a reason by its words.
  await page.type('#req-filter', 'client’s cache');
  assert.deepEqual(shown(page), ['cache-one']);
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
const mode = (page) => page.all('.q-modes [aria-pressed="true"]').map((el) => el.textContent).join();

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
    assert.equal(mode(page), 'Live');
    await page.click('[data-history="content"]');
    assert.deepEqual(asked, ['/content?limit=50']);
    assert.equal(mode(page), 'Recorded content');
    assert.equal(page.find('#req-list'), null, 'the request log makes way');
    assert.match(page.text('.q-modes'), /What the clients you record asked and were answered, newest first\./);
    const items = () => page.all('.rc-item').map((el) => page.text(el));
    assert.equal(items().length, 2);
    assert.match(items()[0], /laptop gpt-x Done .*1\.2s 10 \/ 20 Asked is <b>this<\/b> safe\? Answered It is\./);
    assert.equal(page.all('.rc-item b').length, 0, 'what was asked is shown as text, never run as a page');
    assert.match(items()[1], /desktop gpt-x Failed 502 .*Asked x{40} … Answered Nothing Tools called ?: shell, read/);
    assert.match(page.text('#req-content'), /Kept 3 days, up to 20 MB; longer text is cut at 4000 characters\./);
    assert.equal(page.find('[data-content="older"]'), null, 'a short page has nothing older');
    assert.deepEqual(page.all('[data-content="client"]').map((el) => [el.textContent, el.getAttribute('aria-pressed')]), [['All clients', 'true'], ['desktop', 'false'], ['laptop', 'false']]);

    await page.click('[data-content="client"][data-id="laptop"]');
    assert.equal(asked.at(-1), '/content?limit=50&client=laptop');
    assert.equal(page.find('[data-content="client"][data-id="laptop"]').getAttribute('aria-pressed'), 'true');
    assert.equal(items().length, 1);
    await page.click('[data-content="clear"]');
    assert.match(page.text('.rc-confirm'), /Delete what is shown here for good\?/);
    assert.equal(page.document.activeElement.dataset.content, 'clear-no', 'the safe answer has the focus');
    assert.deepEqual(page.sent(), [], 'asking is not deleting');
    await page.click('[data-content="clear-no"]');
    assert.equal(page.find('.rc-confirm'), null);
    assert.equal(items().length, 1);
    await page.click('[data-content="clear"]');
    await page.click('[data-content="clear-yes"]');
    assert.deepEqual(bodies(page), [['DELETE /content?client=laptop', null]]);
    assert.equal(page.toast(), 'Recorded content deleted');
    assert.match(page.text('#req-content'), /Nothing recorded yet/);
    assert.equal(page.find('[data-content="clear"]'), null, 'nothing is left to delete');
    await page.click('[data-content="client"][data-id=""]');
    assert.equal(items().length, 1, 'the other client’s stays');
    assert.equal(page.document.markupErrors.length, 0);

    await page.click('[data-history="live"]');
    assert.equal(shown(page).length, 4, 'and back to the log');
    assert.equal(page.find('#req-content'), null);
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
  await page.click('[data-history="content"]');
  await page.click('[data-content="older"]');
  assert.equal(asked.at(-1), `/content?limit=50&before=${encodeURIComponent('2027-01-01T03:00:10Z')}`);
  assert.equal(page.all('.rc-item').length, 51);
  assert.match(page.text(page.all('.rc-item').at(-1)), /the oldest/);
  assert.equal(page.find('[data-content="older"]'), null);
  broken = true;
  await page.click('[data-content="client"][data-id="laptop"]');
  assert.match(page.text('.rc-error'), /Could not read the content log/);
  assert.equal(page.find('.rc-error').getAttribute('role'), 'alert');

  const empty = await open('#/requests', { server: { 'GET /requests': log(), 'GET /content': { records: [], recorded: [], keep: null } } });
  await empty.click('[data-history="content"]');
  assert.match(empty.text('#req-content'), /No client is recorded\. Open a client on the Clients page and turn on Record content\./);
  assert.equal(empty.find('#req-content a').getAttribute('href'), '#/clients');
  assert.equal(empty.find('[data-content="clear"]'), null);
});

test('requests: recorded content makes way for the saved history and for another page, and privacy hides who asked', async () => {
  const page = await open('#/requests', { server: {
    'GET /requests': log(),
    'GET /content': { records: [kept({ question: 'write to maya@example.com with key sk-abcdefgh12345678' })], recorded: ['laptop'], keep: null },
    'POST /usage/requests': { items: [], total: 0, accounts: [], failures: [], next: null, dropped: 0, outcomes: {} },
  } });
  await page.click('[data-history="content"]');
  assert.match(page.text('.rc-item'), /laptop .*maya@example\.com/);
  page.run('togglePrivacy()');
  await page.settle();
  assert.doesNotMatch(page.text('#req-content'), /laptop|maya@example\.com|sk-abcdefgh12345678/);
  assert.match(page.text('.rc-item'), /Asked write to /);
  page.run('togglePrivacy()');
  await page.settle();
  await page.click('[data-history="saved"]');
  assert.equal(mode(page), 'Saved history');
  assert.equal(page.find('#req-content'), null);
  await page.click('[data-history="content"]');
  assert.equal(page.all('.rc-item').length, 1);
  await page.go('#/models');
  await page.go('#/requests');
  assert.equal(mode(page), 'Live', 'coming back starts at the live list');
  assert.equal(shown(page).length, 4);
});
