#!/usr/bin/env node
// How fast a running HiBox answers, model by model: time to the first word, time to the
// whole answer, words a second and what failed. Real requests, so keep it small.
//
//   HIBOX_KEY=<a client key> node scripts/hibox-bench.cjs --url https://<host> --models a,b
//
// The key comes from HIBOX_KEY (or FUSEBOX_KEY) only, never from the command line, and is
// never printed. docs/hibox-bench.md says what each number means.
'use strict';

const fs = require('node:fs');

const DEFAULTS = {
  requests: 50,
  parallel: 1,
  maxTokens: 256,
  timeoutMs: 120000,
  pauseMs: 0,
  baseline: 20,
  stopAfter: 5,
  prompt: 'Write the numbers from 1 to 60, separated by spaces. Nothing else.',
};
// More than this for one model is no longer a small test; say --many to mean it.
const MANY = 200;
const NO_SUCH_MODEL = 'hibox-bench-no-such-model';

const USAGE = `Usage: HIBOX_KEY=<client key> node scripts/hibox-bench.cjs --url <https://host> --models <id,id,...>

  --requests N     requests for each model (default ${DEFAULTS.requests}; more than ${MANY} needs --many)
  --parallel N     requests at once (default ${DEFAULTS.parallel})
  --max-tokens N   longest answer asked for (default ${DEFAULTS.maxTokens})
  --prompt TEXT    what to ask (default: count to 60)
  --pause-ms N     wait between requests (default ${DEFAULTS.pauseMs})
  --timeout-ms N   give a request up after this long (default ${DEFAULTS.timeoutMs})
  --baseline N     requests that never reach a model, to time the proxy alone (default ${DEFAULTS.baseline}, 0 for none)
  --stop-after N   leave a model after this many failures in a row (default ${DEFAULTS.stopAfter})
  --json FILE      write every measurement
  --md FILE        write the tables
The key is read from HIBOX_KEY or FUSEBOX_KEY.`;

function parseArgs(argv, env = process.env) {
  const opts = { ...DEFAULTS, url: env.HIBOX_URL || '', models: [], json: '', md: '', many: false, help: false };
  const numbers = { '--requests': 'requests', '--parallel': 'parallel', '--max-tokens': 'maxTokens', '--pause-ms': 'pauseMs',
    '--timeout-ms': 'timeoutMs', '--baseline': 'baseline', '--stop-after': 'stopAfter' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      return argv[++i];
    };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--many') opts.many = true;
    else if (arg === '--key' || arg.startsWith('--key=')) throw new Error('The key is not taken on the command line, where other programs can read it. Put it in HIBOX_KEY.');
    else if (arg === '--url') opts.url = value();
    else if (arg === '--models') opts.models = value().split(',').map((m) => m.trim()).filter(Boolean);
    else if (arg === '--prompt') opts.prompt = value();
    else if (arg === '--json') opts.json = value();
    else if (arg === '--md') opts.md = value();
    else if (numbers[arg]) {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 0) throw new Error(`${arg} takes a whole number`);
      opts[numbers[arg]] = n;
    } else throw new Error(`Unknown option ${arg}`);
  }
  if (opts.help) return opts;
  if (!opts.url) throw new Error('Say where HiBox is: --url https://<host>');
  let url;
  try { url = new URL(opts.url); } catch { throw new Error(`${opts.url} is not a URL`); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('--url starts with http:// or https://');
  if (url.username || url.password || url.search) throw new Error('--url is the address alone: no key, no query');
  opts.url = url.origin + url.pathname.replace(/\/+$/, '');
  if (!opts.models.length) throw new Error('Name the models: --models gpt-6-astra,claude-sonnet-5-6');
  if (opts.requests < 1 || opts.parallel < 1 || opts.maxTokens < 1 || opts.stopAfter < 1) throw new Error('--requests, --parallel, --max-tokens and --stop-after start at 1');
  if (opts.requests > MANY && !opts.many) throw new Error(`${opts.requests} requests for each model is a lot of real requests; add --many if you mean it`);
  opts.key = env.HIBOX_KEY || env.FUSEBOX_KEY || '';
  return opts;
}

// The value below which `p` percent of the numbers lie (nearest rank), null for none.
function percentile(values, p) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function stats(values) {
  const known = values.filter((v) => Number.isFinite(v));
  if (!known.length) return null;
  return {
    n: known.length,
    min: Math.min(...known),
    p50: percentile(known, 50),
    p90: percentile(known, 90),
    p95: percentile(known, 95),
    max: Math.max(...known),
    mean: known.reduce((a, b) => a + b, 0) / known.length,
  };
}

// Server-sent events as they arrive: give it each chunk of text, get back the `data:`
// payloads that are complete. A line cut in two by the network is kept for the next chunk.
function sseFeed(state, chunk) {
  state.rest = (state.rest || '') + chunk;
  const lines = state.rest.split(/\r?\n/);
  state.rest = lines.pop();
  const out = [];
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data && data !== '[DONE]') out.push(data);
  }
  return out;
}

// What one streamed chunk of a chat completion carries: answer text, thinking, token counts.
function readChunk(data) {
  let json;
  try { json = JSON.parse(data); } catch { return {}; }
  const delta = json.choices?.[0]?.delta || {};
  const text = typeof delta.content === 'string' ? delta.content : '';
  const thinking = [delta.reasoning_content, delta.reasoning].find((v) => typeof v === 'string') || '';
  const usage = json.usage ? { input: json.usage.prompt_tokens ?? null, output: json.usage.completion_tokens ?? null } : null;
  const error = json.error ? String(json.error.message || json.error.type || 'error') : '';
  return { text, thinking, usage, error };
}

const short = (text, n = 160) => String(text).replace(/\s+/g, ' ').trim().slice(0, n);

// One streamed request, timed. Never throws: what went wrong is in `error`.
async function ask(opts, model, { fetch = globalThis.fetch, now = () => performance.now() } = {}) {
  const started = now();
  const result = { model, status: 0, ok: false, headers_ms: null, first_ms: null, total_ms: null, chars: 0, input_tokens: null, output_tokens: null, error: '' };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMs);
  try {
    const response = await fetch(`${opts.url}/v1/chat/completions`, {
      method: 'POST',
      signal: abort.signal,
      headers: { 'content-type': 'application/json', ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}) },
      body: JSON.stringify({
        model, stream: true, stream_options: { include_usage: true }, max_tokens: opts.maxTokens,
        messages: [{ role: 'user', content: opts.prompt }],
      }),
    });
    result.status = response.status;
    result.headers_ms = now() - started;
    if (!response.ok) {
      const body = await response.text();
      let message = body;
      try { const json = JSON.parse(body); message = json.error?.message || json.message || body; } catch { /* not JSON */ }
      result.error = short(message) || `HTTP ${response.status}`;
      return result;
    }
    const state = {};
    const decoder = new TextDecoder();
    for await (const bytes of response.body) {
      for (const data of sseFeed(state, decoder.decode(bytes, { stream: true }))) {
        const chunk = readChunk(data);
        if ((chunk.text || chunk.thinking) && result.first_ms == null) result.first_ms = now() - started;
        if (chunk.text) result.chars += chunk.text.length;
        if (chunk.usage) { result.input_tokens = chunk.usage.input; result.output_tokens = chunk.usage.output; }
        if (chunk.error) result.error = short(chunk.error);
      }
    }
    if (!result.error && result.first_ms == null) result.error = 'the answer was empty';
    result.ok = !result.error;
  } catch (e) {
    result.error = abort.signal.aborted ? `no answer in ${Math.round(opts.timeoutMs / 1000)} s` : short(e?.cause?.code || e?.message || e);
  } finally {
    clearTimeout(timer);
    result.total_ms = now() - started;
  }
  return result;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// `requests` requests for one model, `parallel` at a time. Leaves early when the model
// keeps failing, so a broken account is not asked fifty times.
async function runModel(opts, model, deps = {}) {
  const results = [];
  let next = 0;
  let failedInARow = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < opts.requests) {
      next++;
      const result = await ask(opts, model, deps);
      results.push(result);
      failedInARow = result.ok ? 0 : failedInARow + 1;
      if (failedInARow >= opts.stopAfter) stopped = true;
      deps.onResult?.(result, results.length);
      if (opts.pauseMs && !stopped && next < opts.requests) await sleep(opts.pauseMs);
    }
  };
  const started = (deps.now || (() => performance.now()))();
  await Promise.all(Array.from({ length: Math.min(opts.parallel, opts.requests) }, worker));
  const wall_ms = (deps.now || (() => performance.now()))() - started;
  return { model, results, stopped_early: stopped && results.length < opts.requests, wall_ms };
}

// Words a second while the answer was being written: tokens after the first, over the time
// after the first. Null when the provider gave no count or the answer came in one piece.
function speed(result) {
  if (!result.ok || !(result.output_tokens > 1) || result.first_ms == null) return null;
  const seconds = (result.total_ms - result.first_ms) / 1000;
  return seconds > 0.05 ? (result.output_tokens - 1) / seconds : null;
}

// Letters a second while the answer was being written. Providers count tokens differently
// (some count their thinking, some only estimate), so this is the number to compare models by.
function writing(result) {
  if (!result.ok || !(result.chars > 1) || result.first_ms == null) return null;
  const seconds = (result.total_ms - result.first_ms) / 1000;
  return seconds > 0.05 ? result.chars / seconds : null;
}

function summarize(run) {
  const good = run.results.filter((r) => r.ok);
  const failures = {};
  for (const r of run.results.filter((x) => !x.ok)) {
    const what = `${r.status || 'no answer'}: ${r.error}`;
    failures[what] = (failures[what] || 0) + 1;
  }
  return {
    model: run.model,
    asked: run.results.length,
    ok: good.length,
    failed: run.results.length - good.length,
    stopped_early: !!run.stopped_early,
    first_ms: stats(good.map((r) => r.first_ms)),
    total_ms: stats(good.map((r) => r.total_ms)),
    headers_ms: stats(good.map((r) => r.headers_ms)),
    tokens_per_s: stats(good.map(speed)),
    chars_per_s: stats(good.map(writing)),
    output_tokens: stats(good.map((r) => r.output_tokens)),
    requests_per_min: run.wall_ms > 0 ? (good.length / run.wall_ms) * 60000 : null,
    failures,
  };
}

// Requests HiBox answers itself, to tell its own time (and the network's) from a model's.
async function runBaseline(opts, { fetch = globalThis.fetch, now = () => performance.now() } = {}) {
  const auth = opts.key ? { authorization: `Bearer ${opts.key}` } : {};
  const kinds = [
    ['health check', 'GET', '/healthz', {}, null],
    ['model list', 'GET', '/v1/models', auth, null],
    ['refused request', 'POST', '/v1/chat/completions', { ...auth, 'content-type': 'application/json' },
      JSON.stringify({ model: NO_SUCH_MODEL, stream: true, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] })],
  ];
  const out = [];
  for (const [name, method, path, headers, body] of kinds) {
    const times = [];
    const statuses = {};
    for (let i = 0; i < opts.baseline; i++) {
      const started = now();
      let status = 0;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), opts.timeoutMs);
      try {
        const response = await fetch(`${opts.url}${path}`, { method, headers, body, signal: abort.signal });
        status = response.status;
        await response.arrayBuffer();
        times.push(now() - started);
      } catch { /* counted as no answer */ } finally { clearTimeout(timer); }
      statuses[status || 'no answer'] = (statuses[status || 'no answer'] || 0) + 1;
    }
    out.push({ name, path, statuses, ms: stats(times), first_ms: times.length ? times[0] : null });
  }
  return out;
}

const ms = (v) => (v == null ? '–' : v >= 10000 ? `${(v / 1000).toFixed(1)} s` : v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
const pair = (s) => (s ? `${ms(s.p50)} / ${ms(s.p95)}` : '–');
const cell = (text) => String(text).replace(/\|/g, '\\|');

function markdown(report) {
  const lines = [];
  lines.push(`Asked ${report.requests} requests of each model, ${report.parallel} at a time, at ${report.url} on ${report.started.slice(0, 16).replace('T', ' ')} UTC.`, '');
  lines.push('| Model | Answered | First word (half / 95%) | Whole answer (half / 95%) | Letters a second | Tokens a second | Answers a minute |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const s of report.models) {
    lines.push(`| ${cell(s.model)} | ${s.ok} of ${s.asked}${s.stopped_early ? ' (left early)' : ''} | ${pair(s.first_ms)} | ${pair(s.total_ms)} | ${s.chars_per_s ? Math.round(s.chars_per_s.p50) : '–'} | ${s.tokens_per_s ? Math.round(s.tokens_per_s.p50) : '–'} | ${s.requests_per_min ? s.requests_per_min.toFixed(1) : '–'} |`);
  }
  const failed = report.models.filter((s) => s.failed);
  if (failed.length) {
    lines.push('', 'What failed:', '');
    for (const s of failed) for (const [what, n] of Object.entries(s.failures)) lines.push(`- ${cell(s.model)}: ${n} × ${what}`);
  }
  if (report.baseline?.length) {
    lines.push('', 'HiBox alone, no model asked:', '');
    lines.push('| Request | Answers | Half | 95% | Slowest | The first one |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const b of report.baseline) {
      const answers = Object.entries(b.statuses).map(([status, n]) => `${n} × ${status}`).join(', ');
      lines.push(`| ${b.name} (\`${b.path}\`) | ${answers} | ${ms(b.ms?.p50)} | ${ms(b.ms?.p95)} | ${ms(b.ms?.max)} | ${ms(b.first_ms)} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

async function main(argv = process.argv.slice(2), { env = process.env, out = (line) => process.stdout.write(`${line}\n`), fetch = globalThis.fetch } = {}) {
  let opts;
  try { opts = parseArgs(argv, env); } catch (e) { out(e.message); out(''); out(USAGE); return 2; }
  if (opts.help) { out(USAGE); return 0; }
  if (!opts.key) out('No key in HIBOX_KEY: asking without one, which only an open HiBox answers.');
  const report = { url: opts.url, started: new Date().toISOString(), requests: opts.requests, parallel: opts.parallel, max_tokens: opts.maxTokens, prompt: opts.prompt, baseline: [], models: [], raw: {} };
  if (opts.baseline) {
    out(`HiBox alone: ${opts.baseline} requests of each kind…`);
    report.baseline = await runBaseline(opts, { fetch });
  }
  for (const model of opts.models) {
    out(`${model}: ${opts.requests} requests…`);
    const run = await runModel(opts, model, {
      fetch,
      onResult: (r, n) => { if (!r.ok) out(`  ${n}: ${r.status || 'no answer'} ${r.error}`); else if (n % 10 === 0) out(`  ${n} done`); },
    });
    report.models.push(summarize(run));
    report.raw[model] = run.results;
    if (run.stopped_early) out(`  left after ${opts.stopAfter} failures in a row`);
  }
  const text = markdown(report);
  out('');
  out(text);
  if (opts.json) fs.writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`);
  if (opts.md) fs.writeFileSync(opts.md, text);
  return report.models.some((s) => s.ok === 0) ? 1 : 0;
}

module.exports = { DEFAULTS, MANY, NO_SUCH_MODEL, parseArgs, percentile, stats, sseFeed, readChunk, ask, runModel, speed, writing, summarize, runBaseline, markdown, main };

if (require.main === module) main().then((code) => { process.exitCode = code; });
