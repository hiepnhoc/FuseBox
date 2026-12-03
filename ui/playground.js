'use strict';

// The Models page's "Try a model" card. Send a prompt: one prompt to one model,
// through routing like any request, streamed back; an image or video model makes
// one and shows it. Inspect a request: paste what a
// client would send and see what Fusebox would send upstream for it (the model it
// becomes, the account, passthrough or translated, the request with credentials
// redacted, dropped controls or the refusal), without sending anything.
//
// Loaded before app.js; everything here runs only after app.js has defined S,
// esc, patch and the other helpers it uses.

const PLAY_FORMATS = [['', 'Detect'], ['responses', 'Responses'], ['chat', 'Chat Completions'], ['messages', 'Claude Messages'], ['gemini', 'Gemini']];
// What a model makes, from its id; the Makes box can say otherwise.
const PLAY_KINDS = [['text', 'Text'], ['image', 'Image'], ['video', 'Video']];
const PLAY_SHAPES = [['', 'Model picks'], ['1280x720', 'Landscape 16:9'], ['720x1280', 'Portrait 9:16'], ['1024x1024', 'Square 1:1']];
const PLAY_PROMPTS = { text: 'Say hello in one sentence.', image: 'A red apple on a wooden table, soft morning light', video: 'A small boat on a calm lake at sunset, the camera slowly drifting closer' };
const PLAY_POLL_MS = 3000;

function playKindOf(model) {
  const m = String(model || '').toLowerCase();
  if (/video/.test(m)) return 'video';
  if (/image|imagen|dall-e|imagine/.test(m)) return 'image';
  return 'text';
}

const PLAY_SAMPLE = '{\n  "model": "claude-sonnet-5-5",\n  "max_tokens": 256,\n  "messages": [{ "role": "user", "content": "Say hello in one sentence." }]\n}';

function openPlay() {
  if (S.play) return closePlay();
  const model = S.models.find((m) => m.id.startsWith('claude-'))?.id || S.models[0]?.id || '';
  S.play = { mode: 'send', model, kind: playKindOf(model), shape: '', seconds: '10', account: '', prompt: PLAY_PROMPTS[playKindOf(model)], out: '', error: '', meta: '', media: [], busy: false, abort: null,
    request: PLAY_SAMPLE, format: '', headers: '', client: '', inspected: null, inspectError: '' };
  patch('models-play', playHTML);
  for (const b of $$('[data-act="open-play"]')) b.setAttribute('aria-expanded', 'true');
  $('#play-prompt')?.focus();
}

function closePlay() {
  S.play?.abort?.abort();
  S.play = null;
  patch('models-play', playHTML);
  for (const b of $$('[data-act="open-play"]')) b.setAttribute('aria-expanded', 'false');
  $('[data-act="open-play"]')?.focus();
}

function stopPlay() {
  S.play?.abort?.abort();
}

function setPlayMode(mode) {
  const P = S.play;
  if (!P || P.mode === mode || P.busy) return;
  keepPlayDraft();
  P.mode = mode;
  patch('models-play', playHTML);
  $(mode === 'inspect' ? '#play-request' : '#play-prompt')?.focus();
}

// What was typed survives switching modes and re-renders.
function keepPlayDraft() {
  const P = S.play;
  const val = (sel) => $(sel)?.value;
  if (!P) return;
  for (const [key, sel] of [['model', '#play-model'], ['kind', '#play-kind'], ['shape', '#play-shape'], ['seconds', '#play-seconds'], ['account', '#play-account'], ['prompt', '#play-prompt'], ['request', '#play-request'], ['format', '#play-format'], ['headers', '#play-headers'], ['client', '#play-client']]) {
    const v = val(sel);
    if (v != null) P[key] = v;
  }
}

function playHTML() {
  const P = S.play;
  if (!P) return '';
  const modes = `<div class="seg" role="group" aria-label="Playground mode">${[['send', 'Send a prompt'], ['inspect', 'Inspect a request']].map(([m, label]) => `<button type="button" data-act="play-mode" data-id="${m}" aria-pressed="${P.mode === m}"${P.busy ? ' disabled' : ''}>${label}</button>`).join('')}</div>`;
  return `<section class="card pad play" aria-label="Try a model">
    <div class="card-head"><span class="label">Try a model</span><span class="grow"></span>${modes}<button class="icon-btn" type="button" data-act="close-play" aria-label="Close the playground">×</button></div>
    ${P.mode === 'inspect' ? inspectFormHTML(P) : sendFormHTML(P)}</section>`;
}

function sendFormHTML(P) {
  const opts = (list, picked) => list.map(([v, label]) => `<option value="${v}"${v === picked ? ' selected' : ''}>${label}</option>`).join('');
  // Images and videos go wherever routing sends them; text can be pinned to one account.
  const side = P.kind === 'text'
    ? `<label for="play-account">Account</label><select id="play-account">${playAccountOptions(P)}</select>`
    : `<label for="play-shape">Shape</label><select id="play-shape">${opts(PLAY_SHAPES, P.shape)}</select>
        ${P.kind === 'video' ? `<label for="play-seconds">Seconds</label><input id="play-seconds" type="number" min="1" max="60" inputmode="numeric" value="${esc(P.seconds)}">` : ''}`;
  const verb = { text: ['Send', 'Sending…'], image: ['Make image', 'Making…'], video: ['Make video', 'Making…'] }[P.kind];
  return `<form id="play-form" class="play-form">
      <div class="field"><label for="play-model">Model</label><select id="play-model" required>${playModelOptions(P.model)}</select>
        <label for="play-kind">Makes</label><select id="play-kind">${opts(PLAY_KINDS, P.kind)}</select>
        ${side}</div>
      <div class="field"><label for="play-prompt">Prompt</label><textarea id="play-prompt" rows="3" required>${esc(P.prompt)}</textarea></div>
      <div class="play-actions"><button class="btn primary" type="submit"${P.busy ? ' disabled' : ''}>${P.busy ? verb[1] : verb[0]}</button>
        ${P.busy ? '<button class="btn ghost" type="button" data-act="stop-play">Stop</button>' : ''}
        <span class="meta" id="play-meta" role="status">${esc(P.meta || (P.kind === 'video' ? 'A video takes about a minute. Shows on the Usage page as the client dashboard.' : 'Shows on the Usage page as the client dashboard.'))}</span></div>
    </form>
    <pre class="play-out${P.error ? ' err' : ''}" id="play-out"${P.out || P.error ? '' : ' hidden'}>${esc(P.error || P.out)}</pre>
    ${P.media.length ? `<div class="play-media">${P.media.map(playMediaHTML).join('')}</div>` : ''}`;
}

function playMediaHTML(m) {
  const el = m.type === 'video'
    ? `<video src="${esc(m.src)}" controls playsinline preload="metadata"></video>`
    : `<img src="${esc(m.src)}" alt="${esc(m.alt)}">`;
  return `<figure>${el}<figcaption><a class="link" href="${esc(m.src)}" target="_blank" rel="noopener" download>Open ${m.type}</a></figcaption></figure>`;
}

// Every id a prompt can go to, as a real list: model groups first, then the models
// by family (the part before the first dash). The current pick stays even when no
// account lists it any more.
function playModelOptions(picked) {
  const opt = (id) => `<option value="${esc(id)}"${id === picked ? ' selected' : ''}>${esc(id)}</option>`;
  const groups = Object.keys(S.routes?.groups || {});
  const byFamily = new Map();
  for (const { id } of S.models) {
    const fam = id.split('-')[0];
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    byFamily.get(fam).push(id);
  }
  const known = new Set([...groups, ...S.models.map((m) => m.id)]);
  return [
    picked && !known.has(picked) ? opt(picked) : '',
    groups.length ? `<optgroup label="Model groups">${groups.map(opt).join('')}</optgroup>` : '',
    ...[...byFamily].map(([fam, ids]) => `<optgroup label="${esc(fam)}">${ids.map(opt).join('')}</optgroup>`),
  ].join('');
}

// The accounts that serve `model`, in route order; every enabled account when the
// routes aren't loaded. Empty for a model group, which picks among its models.
function playAccounts(model) {
  if (S.routes?.groups?.[model]) return [];
  const all = S.accounts || [];
  const route = S.routes?.models?.[model];
  const accounts = route ? route.map((r) => ({ ...(all.find((a) => a.id === r.account) || { id: r.account, label: r.account }), state: r.state })) : all.filter((a) => !a.disabled);
  return accounts.filter((a) => !a.disabled);
}

// "Any account" lets routing choose; an account sends only to it. A pick that no
// longer serves the model goes back to any account.
function playAccountOptions(P) {
  const accounts = playAccounts(P.model);
  if (!accounts.some((a) => a.id === P.account)) P.account = '';
  const label = (a) => [acctLabel(a), PROVIDER[a.provider] || a.provider, planName(a), a.state && a.state !== 'ready' ? a.state : ''].filter(Boolean).join(' · ');
  return [`<option value="">Any account (routing picks)</option>`,
    ...accounts.map((a) => `<option value="${esc(a.id)}"${a.id === P.account ? ' selected' : ''}>${esc(label(a))}</option>`)].join('');
}

// Clicking a model id on the page while the card is open puts it in the Model box.
function pickPlayModel(id) {
  const P = S.play;
  if (!P || P.busy || !id) return false;
  if (P.mode !== 'send') { keepPlayDraft(); P.mode = 'send'; }
  else keepPlayDraft();
  const was = P.kind;
  P.model = id;
  P.kind = playKindOf(id);
  if (P.kind !== was && P.prompt === PLAY_PROMPTS[was]) P.prompt = PLAY_PROMPTS[P.kind];
  patch('models-play', playHTML);
  $('.play')?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  $('#play-prompt')?.focus();
  return true;
}

function inspectFormHTML(P) {
  return `<form id="inspect-form" class="play-form inspect-form">
      <div class="field"><label for="play-format">Format</label><select id="play-format">${PLAY_FORMATS.map(([v, label]) => `<option value="${v}"${P.format === v ? ' selected' : ''}>${label}</option>`).join('')}</select>
        <label for="play-client">Named client <span class="meta">optional</span></label><input id="play-client" value="${esc(P.client)}" autocomplete="off" spellcheck="false" placeholder="client id">
        <label for="play-headers">Headers <span class="meta">optional, one per line</span></label><textarea id="play-headers" rows="3" spellcheck="false" placeholder="user-agent: claude-cli/2.1.318 (external, cli)">${esc(P.headers)}</textarea></div>
      <div class="field"><label for="play-request">Request body</label><textarea id="play-request" class="mono" rows="9" spellcheck="false" required>${esc(P.request)}</textarea></div>
      <div class="play-actions"><button class="btn primary" type="submit"${P.busy ? ' disabled' : ''}>${P.busy ? 'Inspecting…' : 'Inspect, don’t send'}</button>
        <span class="meta" role="status">Nothing is sent: no quota, no usage, no log.</span></div>
    </form>
    ${P.inspectError ? `<pre class="play-out err">${esc(P.inspectError)}</pre>` : ''}${P.inspected ? inspectedHTML(P.inspected) : ''}`;
}

function inspectedHTML(r) {
  const row = (label, value) => (value ? `<div class="inspect-row"><span class="meta">${label}</span><span>${value}</span></div>` : '');
  const chip = (text) => `<span class="idchip static">${esc(text)}</span>`;
  const model = [r.requested_model && r.requested_model !== r.model ? `${chip(r.requested_model)} → ` : '', r.model ? chip(r.model) : '', r.reasoning_suffix ? ` <span class="meta">${esc(r.reasoning_suffix)}</span>` : ''].join('');
  const how = [r.mapped && `mapped by ${esc(r.mapped.client)}`, r.group && `model group ${esc(r.group.name)}: ${r.group.order.map(esc).join(' → ')}`, r.background_model && 'Claude Code background call'].filter(Boolean).join(' · ');
  const acct = r.account ? `${esc(who(r.account.label || r.account.id))} <span class="meta">${esc(PROVIDER[r.account.provider] || r.account.provider)}${r.account.subscription ? ' subscription' : ''} · ${esc(r.account.upstream_model)}</span>` : '';
  const shape = r.shape ? `${r.shape.path === 'passthrough' ? 'Passed through' : 'Translated'} to ${esc(r.shape.wire)}${r.shape.upstream_stream ? ', streamed' : ''}` : '';
  const route = (r.route || []).map((s) => `${chip(who(s.account))}<span class="meta"> ${esc(s.state)}${s.next ? ' · next' : ''}${s.fallback ? ' · fallback' : ''}</span>`).join(' ');
  const req = r.request;
  const headers = req ? req.headers.map(([k, v]) => `${k}: ${v}`).join('\n') : '';
  return `<div class="inspect-out" aria-label="Inspection">
      ${r.refusal ? `<p class="msg err">Refused with ${r.refusal.status}: ${esc(r.refusal.message)}</p>` : ''}
      ${row('Model', model)}${row('How', how)}${row('Account', acct)}${row('Path', shape)}
      ${row('Dropped', (r.dropped_controls || []).map((d) => chip(d)).join(' '))}${row('Route', route)}
      ${req ? `<div class="inspect-row"><span class="meta">Request</span><span class="mono">POST ${esc(req.url)} · ${fmt(req.bytes)} bytes</span></div>
      <pre class="play-out mono">${esc(headers)}\n\n${esc(JSON.stringify(req.body, null, 2))}</pre>` : ''}
      ${(r.notes || []).map((n) => `<p class="meta inspect-note">${esc(n)}</p>`).join('')}</div>`;
}

function parseHeaderLines(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

async function runInspect() {
  const P = S.play;
  if (!P || P.busy) return;
  keepPlayDraft();
  let body;
  try { body = JSON.parse(P.request); } catch (e) {
    P.inspectError = `The request body isn't JSON: ${e.message}`;
    P.inspected = null;
    return patch('models-play', playHTML);
  }
  const ask = { body, format: P.format || undefined, headers: parseHeaderLines(P.headers), client: P.client.trim() || undefined };
  if ((P.format === 'gemini' || (!P.format && body.contents)) && !body.model) ask.model = S.models.find((m) => m.id.startsWith('gemini'))?.id;
  Object.assign(P, { busy: true, inspectError: '' });
  patch('models-play', playHTML);
  try {
    const headers = { 'content-type': 'application/json' };
    if (S.key) headers.authorization = `Bearer ${S.key}`;
    const res = await fetch('/api/inspect', { method: 'POST', headers, body: JSON.stringify(ask) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error?.message || data.error || res.statusText);
    P.inspected = data;
  } catch (e) {
    P.inspected = null;
    P.inspectError = e.message;
  }
  P.busy = false;
  if (S.play === P) patch('models-play', playHTML);
}

async function runPlay(form) {
  const P = S.play;
  if (!P || P.busy) return;
  keepPlayDraft();
  if (P.kind !== 'text') return runPlayMedia();
  P.model = form.querySelector('#play-model').value.trim();
  P.account = form.querySelector('#play-account')?.value || '';
  P.prompt = form.querySelector('#play-prompt').value;
  if (!P.model || !P.prompt.trim()) return;
  Object.assign(P, { busy: true, out: '', error: '', meta: '', media: [], abort: new AbortController() });
  patch('models-play', playHTML);
  const started = performance.now();
  let first = null;
  let usage = null;
  let account = null;
  try {
    const headers = { 'content-type': 'application/json' };
    if (S.key) headers.authorization = `Bearer ${S.key}`;
    const res = await fetch('/api/playground', { method: 'POST', headers, body: JSON.stringify({ model: P.model, prompt: P.prompt, account: P.account || undefined }), signal: P.abort.signal });
    account = res.headers.get('x-fusebox-account');
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error?.message || data.error || res.statusText);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let v;
          try { v = JSON.parse(data); } catch { continue; }
          if (v.error) throw new Error(v.error.message || 'The request failed');
          const delta = v.choices?.[0]?.delta || {};
          if ((delta.content || delta.reasoning_content) && first == null) first = performance.now() - started;
          if (delta.content) {
            P.out += delta.content;
            const out = $('#play-out');
            if (out) { out.hidden = false; out.textContent = P.out; }
          }
          if (v.usage) usage = v.usage;
        }
      }
    }
    P.meta = [account && `Answered by ${who(account)}`, first != null && `first token ${ms(Math.round(first))}`, `total ${ms(Math.round(performance.now() - started))}`,
      usage && `${fmt(usage.prompt_tokens || 0)} in · ${fmt(usage.completion_tokens || 0)} out`].filter(Boolean).join(' · ');
  } catch (e) {
    if (e.name === 'AbortError') P.meta = 'Stopped.';
    else P.error = e.message;
  }
  Object.assign(P, { busy: false, abort: null });
  if (S.play === P) patch('models-play', playHTML);
}

// An image or video: start a job, then poll it until it has a file. Stop only stops
// the waiting; the job finishes on the server.
async function runPlayMedia() {
  const P = S.play;
  if (!P.model || !P.prompt.trim()) return;
  const kind = P.kind;
  Object.assign(P, { busy: true, out: '', error: '', meta: '', media: [], abort: new AbortController() });
  patch('models-play', playHTML);
  const started = performance.now();
  const signal = P.abort.signal;
  const headers = { 'content-type': 'application/json' };
  if (S.key) headers.authorization = `Bearer ${S.key}`;
  const call = async (method, path, body) => {
    const res = await fetch(path, { method, headers, body: body && JSON.stringify(body), signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error?.message || data.error || res.statusText);
    return data;
  };
  const tick = () => {
    const meta = $('#play-meta');
    if (meta && S.play === P && P.busy) meta.textContent = `Making ${kind === 'video' ? 'a video' : 'an image'}… ${ms(Math.round(performance.now() - started))}`;
  };
  try {
    const ask = { model: P.model, prompt: P.prompt, size: P.shape || undefined };
    if (kind === 'video') ask.seconds = Math.max(1, Math.min(60, parseInt(P.seconds, 10) || 10));
    let job = await call('POST', `/api/playground/${kind}`, ask);
    const id = job.id || job.task_id || job.request_id;
    for (;;) {
      if (playJobDone(job)) break;
      const failed = playJobFailed(job);
      if (failed) throw new Error(failed);
      if (!id) throw new Error('The model answered without a job to follow');
      tick();
      await new Promise((ok, no) => {
        const t = setTimeout(ok, PLAY_POLL_MS);
        signal.addEventListener('abort', () => { clearTimeout(t); no(new DOMException('Stopped', 'AbortError')); }, { once: true });
      });
      job = await call('GET', `/api/playground/${kind}/${encodeURIComponent(id)}`);
    }
    P.media = playMediaOf(job, kind, P.prompt);
    if (!P.media.length) throw new Error('The job finished without a file');
    P.meta = [`Made in ${ms(Math.round(performance.now() - started))}`, job.model && `by ${job.model}`].filter(Boolean).join(' ');
  } catch (e) {
    if (e.name === 'AbortError') P.meta = 'Stopped waiting. The job may still finish on the server.';
    else P.error = e.message;
  }
  Object.assign(P, { busy: false, abort: null });
  if (S.play === P) patch('models-play', playHTML);
}

// muse.ai jobs say succeeded; xAI says done; either way a file means done.
function playJobDone(job) {
  return ['succeeded', 'completed', 'done'].includes(job.status) || (!job.status && playMediaOf(job, 'image', '').length > 0);
}

function playJobFailed(job) {
  if (!['failed', 'expired', 'error', 'cancelled'].includes(job.status)) return '';
  return job.error?.message || (typeof job.error === 'string' ? job.error : '') || `The job ${job.status}`;
}

function playMediaOf(job, kind, prompt) {
  const r = job.result || job;
  const out = [];
  for (const d of r.data || []) {
    if (d.url) out.push({ type: kind, src: d.url, alt: prompt });
    else if (d.b64_json) out.push({ type: kind, src: `data:${d.mime_type || 'image/png'};base64,${d.b64_json}`, alt: prompt });
  }
  const url = r.url || r.video?.url || job.url || job.video?.url;
  if (!out.length && url) out.push({ type: kind, src: url, alt: prompt });
  return out;
}

document.addEventListener('submit', (e) => {
  if (e.target.id === 'play-form') { e.preventDefault(); runPlay(e.target); }
  else if (e.target.id === 'inspect-form') { e.preventDefault(); runInspect(); }
});
// A new model keeps the account only when that account serves it, and sets what
// the card makes; an untouched sample prompt follows along.
document.addEventListener('change', (e) => {
  const P = S.play;
  if (!P || !['play-model', 'play-kind'].includes(e.target.id)) return;
  const was = P.kind;
  keepPlayDraft();
  if (e.target.id === 'play-model') P.kind = playKindOf(P.model);
  if (P.kind !== was) {
    if (P.prompt === PLAY_PROMPTS[was]) P.prompt = PLAY_PROMPTS[P.kind];
    return patch('models-play', playHTML);
  }
  const box = $('#play-account');
  if (box) box.innerHTML = playAccountOptions(P);
});
document.addEventListener('keydown', (e) => {
  if (!(e.key === 'Enter' && (e.metaKey || e.ctrlKey))) return;
  if (e.target.id === 'play-prompt') { e.preventDefault(); runPlay(e.target.form); }
  else if (e.target.id === 'play-request') { e.preventDefault(); runInspect(); }
});
