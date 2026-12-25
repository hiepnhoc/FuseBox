// scripts/hibox-bench.cjs: its sums, its reading of a stream, and whole runs against a
// stand-in HiBox on this machine. Nothing here reaches a real proxy or a model.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const bench = require('../scripts/hibox-bench.cjs');

const KEY = 'fbx_made_up_for_this_test_only';

// A stand-in HiBox. `answer(model, n)` says how the n-th request for a model goes:
// { status, error } to refuse it, or { parts, usage, waitMs, thinking } to stream an answer.
async function standIn(answer = () => ({})) {
  const seen = [];
  const counts = {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      const entry = { method: req.method, url: req.url, auth: req.headers.authorization || '', body: body ? JSON.parse(body) : null };
      seen.push(entry);
      if (req.url === '/healthz') return res.end('ok');
      if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [] }));
      const model = entry.body.model;
      if (model === bench.NO_SUCH_MODEL) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'no such model' } }));
      }
      counts[model] = (counts[model] || 0) + 1;
      const plan = answer(model, counts[model], entry) || {};
      if (plan.status) {
        res.writeHead(plan.status, { 'content-type': plan.html ? 'text/html' : 'application/json' });
        return res.end(plan.html || JSON.stringify({ error: { message: plan.error || 'refused' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (json) => res.write(`data: ${JSON.stringify(json)}\n\n`);
      if (plan.waitMs) await new Promise((r) => setTimeout(r, plan.waitMs));
      if (plan.thinking) send({ choices: [{ delta: { reasoning_content: plan.thinking } }] });
      for (const part of plan.parts ?? ['1 2 ', '3 4']) {
        send({ choices: [{ delta: { content: part } }] });
        if (plan.gapMs) await new Promise((r) => setTimeout(r, plan.gapMs));
      }
      if (plan.usage !== null) send({ choices: [], usage: plan.usage || { prompt_tokens: 20, completion_tokens: 9 } });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

const options = (url, over = {}) => ({ ...bench.DEFAULTS, url, key: KEY, requests: 4, baseline: 2, ...over });

test('a percentile is the nearest rank, and no numbers give none', () => {
  const ten = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  assert.equal(bench.percentile(ten, 50), 50);
  assert.equal(bench.percentile(ten, 90), 90);
  assert.equal(bench.percentile(ten, 95), 100);
  assert.equal(bench.percentile(ten, 100), 100);
  assert.equal(bench.percentile(ten, 0), 10);
  assert.equal(bench.percentile([7], 95), 7);
  assert.equal(bench.percentile([3, 1, 2], 50), 2, 'the order given does not matter');
  assert.equal(bench.percentile([], 50), null);
  assert.equal(bench.percentile([null, NaN, undefined, 5], 50), 5, 'what was not measured is left out');
});

test('stats give the spread of what was measured, and nothing for nothing', () => {
  assert.deepEqual(bench.stats([100, 300, 200, null]), { n: 3, min: 100, p50: 200, p90: 300, p95: 300, max: 300, mean: 200 });
  assert.equal(bench.stats([]), null);
  assert.equal(bench.stats([null, undefined]), null);
});

test('a stream is read whole however the network cuts it', () => {
  const stream = 'data: {"a":1}\n\n: a comment\nevent: ping\ndata: {"b":2}\r\n\r\ndata: [DONE]\n\n';
  for (const size of [1, 2, 3, 7, 1000]) {
    const state = {};
    const out = [];
    for (let at = 0; at < stream.length; at += size) out.push(...bench.sseFeed(state, stream.slice(at, at + size)));
    assert.deepEqual(out, ['{"a":1}', '{"b":2}'], `in pieces of ${size}`);
  }
});

test('a chunk gives its text, its thinking, its counts or its error', () => {
  assert.deepEqual(bench.readChunk('{"choices":[{"delta":{"content":"hi"}}]}'), { text: 'hi', thinking: '', usage: null, error: '' });
  assert.equal(bench.readChunk('{"choices":[{"delta":{"reasoning_content":"hm"}}]}').thinking, 'hm');
  assert.equal(bench.readChunk('{"choices":[{"delta":{"reasoning":"hm"}}]}').thinking, 'hm');
  assert.deepEqual(bench.readChunk('{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":5}}').usage, { input: 3, output: 5 });
  assert.equal(bench.readChunk('{"error":{"message":"upstream closed"}}').error, 'upstream closed');
  assert.deepEqual(bench.readChunk('{"choices":[{"delta":{"content":null}}]}'), { text: '', thinking: '', usage: null, error: '' });
  assert.deepEqual(bench.readChunk('not json'), {});
});

test('the options are read, and a wrong one says what is wrong', () => {
  const read = (argv, env = { HIBOX_KEY: KEY }) => bench.parseArgs(argv, env);
  const opts = read(['--url', 'https://hibox.example/', '--models', 'a, b,,c', '--requests', '7', '--parallel', '2']);
  assert.equal(opts.url, 'https://hibox.example');
  assert.deepEqual(opts.models, ['a', 'b', 'c']);
  assert.equal(opts.requests, 7);
  assert.equal(opts.parallel, 2);
  assert.equal(opts.key, KEY);
  assert.equal(read(['--models', 'a'], { HIBOX_URL: 'http://127.0.0.1:8317', FUSEBOX_KEY: 'k' }).url, 'http://127.0.0.1:8317');
  assert.equal(read(['--models', 'a'], { HIBOX_URL: 'http://127.0.0.1:8317', FUSEBOX_KEY: 'k' }).key, 'k');
  assert.equal(read(['--url', 'https://h.example', '--models', 'a']).requests, 50, 'fifty unless told');
  assert.equal(read(['--help']).help, true);

  const refused = (argv, says) => assert.throws(() => read(argv), (e) => { assert.match(e.message, says); return true; });
  refused(['--models', 'a'], /Say where HiBox is/);
  refused(['--url', 'https://h.example'], /Name the models/);
  refused(['--url', 'hibox', '--models', 'a'], /is not a URL/);
  refused(['--url', 'ftp://h.example', '--models', 'a'], /http:\/\/ or https:\/\//);
  refused(['--url', 'https://h.example', '--models', 'a', '--requests', 'many'], /whole number/);
  refused(['--url', 'https://h.example', '--models', 'a', '--requests', '0'], /start at 1/);
  refused(['--url', 'https://h.example', '--models', 'a', '--requests'], /needs a value/);
  refused(['--url', 'https://h.example', '--models', 'a', '--fast'], /Unknown option --fast/);
});

test('a key is never taken on the command line or in the address', () => {
  const read = (argv) => bench.parseArgs(argv, {});
  assert.throws(() => read(['--url', 'https://h.example', '--models', 'a', '--key', KEY]), /not taken on the command line/);
  assert.throws(() => read(['--url', 'https://h.example', '--models', 'a', `--key=${KEY}`]), /not taken on the command line/);
  assert.throws(() => read(['--url', `https://h.example/?key=${KEY}`, '--models', 'a']), /no key, no query/);
  assert.throws(() => read(['--url', `https://user:${KEY}@h.example`, '--models', 'a']), /no key, no query/);
  try { read(['--url', 'https://h.example', '--models', 'a', '--key', KEY]); } catch (e) { assert.ok(!e.message.includes(KEY)); }
});

test('more than a small test needs to be meant', () => {
  const read = (argv) => bench.parseArgs(['--url', 'https://h.example', '--models', 'a', ...argv], {});
  assert.equal(read(['--requests', String(bench.MANY)]).requests, bench.MANY);
  assert.throws(() => read(['--requests', String(bench.MANY + 1)]), /a lot of real requests; add --many/);
  assert.equal(read(['--requests', '1000', '--many']).requests, 1000);
});

test('one request is timed from asking to the first word and to the last', async () => {
  const hibox = await standIn(() => ({ waitMs: 60, gapMs: 30, parts: ['one ', 'two ', 'three'], usage: { prompt_tokens: 11, completion_tokens: 4 } }));
  try {
    const r = await bench.ask(options(hibox.url), 'model-a');
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
    assert.equal(r.chars, 'one two three'.length);
    assert.equal(r.input_tokens, 11);
    assert.equal(r.output_tokens, 4);
    assert.ok(r.first_ms >= 50, `the first word waited for the model: ${r.first_ms}`);
    assert.ok(r.total_ms >= r.first_ms + 50, `the rest took its time: ${r.first_ms} then ${r.total_ms}`);
    assert.ok(r.headers_ms <= r.first_ms);
    const sent = hibox.seen[0];
    assert.equal(sent.url, '/v1/chat/completions');
    assert.equal(sent.auth, `Bearer ${KEY}`);
    assert.equal(sent.body.model, 'model-a');
    assert.equal(sent.body.stream, true);
    assert.deepEqual(sent.body.stream_options, { include_usage: true });
    assert.equal(sent.body.max_tokens, bench.DEFAULTS.maxTokens);
    assert.equal(sent.body.messages[0].content, bench.DEFAULTS.prompt);
  } finally { await hibox.close(); }
});

test('thinking counts as the first word, and an answer with no counts is still an answer', async () => {
  const hibox = await standIn(() => ({ thinking: 'let me see', parts: ['ok'], usage: null }));
  try {
    const r = await bench.ask(options(hibox.url), 'thinker');
    assert.equal(r.ok, true);
    assert.equal(r.chars, 2, 'thinking is not part of the answer');
    assert.equal(r.output_tokens, null);
    assert.equal(bench.speed(r), null, 'no count, no tokens a second');
  } finally { await hibox.close(); }
});

test('a refusal is kept with its status and its words, cut short', async () => {
  const plans = {
    limited: { status: 429, error: 'all accounts for limited are rate limited; next available in 60s' },
    page: { status: 502, html: `<html>${'x'.repeat(5000)}</html>` },
    empty: { parts: [], usage: null },
  };
  const hibox = await standIn((model) => plans[model]);
  try {
    const limited = await bench.ask(options(hibox.url), 'limited');
    assert.equal(limited.ok, false);
    assert.equal(limited.status, 429);
    assert.match(limited.error, /^all accounts for limited are rate limited/);
    assert.equal(limited.first_ms, null);
    assert.ok(limited.total_ms > 0);
    const page = await bench.ask(options(hibox.url), 'page');
    assert.equal(page.status, 502);
    assert.ok(page.error.length <= 160, 'a page of HTML is not kept whole');
    const empty = await bench.ask(options(hibox.url), 'empty');
    assert.equal(empty.ok, false);
    assert.equal(empty.error, 'the answer was empty');
  } finally { await hibox.close(); }
});

test('a HiBox that is not there, or too slow, is a failure and no crash', async () => {
  const gone = await bench.ask(options('http://127.0.0.1:9'), 'a');
  assert.equal(gone.ok, false);
  assert.equal(gone.status, 0);
  assert.ok(gone.error);
  const hibox = await standIn(() => ({ waitMs: 400 }));
  try {
    const slow = await bench.ask(options(hibox.url, { timeoutMs: 80 }), 'a');
    assert.equal(slow.ok, false);
    assert.match(slow.error, /^no answer in/);
  } finally { await hibox.close(); }
});

test('a model is asked as often as told, so many at a time', async () => {
  let running = 0;
  let most = 0;
  const hibox = await standIn(() => { running++; most = Math.max(most, running); setTimeout(() => { running--; }, 40); return { waitMs: 40 }; });
  try {
    const run = await bench.runModel(options(hibox.url, { requests: 9, parallel: 3 }), 'a');
    assert.equal(run.results.length, 9);
    assert.equal(run.stopped_early, false);
    assert.ok(most <= 3, `never more than three at once, saw ${most}`);
    assert.ok(most >= 2, `and really side by side, saw ${most}`);
    const one = await bench.runModel(options(hibox.url, { requests: 3, parallel: 1 }), 'b');
    assert.equal(one.results.length, 3);
  } finally { await hibox.close(); }
});

test('a model that keeps failing is left, and one that recovers is not', async () => {
  const hibox = await standIn((model, n) => {
    if (model === 'broken') return { status: 503, error: 'no account can serve broken' };
    if (model === 'shaky') return n % 3 === 0 ? {} : { status: 500, error: 'upstream closed' };
    return {};
  });
  try {
    const broken = await bench.runModel(options(hibox.url, { requests: 50, stopAfter: 5 }), 'broken');
    assert.equal(broken.results.length, 5, 'five in a row and no more');
    assert.equal(broken.stopped_early, true);
    const shaky = await bench.runModel(options(hibox.url, { requests: 12, stopAfter: 5 }), 'shaky');
    assert.equal(shaky.results.length, 12, 'never five in a row');
    assert.equal(shaky.stopped_early, false);
    const summary = bench.summarize(shaky);
    assert.equal(summary.ok, 4);
    assert.equal(summary.failed, 8);
    assert.deepEqual(summary.failures, { '500: upstream closed': 8 });
  } finally { await hibox.close(); }
});

test('a summary counts only the answers, and the speed only the writing', () => {
  const ok = (first, total, tokens, chars = 100) => ({ ok: true, status: 200, headers_ms: first, first_ms: first, total_ms: total, chars, output_tokens: tokens, error: '' });
  const run = { model: 'm', wall_ms: 60000, stopped_early: false, results: [
    ok(1000, 3000, 101), ok(2000, 4000, 201), ok(3000, 3020, 50), ok(500, 1500, null),
    { ok: false, status: 429, headers_ms: 40, first_ms: null, total_ms: 45, chars: 0, output_tokens: null, error: 'rate limited' },
  ] };
  const s = bench.summarize(run);
  assert.equal(s.asked, 5);
  assert.equal(s.ok, 4);
  assert.equal(s.failed, 1);
  assert.equal(s.first_ms.p50, 1000, 'the refused request is not in the times');
  assert.equal(s.first_ms.max, 3000);
  assert.equal(s.total_ms.max, 4000);
  // 100 tokens in 2 s and 200 tokens in 2 s; an answer in one piece and one without a count say nothing.
  assert.equal(s.tokens_per_s.n, 2);
  assert.equal(s.tokens_per_s.min, 50);
  assert.equal(s.tokens_per_s.max, 100);
  assert.equal(s.chars_per_s.n, 3, 'letters are counted whether or not tokens are');
  assert.equal(s.chars_per_s.min, 50);
  assert.equal(s.requests_per_min, 4);
  assert.deepEqual(s.failures, { '429: rate limited': 1 });
  const none = bench.summarize({ model: 'x', wall_ms: 10, results: [] });
  assert.equal(none.first_ms, null);
  assert.equal(none.ok, 0);
});

test('HiBox alone is timed by three kinds of request that reach no model', async () => {
  const hibox = await standIn();
  try {
    const baseline = await bench.runBaseline(options(hibox.url, { baseline: 3 }));
    assert.deepEqual(baseline.map((b) => b.name), ['health check', 'model list', 'refused request']);
    assert.deepEqual(baseline.map((b) => b.statuses), [{ 200: 3 }, { 200: 3 }, { 404: 3 }]);
    for (const b of baseline) { assert.equal(b.ms.n, 3); assert.ok(b.first_ms >= 0); }
    assert.equal(hibox.seen.length, 9);
    assert.equal(hibox.seen[0].auth, '', 'the health check needs no key and gets none');
    assert.equal(hibox.seen[3].auth, `Bearer ${KEY}`);
    assert.equal(hibox.seen[6].body.model, bench.NO_SUCH_MODEL);
    const gone = await bench.runBaseline(options('http://127.0.0.1:9', { baseline: 2 }));
    assert.deepEqual(gone[0].statuses, { 'no answer': 2 });
    assert.equal(gone[0].ms, null);
  } finally { await hibox.close(); }
});

test('a whole run writes its tables and its measurements, and never the key', async () => {
  const hibox = await standIn((model) => (model === 'down' ? { status: 429, error: 'rate limited | try later' } : { gapMs: 5 }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hibox-bench-'));
  const lines = [];
  try {
    const code = await bench.main(
      ['--url', hibox.url, '--models', 'fast,down', '--requests', '6', '--baseline', '2', '--stop-after', '3', '--json', path.join(dir, 'out.json'), '--md', path.join(dir, 'out.md')],
      { env: { HIBOX_KEY: KEY }, out: (line) => lines.push(line) },
    );
    assert.equal(code, 1, 'a model that never answered is told by the exit code');
    const printed = lines.join('\n');
    const md = fs.readFileSync(path.join(dir, 'out.md'), 'utf8');
    const json = fs.readFileSync(path.join(dir, 'out.json'), 'utf8');
    for (const text of [printed, md, json]) assert.ok(!text.includes(KEY), 'the key is in no output');
    assert.match(md, /\| fast \| 6 of 6 \|/);
    assert.match(md, /\| down \| 0 of 3 \(left early\) \|/);
    assert.match(md, /- down: 3 × 429: rate limited \| try later/, 'what failed is told below the table, in its own words');
    assert.match(md, /\| health check \(`\/healthz`\) \| 2 × 200 \|/);
    assert.match(printed, /left after 3 failures in a row/);
    const report = JSON.parse(json);
    assert.equal(report.models.length, 2);
    assert.equal(report.raw.fast.length, 6);
    assert.equal(report.raw.down.length, 3);
    assert.equal(report.requests, 6);
  } finally { await hibox.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a run that cannot start says why and how to start it', async () => {
  const lines = [];
  const code = await bench.main(['--models', 'a'], { env: {}, out: (line) => lines.push(line) });
  assert.equal(code, 2);
  assert.match(lines[0], /Say where HiBox is/);
  assert.match(lines.join('\n'), /Usage: HIBOX_KEY=/);
  const help = [];
  assert.equal(await bench.main(['--help'], { env: {}, out: (line) => help.push(line) }), 0);
  assert.match(help.join('\n'), /--requests N/);
});
