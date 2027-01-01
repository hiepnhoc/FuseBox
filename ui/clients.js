'use strict';

// Clients: the computers and tools that use Fusebox, each with a key of its own, so what it
// uses can be seen and a budget can apply. The page is the list; everything about one client
// opens in the side panel (SIDES.client), and a new one is made there too (SIDES['new-client']).
// Changes here are saved at once. What someone is typing is kept per client (clientDrafts), so
// a live update, a failed save, another panel or another page never wipes it.

const namedIdle = () => ({
  create: { label: '', far: false, error: '' }, // the form for a new client
  far: {},        // clients whose setup is shown for another computer
  shown: {},      // clients whose key is shown in full
  fresh: null,    // the client just made: { id, state: 'waiting' | 'works' | 'failed', error }
  replaced: null, // the client whose key was just replaced
  confirm: null,  // what is being asked: 'replace' or 'remove'
  asked: null,    // the client (or key) as it was when that was asked
  drawn: null,    // the client whose panel is on screen: { id, key }
  failed: null,   // a save that didn't work: { part, text } or, in our own words, { part, lines }
  note: '',       // something worth knowing about the last save
  find: '',       // HiBox: what the list is searched for
  order: '',      // HiBox: the order of the list ('' is the order of the file)
});

const sharedKeys = () => configGet(['api-keys']) || [];
const namedClients = () => configGet(['named-clients']) || [];
const namedClient = (id) => namedClients().find((x) => x.id === id);
// A key without a name goes by its place in the file ("~0"), which no client's id can be.
const sharedKeyOf = (id) => (/^~\d+$/.test(id) ? sharedKeys()[Number(id.slice(1))] : undefined);

// "Whombat · Cybex BV" → "whombat-cybex-bv": lowercase letters, digits and dashes, at most 40, not taken.
function namedClientId(label, taken) {
  const base = String(label).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '') || 'client';
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base.slice(0, 39 - String(n).length).replace(/-$/, '')}-${n}`;
  return id;
}

function generateClientKey() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return `fbx_${[...bytes].map((b) => alphabet[b % alphabet.length]).join('')}`;
}

const namedName = (client) => (S.private ? '••••••' : client.label || client.id);

// A client's name must be given, and differ from the others' so Activity can tell them apart.
function namedLabelProblem(label, list, except = null) {
  if (!label) return 'Enter a name.';
  const same = (x) => x.id !== except && (x.label || x.id).trim().toLowerCase() === label.toLowerCase();
  return list.some(same) ? 'Another client already has this name.' : '';
}

const LONG_DATE = { day: 'numeric', month: 'long' };
const dayMonth = (when) => new Date(when).toLocaleDateString('en-GB', LONG_DATE);
// Budgets go by the days and months of the computer Fusebox runs on (`period` of
// /api/clients/usage), Activity and the forecast by those of this browser.
const budgetPeriod = () => S.config.clientUsage?.period || null;
const monthNow = () => new Date(budgetPeriod() ? `${budgetPeriod().day}T12:00:00` : Date.now()).toLocaleDateString('en-GB', { month: 'long' });
// Whether the forecast is today's and about the month the budgets count.
const forecastCounts = () => !!dayForecast() && (!budgetPeriod() || budgetPeriod().day.slice(0, 7) === dayForecast().date.slice(0, 7));
const startsMonth = (ms) => { const d = new Date(ms); return d.getDate() === 1 && !d.getHours() && !d.getMinutes(); };
const otherClock = () => { const p = budgetPeriod(); return !!p && !(startsMonth(p.month_start_ms) && startsMonth(p.month_end_ms)); };

// ---------------------------------------------------------------- what is being typed

// By client: { who, name, fields: { field: { text, base } } }. `who` is the key it had: an id
// can be used again for another client, which these aren't for. `base` is what was saved when
// the typing began: when that is no longer so at the save, someone else changed the field.
const clientDrafts = {};
const draftKey = (id) => (sharedKeyOf(id) != null ? `key:${sharedKeyOf(id)}` : id);
const whoOf = (id) => namedClient(id)?.key ?? sharedKeyOf(id);
// The key of the client whose panel is on screen, which its forms are for.
const drawnKey = (id) => { const d = S.config.named.drawn; return d?.id === id ? d.key : whoOf(id); };
function draftsOf(id) {
  const d = clientDrafts[draftKey(id)];
  return d && d.who === whoOf(id) ? d.fields : {};
}
const hasDraft = (id, fields = null) => Object.keys(draftsOf(id)).some((f) => !fields || fields.includes(f));

// Drafts whose client is gone, or has another key and so may be another client: they are
// dropped, and said once (lostHTML).
let lostDrafts = [];
function settleDrafts() {
  if (!S.config.values) return;
  for (const [key, d] of Object.entries(clientDrafts)) {
    const there = key.startsWith('key:') ? sharedKeys().includes(key.slice(4)) : namedClient(key);
    if (there && (there === true || there.key === d.who)) {
      // Someone else saved the same: nothing here is unsaved any more.
      if (there !== true) for (const [f, { text }] of Object.entries(d.fields)) if (text === savedText(key, f)) dropDraft(key, [f]);
      continue;
    }
    delete clientDrafts[key];
    lostDrafts.push({ id: key, name: d.name, gone: !there });
    if (S.route !== 'clients' && S.side?.kind !== 'client') toast('Something you typed for a client was not saved. See Clients.');
  }
}
const lostHTML = (id = null) => lostDrafts.filter((x) => id == null || x.id === id).map((x) => `<p class="notice warn lost" role="alert"><span class="grow">${x.name ? `<span data-no-i18n>${esc(namedName({ label: x.name }))}</span> ` : '<span>A key without a name</span> '}<span>${x.gone ? 'was removed; what you typed for it was not saved.' : 'has another key now, so it may be another client; what you typed for it was not saved.'}</span></span><button class="btn sm" type="button" data-config-act="named-note-ok">OK</button></p>`).join('');

// A field as it is saved, in the words of its input.
function savedText(id, field) {
  const client = namedClient(id);
  return !client ? '' : field === 'label' ? client.label || client.id : fieldValue(client, field);
}
function fieldValue(client, field) {
  const kind = LIMITS.find(([key]) => key === field)?.[3];
  const value = client[field];
  return kind === 'list' ? (value || []).join(', ')
    : kind === 'map' ? Object.entries(value || {}).map(([p, t]) => `${p} = ${t}`).join(', ')
    // HiBox: an empty list is a choice (no limits, not even the defaults), so it is written out.
    : kind === 'limits' ? (Array.isArray(value) ? value.map(limitLineText).join('\n') || 'none' : '')
    : kind === 'boost' ? (isMap(value) ? boostText(value) : '')
    : String(value ?? '');
}
const fieldText = (id, field) => draftsOf(id)[field]?.text ?? savedText(id, field);

// `shown` is what the field said before: what is saved may have changed since it was drawn.
function setDraft(id, field, text, shown = savedText(id, field)) {
  settleDrafts();
  const base = draftsOf(id)[field]?.base ?? shown;
  if (text === base || text === savedText(id, field)) return dropDraft(id, [field]);
  const d = (clientDrafts[draftKey(id)] ||= { who: whoOf(id), name: namedClient(id) ? namedClient(id).label || id : '', fields: {} });
  d.fields[field] = { text, base };
}
function dropDraft(id, fields = null) {
  const d = clientDrafts[draftKey(id)];
  if (!d) return;
  for (const f of fields || Object.keys(d.fields)) delete d.fields[f];
  if (!Object.keys(d.fields).length) delete clientDrafts[draftKey(id)];
}

const HIDES = new Set(['label', 'addresses']); // fields whose content hides with names and addresses
const fieldName = (f) => (f === 'label' ? 'Name' : LIMITS.find(([key]) => key === f)[1]);
// What someone else did, in words made as they are shown: a name in them hides with the rest.
function clientLine(l) {
  if (typeof l === 'string') return l;
  return !l.now ? `“${fieldName(l.field)}” was emptied somewhere else.` : S.private && HIDES.has(l.field) ? `“${fieldName(l.field)}” was changed somewhere else.` : `“${fieldName(l.field)}” was changed to ${l.now} somewhere else.`;
}

// Stops a save of fields that someone else changed since they were typed in, once: the draft
// stays, and now stands against what is saved.
function draftClash(id, fields) {
  const lines = [];
  for (const f of fields) {
    const d = draftsOf(id)[f], now = savedText(id, f);
    if (!d || now === d.base) continue;
    if (now !== d.text) lines.push({ field: f, now });
    d.base = now;
  }
  if (lines.length) throw new ClashError([...lines, 'Save again to use yours, or undo to keep theirs.']);
}

// Everything done to a client is done to the one that was on screen: stops when its id is
// gone or belongs to another key by now.
const GONE = 'This client was removed somewhere else.', OTHER = 'It has another key now, so it may be another client.';
function mustBe(id, who) {
  if (whoOf(id) == null) throw new ClashError([GONE], true);
  if (whoOf(id) !== who) throw new ClashError([OTHER, 'Nothing was changed. Look at it again first.'], true);
}
// A question is about what was there when it was asked. After any other change to it nothing
// is done, and it is asked again about what is there now.
function sameAsAsked(id) {
  const n = S.config.named;
  const was = n.asked, now = configClone(namedClient(id) ?? sharedKeyOf(id) ?? null);
  if (configEqual(was, now)) return;
  if (now == null) throw new ClashError([GONE], true);
  n.asked = now;
  const text = (client, f) => (f === 'label' ? client.label || client.id : fieldValue(client, f));
  const fields = isMap(was) && isMap(now) ? ['label', ...LIMITS.map(([key]) => key)].filter((f) => text(was, f) !== text(now, f)).map((f) => ({ field: f, now: text(now, f) })) : [];
  throw new ClashError(['It was changed somewhere else after you were asked.', ...fields, ...((was?.key ?? was) === (now.key ?? now) ? [] : [OTHER]), 'Nothing was done. Look at it again, then decide.']);
}

// The open panel stays as it is while something is typed in it, but the fields nobody touched
// follow what is saved, so nobody edits an amount that is no longer there. The field someone is
// in never changes under them: it follows once they leave it (focusout below).
function followSaved(id) {
  const body = $('#side-body');
  for (const el of $$('#side-body [data-client-field]')) {
    if (el === document.activeElement || el.form?.dataset.id !== id || hasDraft(id, [el.name]) || el.validity?.badInput) continue;
    const now = savedText(id, el.name);
    if (el.value === now && el.defaultValue === now) continue;
    el.defaultValue = now;
    el.value = now;
    painted.delete(body); // it no longer is what was drawn last
  }
  for (const form of $$('#side-body form[data-part]')) markForm(form);
}
// Its button lights up, and Undo shows, while something in it isn't saved.
function markForm(form) {
  const { id, part } = form.dataset;
  const typed = hasDraft(id, PART_FIELDS[part]);
  const save = form.querySelector('[type="submit"]'), undo = form.querySelector('[data-config-act="named-undo"]');
  if (!typed && !undo.hidden) settledPart(part);
  save.classList.toggle('primary', typed);
  undo.hidden = !typed;
}

// Closing the page would lose them (editsWaiting in app.js asks first).
const draftsWaiting = () => Object.keys(clientDrafts).length > 0 || !!S.config.named.create.label.trim();
// Hiding names and keys in another tab hides them here too, also in an open panel. The other
// listeners (app.js) take over the choice first.
window.addEventListener?.('storage', (e) => { if (/\.private$/.test(e.key || '')) setTimeout(clientSidePaint, 0); });

// ---------------------------------------------------------------- what a client used, and why it is blocked

// What a client can be limited to: [key, label, placeholder, kind, help]. The first two are
// its budget, the rest are under "More limits".
const LIMITS = [
  ['usd-per-month', 'A month, in dollars', 'No budget', 'num', 'Counted at API prices, by the month of the computer Fusebox runs on.'],
  ['tokens-per-day', 'Tokens a day', 'No limit', 'int', 'What it sends and gets back, by the day of that computer. Reading from the cache doesn’t count.'],
  // HiBox: a list of limits, each over its own time, how many requests run at once, and an extra for now (docs/hibox-client-limits.md).
  ['limits', 'Limits', '$2 every 5h\n$20 every week\n5M tokens every day', 'limits', 'One a line, and all apply at once: dollars, tokens or requests, then every 5h (1h to 168h), day, week or month. End a line with “on claude-opus-*” to count some models only. Write “none” to take the client out of the default limits.'],
  ['max-parallel', 'Requests at once', 'The default', 'int0', '0 takes the client out of the default.'],
  ['boost', 'Extra for now', '$10 until 2026-12-31', 'boost', 'Added to each limit counted in that unit, until the end of that day.'],
  ['models', 'Models it may use', 'claude-*, gpt-6-astra', 'list', 'Separate them with commas; * stands for anything. Empty means every model.'],
  ['model-map', 'Swap a model for another', 'claude-opus-* = claude-sonnet-5-5', 'map', 'Write asked = given, separated by commas. The given model may carry an effort, as in gpt-6-astra = gpt-6-astra-mini(low). “Models it may use” is checked after the swap.'],
  ['user-agents', 'Programs that may use it', 'claude-cli/*, codex*', 'list', 'What the program calls itself (its User-Agent). Empty means any.'],
  ['addresses', 'Addresses it may come from', '10.10.0.0/24, 100.101.7.12', 'list', 'Single addresses or ranges. Empty means any. Behind a proxy, Fusebox must be told the real address: see trusted-proxies and proxy-protocol-port in config.yaml.'],
  ['requests-per-minute', 'Requests a minute', 'No limit', 'int', ''],
  ['expires', 'Last day it works', '', 'date', 'The key stops working after this day.'],
];
const BUDGET = new Set(['usd-per-month', 'tokens-per-day']);

// ---- HiBox: the list of limits as the form reads and writes it

// An amount: "$2", "5000000 tokens", "500 requests". Reading also takes "5M tokens" and
// "300k tokens". Null when it is none of these.
function limitAmount(text) {
  // Dollars with at most nine decimals: the settings count in billionths of a dollar.
  const usd = /^\$\s*(\d+(?:\.\d{1,9})?)$/.exec(text);
  if (usd) return Number(usd[1]) > 0 ? { usd: Number(usd[1]) } : null;
  const count = /^(\d+(?:\.\d+)?)\s*([km])?\s*(token|request)s?$/i.exec(text);
  if (!count) return null;
  const n = Number(count[1]) * ({ k: 1e3, m: 1e6 }[(count[2] || '').toLowerCase()] || 1);
  return n > 0 && Number.isInteger(n) ? { [`${count[3].toLowerCase()}s`]: n } : null;
}
// A very small amount as digits, not as "1e-9", which the form could not read back.
const limitNumber = (n) => (Math.abs(Number(n)) < 1e-6 && Number(n) !== 0 ? Number(n).toFixed(9).replace(/0+$/, '') : String(n));
const limitAmountText = (l) => [l.usd != null ? `$${limitNumber(l.usd)}` : '', l.tokens != null ? `${l.tokens} tokens` : '', l.requests != null ? `${l.requests} requests` : ''].filter(Boolean);

// One line of a client's `limits`: "$2 every 5h", "5M tokens every day on claude-opus-*".
const limitLineText = (l) => `${limitAmountText(l).join(' ')} every ${l.every}${l.models?.length ? ` on ${l.models.join(', ')}` : ''}`;
// The line as the settings take it, or a string saying what is wrong with it.
function parseLimitLine(text) {
  const m = /^(.+?)\s+every\s+(\d+)?\s*(h|hours?|day|week|month)(?:\s+on\s+(.+))?$/i.exec(text.trim());
  const amount = m && limitAmount(m[1].trim());
  if (!amount) return 'write it as “$2 every 5h”, “5M tokens every day” or “500 requests every week”';
  const unit = m[3].toLowerCase();
  const hours = unit.startsWith('h');
  if (hours !== (m[2] != null) || (hours && !(Number(m[2]) >= 1 && Number(m[2]) <= 168))) return 'the window is 1h to 168h, day, week or month';
  const models = (m[4] || '').split(',').map((p) => p.trim()).filter(Boolean);
  return { ...amount, every: hours ? `${Number(m[2])}h` : unit, ...(models.length ? { models } : {}) };
}

// A client's `boost`: "$10 until 2026-12-31", "$10, 2000000 tokens until 2026-12-31".
const boostText = (b) => `${limitAmountText(b).join(', ')} until ${b.until}`;
function parseBoost(text) {
  const m = /^(.+?)\s+until\s+(\d{4}-\d{2}-\d{2})$/i.exec(text.trim());
  const amounts = m ? m[1].split(',').map((p) => limitAmount(p.trim())) : [null];
  if (amounts.includes(null)) return 'write it as “$10 until 2026-12-31”';
  // A day the calendar has: 2026-02-31 would quietly become the third of March.
  const day = new Date(`${m[2]}T00:00:00Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== m[2]) return `${m[2]} is not a day`;
  // "$10, $5" would keep the last and drop the first without a word.
  const units = amounts.map((amount) => Object.keys(amount)[0]);
  if (new Set(units).size !== units.length) return 'name each of dollars, tokens and requests once';
  return { ...Object.assign({}, ...amounts), until: m[2] };
}

// Why a client's budget or daily tokens block its requests, in words; null while nothing is known.
function namedBudgetState(client, usage = S.config.clientUsage) {
  const tokenCap = Math.max(0, Number(client['tokens-per-day']) || 0);
  const usdCap = Math.max(0, Number(client['usd-per-month']) || 0);
  if (!tokenCap && !usdCap) return null;
  const u = usage?.clients?.[client.id];
  if (!u) return null;
  const blocked = (kind, cls, reasons, detail, action = null, more = {}) => ({ blocked: true, kind, cls, trustUsage: false, reasons, detail, action, ...more });
  const collection = { kind: 'collection', label: 'See the usage history' };
  const accounting = u.accounting || (usage?.estimates === false ? 'disabled' : 'ready');
  if (accounting === 'disabled') return blocked('disabled', 'err', ['Usage history is switched off'], 'Fusebox needs it to check the budget. Set usage.enabled to true in config.yaml, or take the budget off.');
  if (accounting === 'refreshing') return blocked('refreshing', 'warn', ['Fusebox is adding up what was used'], 'Its requests go through again by themselves when that is done.');
  if (accounting === 'stale') return blocked('stale', 'err', ['The usage totals are out of date'], 'Fusebox is waiting for a fresh reading of its usage history.', collection);
  if (accounting !== 'ready') return blocked('unavailable', 'err', ['The usage history can’t be read'], 'Fusebox needs it to check the budget. Look at the usage history or the server’s logs.', collection);
  const unknownToday = tokenCap ? Math.max(0, Number(u.unknown_tokens_today || 0)) : 0;
  const monthlyIncomplete = Boolean(usdCap && u.monthly_history_incomplete);
  const unpricedMonth = usdCap && !monthlyIncomplete ? Math.max(0, Number(u.unpriced_month || 0)) : 0;
  const unpricedSummarized = usdCap && !monthlyIncomplete ? Math.max(0, Number(u.unpriced_summarized_month || 0)) : 0;
  // HiBox: unless `client-limits.strict` is on, a request without a price or a token count
  // counts as nothing and the key stays open. A server that doesn't say is strict.
  const strict = usage?.limits?.strict !== false;
  const tokenReached = tokenCap > 0 && (!strict || unknownToday === 0) && Number(u.tokens_today || 0) >= tokenCap;
  const usdReached = usdCap > 0 && !monthlyIncomplete && (!strict || unpricedMonth === 0) && Number(u.usd_month || 0) >= usdCap;
  const gaps = [];
  if (unknownToday > 0) gaps.push(`${plural(unknownToday, 'request')} today didn’t report ${unknownToday === 1 ? 'its' : 'their'} tokens`);
  if (unpricedMonth > 0) gaps.push(`${plural(unpricedMonth, 'request')} this month ${unpricedMonth === 1 ? 'has' : 'have'} no known price`);
  const reasons = [];
  if (monthlyIncomplete) reasons.push('Earlier usage this month wasn’t tracked for budgets');
  if (strict) reasons.push(...gaps);
  if (tokenReached) reasons.push('Today’s tokens are used up');
  if (usdReached) reasons.push('This month’s budget is used up');
  if (!reasons.length && gaps.length) {
    return { blocked: false, kind: 'gaps', cls: 'warn', trustUsage: true, unknownToday, unpricedMonth, reasons: gaps,
      detail: 'Counted as nothing, so the real use is higher. For missing prices, set usage.pricing-overrides and restart.',
      action: { kind: 'usage', scope: unpricedMonth > 0 ? 'month' : 'day', label: 'See these requests' } };
  }
  if (!reasons.length) return { blocked: false, kind: 'ok', cls: 'ok', trustUsage: true, unknownToday: 0, unpricedMonth: 0, reasons: [], detail: '', action: null };
  if (!strict) return notStrictBlocked(blocked, { monthlyIncomplete, usdReached, tokenReached, unknownToday, unpricedMonth, reasons, collection });
  const missing = unknownToday > 0 || unpricedMonth > 0;
  const detail = [
    monthlyIncomplete ? 'Records from earlier this month were summarized by an older Fusebox version, so Fusebox refuses monthly-budget requests until next month. Take the budget off if you want to allow this key now.' : '',
    unpricedMonth ? (unpricedSummarized > 0
      ? 'Older unpriced records this month were already summarized and can no longer be repriced, so Fusebox refuses its requests until next month unless you take the budget off.'
      : 'So Fusebox can’t tell what is left of the budget, and refuses its requests until next month. Set the missing prices in config.yaml, under usage.pricing-overrides, and restart Fusebox; or take the budget off.') : '',
    unknownToday ? 'So Fusebox can’t tell what is left of today’s tokens, and refuses its requests until midnight, server time.' : '',
    usdReached ? 'Its requests are refused until next month, unless you raise the budget.' : '',
    tokenReached ? 'Its requests are refused until midnight, server time, unless you raise the limit.' : '',
  ].filter(Boolean).join(' ');
  const scope = monthlyIncomplete || unpricedMonth > 0 || (usdReached && !unknownToday) ? 'month' : 'day';
  const kind = monthlyIncomplete ? 'incomplete_history' : unknownToday && unpricedMonth ? 'incomplete' : unknownToday ? 'unknown_tokens' : unpricedMonth ? 'unpriced' : 'cap_reached';
  return blocked(kind, 'err', reasons, detail, monthlyIncomplete ? collection : { kind: 'usage', scope, label: missing ? 'See these requests' : 'See spending' }, { trustUsage: !monthlyIncomplete, unknownToday, unpricedMonth, usdReached, tokenReached });
}

// HiBox: what blocks a budget when gaps don't: the month's history, or a cap that is reached.
function notStrictBlocked(blocked, { monthlyIncomplete, usdReached, tokenReached, unknownToday, unpricedMonth, reasons, collection }) {
  const detail = [
    monthlyIncomplete ? 'Records from earlier this month were summarized by an older Fusebox version, so Fusebox refuses monthly-budget requests until next month. Take the budget off if you want to allow this key now.' : '',
    usdReached ? 'Its requests are refused until next month, unless you raise the budget.' : '',
    tokenReached ? 'Its requests are refused until midnight, server time, unless you raise the limit.' : '',
  ].filter(Boolean).join(' ');
  const scope = monthlyIncomplete || usdReached ? 'month' : 'day';
  return blocked(monthlyIncomplete ? 'incomplete_history' : 'cap_reached', 'err', reasons, detail, monthlyIncomplete ? collection : { kind: 'usage', scope, label: 'See spending' },
    { trustUsage: !monthlyIncomplete, unknownToday, unpricedMonth, usdReached, tokenReached });
}

// After its last day a key is refused, whatever its budget.
function clientEnded(client) {
  if (!client.expires) return '';
  const last = new Date(`${client.expires}T00:00:00`);
  return last < new Date(new Date().toDateString()) ? `Stopped working after ${dayMonth(last)}` : '';
}

// This month's dollars so far and the likely total. A request without a known price makes
// what is known a lower bound.
function clientMoney(client) {
  const u = S.config.clientUsage?.clients?.[client.id];
  const f = forecastCounts() ? S.forecast.clients?.[client.id] : null;
  const known = u && !['disabled', 'refreshing', 'stale', 'unavailable'].includes(u.accounting);
  const monthlyKnown = known && !u.monthly_history_incomplete;
  const used = monthlyKnown ? Number(u.usd_month || 0) : !u?.monthly_history_incomplete && f ? f.so_far / 1e9 : null;
  // The forecast says what is still to come this month, by the calendar here; what was counted
  // so far is the budget's. In the hours that those are two months it says nothing.
  const likely = f && used != null ? used + Math.max(0, f.likely - f.so_far) / 1e9 : null;
  const out = f?.out_at && Date.parse(f.out_at) > Date.now() ? f.out_at : null;
  return { used, likely, out, unpriced: monthlyKnown ? Number(u.unpriced_month || 0) : 0, tokens: known ? Number(u.tokens_today || 0) : null, unknown: known ? Number(u.unknown_tokens_today || 0) : 0 };
}
const dollars = (v) => usd(v * 1e9);
const outText = (iso) => (new Date(iso).toDateString() === new Date().toDateString() ? `Likely used up about ${hm(iso)}` : `Likely used up about ${dayMonth(iso)}`);

function clientBarHTML(part, label, cls = '') {
  const width = Math.max(0, Math.min(100, part * 100));
  return `<span class="lbar ${cls}" role="meter" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(width)}">${blocksHTML(width)}</span>`;
}

const OTHER_CLOCK = 'Days and months here go by the clock of the computer Fusebox runs on, as budgets do. Activity goes by the clock of this one, so its amounts can differ.';

// The right half of a client's row: its cost against its budget, or what it cost, and what
// stands in its way.
function clientUseHTML(client) {
  const cap = Number(client['usd-per-month']) || 0, tokenCap = Number(client['tokens-per-day']) || 0;
  const m = clientMoney(client), b = namedBudgetState(client), ended = clientEnded(client);
  const least = m.unpriced ? 'at least ' : '';
  const rows = [];
  if (cap) {
    const part = m.used == null ? 0 : m.used / cap;
    const head = b?.usdReached ? '<span class="err">Budget used up</span>' : m.used == null ? '<span class="dim">Monthly budget</span>' : `<b>${Math.floor(part * 100)}%</b> <span class="dim">of its budget</span>`;
    rows.push(`<span class="lim"><span class="lim-top">${head}<span class="rs">${m.used == null ? '' : `${least}${dollars(m.used)} of `}${dollars(cap)}</span></span>${clientBarHTML(part, 'Budget used', b?.usdReached ? 'err' : m.out ? 'warn' : '')}
      ${b?.blocked || ended ? '' : m.out ? `<span class="then warn">${outText(m.out)}</span>` : m.likely == null ? '' : `<span class="then">Likely ${usdAbout(m.likely * 1e9)} by the end of ${monthNow()}</span>`}</span>`);
  } else if (m.used != null && !clientWindows(client).length) {
    rows.push(`<span><span>${least}${dollars(m.used)}</span> <span class="dim">${m.used || m.unpriced ? m.likely == null ? 'no budget' : `likely ${usdAbout(m.likely * 1e9)}, no budget` : 'nothing used yet'}</span></span>`);
  }
  if (tokenCap && m.tokens != null) rows.push(`<span class="then dim">${m.unknown ? 'at least ' : ''}${fmt(m.tokens)} of ${fmt(tokenCap)} tokens today</span>`);
  rows.push(clientWindowsHTML(client), clientParallelHTML(client));
  if (b?.kind === 'gaps' && !ended) rows.push(`<span class="then warn">Budget not exact: ${b.reasons.map((r) => `<span>${esc(r)}</span>`).join(', ')}</span>`);
  if (ended) rows.push(`<span class="then err">${ended}</span>`);
  // "Budget used up" is said above; anything else that blocks it is said here.
  const why = b?.blocked && !ended ? b.reasons.filter((r) => !(b.usdReached && r === 'This month’s budget is used up')) : [];
  if (why.length) rows.push(`<span class="then ${b.cls}">Blocked: ${why.map((r) => `<span>${esc(r)}</span>`).join(', ')}</span>`);
  return rows.join('');
}

// ---- HiBox: each limit of a client's `limits` list, with what is used

// The lines /api/clients/usage gives for a client's list (or the default one), in its order.
const clientWindows = (client) => S.config.clientUsage?.windows?.[client.id] || [];
// Why the lists can't be checked right now; '' when they can, or when the server doesn't say.
function windowsOff() {
  const state = S.config.clientUsage?.limits?.windows;
  if (!state || state === 'ready') return '';
  return { disabled: 'usage accounting is disabled', refreshing: 'usage totals are refreshing', stale: 'usage totals are stale' }[state] || 'the usage database is unavailable';
}

// "$1.20 of $2.00 in 5 hours", "310k of 5M tokens today on claude-opus-*".
function namedWindowText(w) {
  const amount = (n) => (w.unit === 'usd' ? `$${Number(n || 0).toFixed(2)}` : fmt(Math.round(Number(n || 0))));
  const hours = parseInt(w.every, 10) || 0;
  const every = { day: 'today', week: 'this week', month: 'this month' }[w.every] || `in ${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const unit = w.unit === 'usd' ? '' : ` ${w.unit}`;
  const models = w.models?.length ? ` on ${w.models.join(', ')}` : '';
  return `${amount(w.used)} of ${amount(w.limit)}${unit} ${every}${models}`;
}

// When a limit is whole again: the time today, else the day too.
function namedResetText(iso) {
  const at = new Date(iso);
  if (!iso || Number.isNaN(at.getTime())) return '';
  const time = at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (at.toDateString() === new Date().toDateString()) return `resets ${time}`;
  return `resets ${at.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`;
}

// One line and one bar for each limit. A spent one is red, one past a `warn-at` mark amber;
// both say when they are whole again, as does any limit in use.
function clientWindowsHTML(client) {
  const list = clientWindows(client);
  if (!list.length) return '';
  const off = windowsOff();
  // While the use can't be read the figures would mislead: say why instead.
  if (off) return `<span class="then warn">${esc(`${plural(list.length, 'limit')} not checked: ${off}`)}</span>`;
  return list.map((w) => {
    const cls = w.reached ? 'err' : w.warn ? 'warn' : '';
    const notes = [
      w.reached ? 'spent' : '',
      w.boost ? `boosted by ${w.unit === 'usd' ? `$${Number(w.boost).toFixed(2)}` : fmt(w.boost)}` : '',
      w.unpriced ? `${plural(w.unpriced, 'request')} without a price` : '',
      w.default ? 'default' : '',
    ].filter(Boolean);
    const pct = Math.max(0, Math.round(Number(w.percent) || 0));
    const text = `${namedWindowText(w)}${notes.length ? ` (${notes.join(', ')})` : ''}`;
    const reset = w.resets_at && (w.reached || Number(w.used) > 0) ? namedResetText(w.resets_at) : '';
    return `<span class="lim client-win"><span class="lim-top"><b${cls ? ` class="${cls}"` : ''}>${pct}%</b><span class="what${cls ? ` ${cls}` : ' dim'}" title="${esc(text)}">${esc(text)}</span>${reset ? `<span class="rs">${esc(reset)}</span>` : ''}</span>${clientBarHTML(pct / 100, text, cls)}</span>`;
  }).join('');
}

// How many of its requests run now, out of those that may. `max-parallel: 0` opts a client out.
function clientParallelHTML(client) {
  if (!(client['max-parallel'] > 0)) return '';
  const running = Number(S.config.clientUsage?.running?.[client.id] || 0);
  return `<span class="then dim">${esc(`${running ? `${fmt(running)} of ` : ''}${fmt(client['max-parallel'])} at once`)}</span>`;
}

// How close a client is to a limit, in percent: the fullest of its list, its budget and its tokens.
function namedFullest(client) {
  const m = clientMoney(client);
  const part = (used, cap) => (Number(cap) > 0 && used != null ? (used / Number(cap)) * 100 : 0);
  const own = windowsOff() ? [] : clientWindows(client).map((w) => Number(w.percent) || 0);
  return Math.max(0, ...own, part(m.used, client['usd-per-month']), part(m.tokens, client['tokens-per-day']));
}

// Where a day, a week and a month start, when `client-limits.timezone` names it.
function limitsZoneHTML() {
  const zone = S.config.clientUsage?.limits?.timezone;
  return zone ? `<p class="note"><span>Days, weeks and months start in this time zone:</span> <span class="mono">${esc(zone)}</span></p>` : '';
}

// ---- HiBox: finding a client, and the order of the list

const NAMED_SORTS = [['', 'As configured'], ['name', 'Name'], ['used', 'Closest to a limit'], ['recent', 'Last used']];
// The clients the list shows: those the search matches (name or id), in the chosen order.
function namedShown(list) {
  const n = S.config.named;
  const q = (n.find || '').trim().toLowerCase();
  const shown = q ? list.filter((c) => `${c.label || ''} ${c.id}`.toLowerCase().includes(q)) : [...list];
  const u = S.config.clientUsage;
  const last = (c) => String(u?.last_used?.[c.id] || u?.addresses?.[c.id]?.[0]?.last || '');
  const by = {
    name: (a, b) => (a.label || a.id).localeCompare(b.label || b.id, undefined, { sensitivity: 'base', numeric: true }),
    used: (a, b) => namedFullest(b) - namedFullest(a),
    recent: (a, b) => last(b).localeCompare(last(a)),
  }[n.order];
  return by ? shown.sort(by) : shown;
}

// Shown once there are enough clients to lose one in, and for as long as it is in use.
const NAMED_TOOLS_FROM = 6;
function clientToolsHTML(count) {
  const n = S.config.named;
  if (count < NAMED_TOOLS_FROM && !n.find && !n.order) return '';
  return `<div class="client-tools"><div class="searchbox">${ICON.search}<label class="sr-only" for="client-find">Find a client</label><input id="client-find" type="search" value="${esc(n.find || '')}" placeholder="Find a client" maxlength="100" autocomplete="off" spellcheck="false"></div>
      <label class="sr-only" for="client-order">Order</label><select id="client-order">${NAMED_SORTS.map(([id, label]) => `<option value="${id}"${(n.order || '') === id ? ' selected' : ''}>${label}</option>`).join('')}</select></div>`;
}

// The list again, with the cursor where it was in the search field.
function paintClientList() {
  const field = document.activeElement?.id === 'client-find' ? document.activeElement : null;
  const at = field ? [field.selectionStart, field.selectionEnd] : null;
  patchChanged('clients-list', clientsListHTML);
  const again = field && $('#client-find');
  if (!again || again === field) return;
  again.focus({ preventScroll: true });
  if (at[0] != null) again.setSelectionRange?.(at[0], at[1]);
}

// ---------------------------------------------------------------- the page

function clientsHTML() {
  const waiting = configWaitHTML('Clients');
  if (waiting) return waiting;
  loadClientUsage();
  loadForecast();
  settleDrafts();
  const open = !sharedKeys().length && !namedClients().length;
  return `<div class="page-head"><div><h1 class="h-page">Clients</h1><p class="lead">The computers and tools that use Fusebox. Each has its own key, so you can see what it uses and set a budget.</p></div><span class="grow"></span>
      <button class="btn primary" type="button" data-act="open-side" data-kind="new-client" data-id="">Add a client</button></div>
    <div class="card client-addr"><div class="cell2"><span>Your Fusebox address</span><span class="mono meta">${esc(ownAddress())}</span></div><button class="btn" type="button" data-act="copy" data-text="${esc(location.origin)}" data-toast="Address copied">Copy</button></div>
    <div id="clients-note">${clientsNoteHTML()}</div>
    ${open ? `<section class="sec"><h2 class="h-sec">No keys yet</h2><div class="card client-open"><p>Fusebox takes requests from every program that can reach it, without a key, until you add a client. These settings work now.</p><div class="setup" data-setup="">${setupHTML()}</div></div></section>`
      : `<section class="sec" id="clients-list" aria-label="Clients">${clientsListHTML()}</section>`}
    <div id="clients-now">${connectedHTML()}</div>`;
}

const clientsNoteHTML = () => lostHTML() + (S.config.named.note ? `<p class="notice" role="status"><span class="grow">${esc(S.config.named.note)}</span><button class="btn sm" type="button" data-config-act="named-note-ok">OK</button></p>` : '');

function clientsListHTML() {
  const used = S.config.clientUsage?.last_used || {};
  const sharedUsed = S.config.clientUsage?.shared_last_used || [];
  const list = namedClients(), shared = sharedKeys();
  const seen = (id) => S.config.clientUsage?.addresses?.[id]?.[0];
  const unsaved = (id) => (hasDraft(id) ? '<span class="unsaved">Not saved</span> ' : '');
  const lastUsed = (at) => (at ? `Used ${liveAgo(at)}` : S.config.clientUsage ? 'Not used yet' : '');
  const row = (id, name, sub, right) => `<button class="client-row" type="button" data-act="open-client" data-id="${esc(id)}"><span class="cell2"><span>${name}</span><span class="meta">${sub}</span></span><span class="client-use">${right}</span><span class="chev" aria-hidden="true">${ICON.chev}</span></button>`;
  // HiBox: the list can be searched and put in order, and says whose content is recorded.
  const finding = !!(S.config.named.find || '').trim();
  const named = namedShown(list).map((client) => {
    const from = seen(client.id);
    const sub = `${unsaved(client.id)}<span>${lastUsed(used[client.id] || from?.last)}</span>${from ? ` <span>from <span class="mono">${esc(addrText(from.ip))}</span></span>` : ''}${client['record-content'] ? ' <span class="client-rec">Content recorded</span>' : ''}`;
    return `<li>${row(client.id, esc(namedName(client)), sub, clientUseHTML(client))}</li>`;
  });
  // A key without a name has nothing to be found by.
  const unnamed = finding ? [] : shared.map((key, i) => `<li>${row(`~${i}`, `<span>Key without a name</span> <span class="mono dim">${esc(configMask(key))}</span>`, `${unsaved(`~${i}`)}<span>${lastUsed(sharedUsed[i])}</span>`, '<span class="dim">Give it a name to track it and set a budget</span>')}</li>`);
  return `<div class="sec-head"><h2 class="h-sec">${plural(list.length + shared.length, 'key')}</h2><span class="grow"></span><span class="meta">${forecastCounts() ? `${monthNow()} so far, and the likely total` : `${monthNow()} so far`}</span></div>
    ${clientToolsHTML(list.length)}
    ${named.length || unnamed.length ? `<ul class="card client-list">${named.join('')}${unnamed.join('')}</ul>` : '<p class="note" role="status">No client matches.</p>'}
    ${otherClock() ? `<p class="note">${OTHER_CLOCK}</p>` : ''}`;
}

// Keys and addresses with requests in progress or connections open, and those seen in the
// last five minutes, for every key (with a name, without one, or none).
function connectedHTML() {
  const list = S.config.clientUsage?.connected;
  if (!list) return '';
  const rows = list.map((c) => {
    const busy = [c.in_flight ? `${plural(c.in_flight, 'request')} now` : '', c.sockets ? plural(c.sockets, 'open connection') : ''].filter(Boolean).join(' · ');
    return `<li class="line"><div class="cell2"><span>${esc(keyText(c.label))}</span><span class="note"><span class="mono">${esc(addrText(c.ip))}</span> · <span>${esc(viaText(c))}</span></span></div><span class="note">${busy ? `<span class="dot s6 ok"></span> ${busy}` : `Last request ${liveAgo(c.last)}`}</span></li>`;
  }).join('');
  return foldHTML('clients|now', `<span>Using it right now <span class="dim">${list.length}</span></span>`, `<p class="note">Requests in progress, open connections, and what was seen in the last five minutes.</p>${rows ? `<ul class="client-now">${rows}</ul>` : '<p class="note">Nothing in the last five minutes.</p>'}`);
}

// Live changes repaint the parts they are about; the open panel follows by itself (renderSide).
function clientsChanged() {
  if (S.route !== 'clients' || !S.config.values) return;
  // The first key turns "no keys yet" into the list, and the last one's removal turns it back.
  const open = !sharedKeys().length && !namedClients().length;
  if (open === !!$('#clients-list')) return render();
  patchChanged('clients-note', clientsNoteHTML);
  paintClientList();
  patchChanged('clients-now', connectedHTML);
}
const clientsForecastChanged = clientsChanged;

// The page and the open panel, after something done here. Unlike a live update this also
// repaints a panel with something typed in it: the drafts are in the state.
function clientsPaint() {
  clientsChanged();
  clientSidePaint();
}
function clientSidePaint() {
  const s = S.side;
  if (!s || !['client', 'new-client'].includes(s.kind)) return;
  if (SIDES[s.kind].gone?.(s.id)) return renderSide();
  patchChanged('side-head', sideHeadHTML);
  patchChanged('side-body', SIDES[s.kind].body, s.id);
  SIDES[s.kind].drawn?.(s.id);
}

// What clients used today and this month, when and from where each key was last used, and
// who is connected, with the budgets as they are saved now; read again now and then while it
// shows, here and on Home. Edits that aren't saved yet stay.
async function loadClientUsage(force = false) {
  const c = S.config;
  if (S.locked || (!force && c.clientUsageAt && Date.now() - c.clientUsageAt < 15000)) return;
  c.clientUsageAt = Date.now();
  try {
    // The caps those amounts count against may have been changed in another tab or by a tool.
    const [usage] = await Promise.all([api('/clients/usage'), refreshSettings()]);
    c.clientUsage = usage;
    // A removed client of the same name may have left a last use behind: only a newer one counts.
    const f = c.named.fresh, at = f && (c.clientUsage.last_used?.[f.id] || null);
    if (f && f.before === undefined) f.before = at;
    else if (f?.state === 'waiting' && at !== f.before) f.state = 'works';
    clientsChanged();
    patchChanged('client-fresh', freshHTML);
    renderSide();
  } catch { /* the list still shows without it */ }
}
const clientShows = () => S.route === 'clients' || S.side?.kind === 'client';
if (typeof setInterval === 'function') setInterval(() => { if (!document.hidden && clientShows()) loadClientUsage(); }, 20000);

// Requests as they arrive (flushRequests in app.js): the first one with a new client's key
// says its setup works.
function clientsRequests(logs) {
  const fresh = S.config.named.fresh;
  const own = fresh && logs.filter((r) => r.key === fresh.id);
  if (own?.length && fresh.state !== 'works') {
    const failed = own.every((r) => r.status >= 400 && r.status !== 499);
    Object.assign(fresh, failed ? { state: 'failed', error: own.at(-1).error || `Status ${own.at(-1).status}` } : { state: 'works', error: '' });
    patchChanged('client-fresh', freshHTML);
    loadClientUsage(true);
  } else if (clientShows()) loadClientUsage();
}

// ---------------------------------------------------------------- one client, in the side panel

const typing = (root) => { const el = document.activeElement; return !!el?.matches?.('input, select, textarea') && !!$(root)?.contains(el); };

SIDES.client = {
  page: 'clients',
  // While names are hidden the address doesn't give one away either.
  hash: (id) => (S.private ? '#/clients' : `#/clients/${encodeURIComponent(id)}`),
  gone: (id) => !!S.config.values && !namedClient(id) && sharedKeyOf(id) == null,
  title: (id) => (namedClient(id) ? esc(namedName(namedClient(id))) : sharedKeyOf(id) != null ? 'Key without a name' : 'Client'),
  sub: (id) => {
    const u = S.config.clientUsage;
    if (!u) return '';
    const from = u.addresses?.[id]?.[0];
    const at = namedClient(id) ? u.last_used?.[id] || from?.last : u.shared_last_used?.[Number(id.slice(1))];
    return at ? `<span>Used ${liveAgo(at)}</span>${from ? ` <span>from <span class="mono">${esc(addrText(from.ip))}</span></span>` : ''}` : 'Not used yet';
  },
  // Why a save of this or another client failed stays, until that client's own panel is closed.
  open: () => {
    Object.assign(S.config.named, { confirm: null, asked: null });
    if (!S.config.values) loadConfig();
    loadClientUsage();
    loadForecast();
  },
  close: (id) => {
    const n = S.config.named;
    Object.assign(n, { confirm: null, asked: null, failed: n.failed?.id === id ? null : n.failed, shown: {}, replaced: null, drawn: null });
    if (n.fresh?.id === id) n.fresh = null;
    if (S.setupOrigin) { setupFor(null); refreshSetups(); } // a setup on the page behind it has the usual address
    clientsChanged(); // what is typed and not saved shows in the list
  },
  keep: (id) => {
    if (drawnKey(id) === whoOf(id)) return hasDraft(id) || typing('#side-body');
    // Another client by now: nothing of the one before stays, nor does what is typed next go to it.
    if (typing('#side-body')) document.activeElement.blur();
    return false;
  },
  drawn: followSaved,
  body: clientBodyHTML,
};

function clientBodyHTML(id) {
  if (S.private) S.config.named.shown = {}; // a key shown before stays hidden afterwards too
  if (!S.config.values) return S.config.msg ? `<p class="note err" role="alert">${esc(privateError(S.config.msg.text))}</p>` : skeletonHTML();
  const client = namedClient(id);
  S.config.named.drawn = { id, key: whoOf(id) }; // whose panel this is: an id can become another client's
  if (!client) return sharedKeyOf(id) == null ? '' : sharedKeyBodyHTML(id, sharedKeyOf(id));
  const n = S.config.named;
  const fresh = n.fresh?.id === id;
  const set = LIMITS.filter(([key]) => !BUDGET.has(key) && client[key] != null && client[key] !== '').length;
  const setup = clientSetupHTML(client);
  const label = (text, meta = '') => `<span>${text}${meta ? ` <span class="dim">${meta}</span>` : ''}</span>`;
  return `<div class="side-parts">${fresh ? `<div id="client-fresh">${freshHTML()}</div>${setup}` : ''}${lostHTML(id)}${n.note ? `<p class="notice">${esc(n.note)}</p>` : ''}
    ${clientBudgetHTML(client)}
    ${foldHTML('client|limits', label('More limits', set ? `${set} set` : ''), clientLimitsHTML(client))}
    ${fresh ? '' : setup}
    ${clientKeyHTML(client)}
    ${foldHTML('client|from', 'Where it was used from', namedAddressesHTML(client))}
    ${foldHTML('client|name', 'Rename', clientNameHTML(client))}
    <div class="line"><button class="link" type="button" data-config-act="named-requests" data-id="${esc(id)}">See its requests</button><span class="grow"></span>
      ${n.confirm === 'remove' ? '' : `<button class="btn danger" type="button" data-config-act="named-remove" data-id="${esc(id)}">Remove client</button>`}</div>
    ${failedHTML('remove')}${n.confirm === 'remove' ? clientAskHTML(id, `Remove ${esc(namedName(client))}? Tools that use its key stop working.${namedClients().length === 1 && !sharedKeys().length ? ' It is the last key, so Fusebox will accept requests without a key again.' : ''}`, 'named-remove-yes', 'Remove') : ''}</div>`;
}

// The client whose panel is open; a failed save is said there, and nowhere else.
const panelId = () => (S.side?.kind === 'client' ? S.side.id : '');
// Why a save failed is over for this client; that of another one stays until it is opened.
function failureOver(id) {
  const n = S.config.named;
  if (n.failed?.id === id) n.failed = null;
}
function failedHTML(part) {
  const f = S.config.named.failed;
  if (f?.part !== part || f.id !== panelId()) return '';
  return `<p class="note err" role="alert" data-failed="${part}">${f.lines ? f.lines.map((l) => `<span>${esc(clientLine(l))}</span>`).join(' ') : esc(privateError(f.text))}</p>`;
}
const busyAttr = () => (S.config.busy ? ' data-busy disabled' : '');
// A form opened while something else was being saved is left as it is, but works again after.
function busyOver() {
  for (const el of $$('#side-body [data-busy]')) {
    el.disabled = false;
    el.removeAttribute('data-busy');
    painted.delete($('#side-body'));
  }
}

function clientAskHTML(id, text, act, label) {
  return `<div class="notice warn client-ask" role="alert"><p>${text}</p><div class="actions"><button class="btn ghost" type="button" data-config-act="named-keep" data-id="${esc(id)}">Keep</button><button class="btn danger" type="button" data-config-act="${act}" data-id="${esc(id)}"${busyAttr()}>${label}</button></div></div>`;
}

// How the first request of a new client went.
function freshHTML() {
  const f = S.config.named.fresh;
  if (!f) return '';
  if (f.state === 'works') return '<p class="client-first ok" role="status">It works. The first request just arrived.</p>';
  if (f.state === 'failed') return `<p class="client-first" role="status"><span class="warn">A request arrived with this key, but it failed.</span> <span class="note">${esc(privateError(f.error))}</span></p>`;
  return '<p class="client-first" role="status"><span class="pulse" aria-hidden="true"></span> <span>Waiting for the first request…</span></p>';
}

// A form's buttons: Save, and Undo while something in it isn't saved.
function formButtons(id, part, fields, label) {
  const typed = hasDraft(id, fields);
  return `<div class="actions"><button class="btn${typed ? ' primary' : ''}" type="submit" id="client-save-${part}"${busyAttr()}>${label}</button><button class="btn ghost" type="button" data-config-act="named-undo" data-id="${esc(id)}" data-section="${part}"${typed ? '' : ' hidden'}${busyAttr()}>Undo</button></div>`;
}
const BUDGET_FIELDS = LIMITS.map(([key]) => key).filter((key) => BUDGET.has(key));
const LIMIT_FIELDS = LIMITS.map(([key]) => key).filter((key) => !BUDGET.has(key));
const PART_FIELDS = { budget: BUDGET_FIELDS, limits: LIMIT_FIELDS, name: ['label'] };

function limitFieldHTML(client, [key, label, placeholder, kind, help]) {
  const type = kind === 'date' ? 'date' : key === 'addresses' && S.private ? 'password' : ['list', 'map', 'boost'].includes(kind) ? 'text' : 'number';
  const more = `placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false"${help ? ` aria-describedby="limit-${key}-help"` : ''}${busyAttr()}`;
  // HiBox: the list of limits is a line each, so it is written in a box of several lines.
  const input = kind === 'limits' ? `<textarea id="limit-${key}" name="${key}" data-client-field class="mono" rows="4" ${more}>${esc(fieldText(client.id, key))}</textarea>`
    : `<input id="limit-${key}" name="${key}" data-client-field${type === 'number' ? ' class="plain"' : ''} type="${type}" ${kind === 'int' ? 'min="1" step="1" inputmode="numeric"' : kind === 'int0' ? 'min="0" step="1" inputmode="numeric"' : kind === 'num' ? 'min="0.01" step="0.01" inputmode="decimal"' : ''}
      value="${esc(fieldText(client.id, key))}" ${more}>`;
  return `<div class="field"><label for="limit-${key}">${esc(label)}</label>
    ${input}
    ${help ? `<small id="limit-${key}-help">${esc(help)}</small>` : ''}</div>`;
}

function clientBudgetHTML(client) {
  const id = esc(client.id);
  const m = clientMoney(client), b = namedBudgetState(client), ended = clientEnded(client);
  const cap = Number(client['usd-per-month']) || 0;
  const then = b?.blocked || ended ? '' : m.out && cap ? `<span class="note warn">${outText(m.out)}</span>`
    : m.likely != null && m.used ? `<span class="note">Likely ${usdAbout(m.likely * 1e9)} by the end of the month</span>` : m.used === 0 && !m.unpriced ? '<span class="note">Nothing used yet</span>' : '';
  const spending = (scope, aria) => `<button class="btn" type="button" data-config-act="named-usage" data-id="${id}" data-scope="${scope}" aria-label="${aria}">See spending</button>`;
  const used = m.used == null ? '' : `<div class="line"><div class="cell2"><span>${m.unpriced ? 'At least ' : ''}${dollars(m.used)} used in ${monthNow()}</span>${then}</div>${spending('month', 'See spending this month')}</div>`;
  const act = !b?.action || b.action.label === 'See spending' ? '' : `<button class="btn sm" type="button" data-config-act="${b.action.kind === 'usage' ? 'named-usage' : 'named-collection'}" data-id="${id}" data-scope="${b.action.scope || ''}">${b.action.label}</button>`;
  const why = ended ? `<div class="notice warn"><p>${ended}. Change its last day under “More limits”.</p></div>`
    : b?.blocked ? `<div class="notice warn client-blocked"><div class="cell2"><p class="${b.cls}">${b.reasons.map((r) => `<span>${esc(r)}.</span>`).join(' ')}</p><p class="note">${esc(b.detail)}</p></div>${act}</div>`
    // HiBox: a budget that can't be counted exactly warns; it blocks nothing.
    : b?.kind === 'gaps' ? `<div class="notice warn client-blocked"><div class="cell2"><p class="warn"><span>Budget not exact.</span> ${b.reasons.map((r) => `<span>${esc(r)}.</span>`).join(' ')}</p><p class="note">${esc(b.detail)}</p></div>${act}</div>` : '';
  const wins = clientWindowsHTML(client), parallel = clientParallelHTML(client);
  const lists = wins || parallel ? `<div class="lims client-wins" role="group" aria-label="Limits">${wins}${parallel}<span class="note">Change these under “More limits”.</span></div>` : '';
  const tokens = client['tokens-per-day'] && m.tokens != null ? `<div class="line"><div class="cell2"><span>${m.unknown ? 'At least ' : ''}${fmt(m.tokens)} of ${fmt(client['tokens-per-day'])} tokens used today</span></div>${spending('day', 'See spending today')}</div>` : '';
  return `<section class="block" aria-label="Budget"><h3>Budget</h3>${why}${used}${tokens}${lists}
    <form class="client-form two" id="client-budget" data-id="${id}" data-part="budget" novalidate>${LIMITS.filter(([key]) => BUDGET.has(key)).map((l) => limitFieldHTML(client, l)).join('')}
      ${formButtons(client.id, 'budget', BUDGET_FIELDS, 'Save budget')}</form>${otherClock() ? `<p class="note">${OTHER_CLOCK}</p>` : ''}${limitsZoneHTML()}${failedHTML('budget')}</section>`;
}

function clientLimitsHTML(client) {
  const id = esc(client.id);
  const codex = Number(client['usd-per-month']) > 0;
  const line = (act, on, label, help, off = false) => `<div class="line client-switch"><div class="cell2"><span id="${act}-label">${label}</span><span class="note" id="${act}-help">${help}</span></div>
    <button class="switch" type="button" role="switch" aria-checked="${!!on}" aria-labelledby="${act}-label" aria-describedby="${act}-help" data-config-act="${act}" data-id="${id}"${off || S.config.busy ? ' disabled' : ''}></button></div>`;
  return `<form class="client-form" id="client-limits" data-id="${id}" data-part="limits" novalidate>${LIMITS.filter(([key]) => !BUDGET.has(key)).map((l) => limitFieldHTML(client, l)).join('')}
      ${formButtons(client.id, 'limits', LIMIT_FIELDS, 'Save limits')}</form>${failedHTML('limits')}
    ${line('named-codex-usage', codex && client['codex-usage'], 'Show the budget in Codex', codex ? 'Codex 0.178 and later can then read what is left of this client’s monthly budget, with this key.' : 'Set a monthly budget first.', !codex)}
    ${line('named-trust-identity', client['trust-client-identity'], 'Learn from this client', 'Fusebox may copy the version this client reports when it speaks to a provider for others.')}
    ${line('named-record-content', client['record-content'], 'Record content', 'Keeps what this client asks and is answered, to read later. Tell the people who use its key.')}${failedHTML('switch')}`;
}

// ---- its setup

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?)$/i;
const EVERY_ADDRESS = /^(|0\.0\.0\.0|\[?::\]?)$/;
const FAR_HOST = 'your-fusebox-computer';
const dashboardIsLocal = () => LOOPBACK.test(location.hostname);

// The address a tool uses. The dashboard's own works wherever the dashboard was opened from,
// except from another computer when that address only means "this computer".
function clientOrigin(far) {
  if (!far || !dashboardIsLocal()) return location.origin;
  const host = configGet(['host']) || '';
  const port = location.port || configGet(['port']);
  const name = LOOPBACK.test(host) || EVERY_ADDRESS.test(host) ? FAR_HOST : host.includes(':') ? `[${host.replace(/^\[|\]$/g, '')}]` : host;
  return `${location.protocol}//${name}:${port}`;
}
// setupHTML (app.js) writes this address, also when it repaints itself for another tool.
function setupFor(far) { S.setupOrigin = far ? clientOrigin(true) : null; }

// What to know about that address. Fusebox may not listen for other computers at all.
function farNoteHTML(far) {
  if (!far) return '';
  if (!dashboardIsLocal()) return '<p class="note">This is the address other computers use.</p>';
  const host = configGet(['host']) || '';
  if (LOOPBACK.test(host)) return '<div class="notice warn"><div class="cell2"><p>Fusebox listens only on this computer, so another one can’t reach it yet.</p><p class="note">Change its address first, for example to 0.0.0.0, and restart it.</p></div><a class="btn sm" href="#/settings/host">Change the address</a></div>';
  if (EVERY_ADDRESS.test(host)) return `<p class="note">Put the name or address of this computer on your network in place of <span class="mono">${FAR_HOST}</span>.</p>`;
  return '<p class="note">This is the address other computers on your network use.</p>';
}

function whereHTML(act, far, id = '') {
  const off = act === 'named-new-far' ? busyAttr() : '';
  return `<div class="seg" role="group" aria-label="Where it runs">${[['here', 'On this computer'], ['far', 'On another computer']].map(([v, text]) => `<button type="button" data-config-act="${act}" data-id="${esc(id)}" data-section="${v}" aria-pressed="${far === (v === 'far')}"${off}>${text}</button>`).join('')}</div>`;
}

function clientSetupHTML(client) {
  const far = !!S.config.named.far[client.id];
  setupFor(far);
  // Where it runs only matters while the dashboard's own address means "this computer".
  return `<section class="block" aria-label="Set it up"><h3>Set it up</h3>${dashboardIsLocal() ? whereHTML('named-far', far, client.id) : ''}${farNoteHTML(far)}
    <div class="setup" data-setup="${esc(client.id)}" data-setup-uid="-side">${setupHTML(client.key, '-side')}</div></section>`;
}

// ---- HiBox: how a tool adds this proxy's own tools (the MCP endpoint, docs/hibox-mcp.md)

// The repository whose `.claude-plugin/marketplace.json` lists the Claude Code plugin.
const MCP_PLUGIN_SOURCE = 'hiepnhoc/FuseBox#kiro';
// The variable a tool's own configuration reads the client key from, where the tool can.
const MCP_KEY_ENV = 'HIBOX_KEY';

// What the selected tool needs to add the endpoint. A tool that reads the key from a variable
// gets the variable's name and never the key. Null for a tool that has no MCP client, or
// whose format has not been checked.
function mcpSnippet(kind, key = null) {
  const origin = S.setupOrigin || location.origin; // another computer's way in (setupFor)
  const url = `${origin}/mcp`;
  const keyed = !!key || S.overview.client_keys.length > 0 || S.overview.named_clients > 0;
  const token = key || (keyed ? 'your-client-key' : 'fbx_local');
  const q = JSON.stringify;
  const sh = (s) => /^[A-Za-z0-9_:/.,@+=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'"'"'`)}'`;
  const hideOrigin = (html) => (S.private ? html.split(esc(origin)).join(`${esc(origin.split('//')[0])}//${HIDDEN}`) : html);
  const result = (text, filename, note, link = null) => ({ text, filename, note, link, html: hideOrigin(esc(text).split(esc(token)).join(esc(key ? secret(key) : token))) });
  const json = (value, filename, note, link) => result(`${JSON.stringify(value, null, 2)}\n`, filename, note, link);
  // With no key required the header is left out.
  const bearer = (value) => (keyed ? { headers: { Authorization: `Bearer ${value}` } } : {});
  const setKey = keyed ? ` Set ${MCP_KEY_ENV} to this client’s key first.` : '';
  switch (kind) {
    case 'claude': {
      const plugin = `claude plugin install hibox --marketplace ${sh(MCP_PLUGIN_SOURCE)} --config ${sh(`url=${origin}`)} --config ${sh(`key=${token}`)}`;
      const add = `claude mcp add --transport http --scope user hibox ${sh(url)}${keyed ? ` --header ${sh(`Authorization: Bearer ${token}`)}` : ''}`;
      return result(`# The tools, a skill that says when to use them, and /hibox:status\n${plugin}\n\n# Or the tools alone\n${add}\n`, null,
        'Run one of the two. An older Claude Code that refuses the first still takes the second.');
    }
    case 'codex':
      return result(`codex mcp add hibox --url ${sh(url)}${keyed ? ' --bearer-token-env-var FUSEBOX_KEY' : ''}\n`, null, keyed
        ? 'Codex reads the key from FUSEBOX_KEY, the variable its model provider already uses.' : 'No key is required.');
    case 'opencode':
      return json({ $schema: 'https://opencode.ai/config.json', mcp: { servers: { hibox: { type: 'remote', url, oauth: false, ...bearer(`{env:${MCP_KEY_ENV}}`) } } } }, 'opencode.json',
        `Merge into opencode.json.${setKey} An older OpenCode configuration takes the server straight under "mcp".`);
    case 'gemini':
      return json({ mcpServers: { hibox: { httpUrl: url, ...bearer(`$${MCP_KEY_ENV}`) } } }, 'settings.json', `Merge into ~/.gemini/settings.json.${setKey}`);
    case 'cursor': {
      const server = { url, ...bearer(`\${env:${MCP_KEY_ENV}}`) };
      return json({ mcpServers: { hibox: server } }, 'mcp.json', `Merge into ~/.cursor/mcp.json, or use Add to Cursor.${setKey}${keyed ? ' The link carries the variable’s name, not the key.' : ''}`,
        { label: 'Add to Cursor', href: `cursor://anysphere.cursor-deeplink/mcp/install?name=hibox&config=${encodeURIComponent(btoa(JSON.stringify(server)))}` });
    }
    case 'cline':
      return json({ mcpServers: { hibox: { type: 'streamableHttp', url, ...bearer(`\${env:${MCP_KEY_ENV}}`) } } }, 'cline_mcp_settings.json',
        `Merge into Cline’s MCP settings.${setKey} Roo Code takes the same in mcp_settings.json, with "streamable-http" as the type.`);
    case 'zed':
      // Zed starts a sign-in when there is no Authorization header, so one is always sent.
      return json({ context_servers: { hibox: { url, headers: { Authorization: `Bearer ${token}` } } } }, 'settings.json', keyed
        ? 'Merge into Zed settings.json. Zed reads no variable here, so this file holds the key.' : 'Merge into Zed settings.json. No key is required, so any value works.');
    case 'curl':
      return result(`curl ${sh(url)} \\\n${keyed ? `  -H ${sh(`Authorization: Bearer ${token}`)} \\\n` : ''}  -H 'Content-Type: application/json' \\\n  -d ${sh(q({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hibox_status' } }))}\n`, null,
        'One tool call by hand. The other tools are hibox_models and hibox_my_usage.');
    default:
      return null;
  }
}

// Under a setup (setupHTML in app.js ends with it): how the same tool adds this proxy's own
// tools. Closed until asked for, and then open in every setup, in this browser.
function setupMcpHTML(key = null) {
  const sn = mcpSnippet(S.snippet, key);
  if (!sn) return '';
  if (S.mcpOpen == null) S.mcpOpen = store.get('setup-mcp') === '1';
  // Known only once the settings have been read; the first run has not.
  const off = S.config?.values ? !S.config.values.mcp?.enabled : false;
  return `<div class="setup-mcp">
      <button class="linkbtn" type="button" data-act="setup-mcp" aria-expanded="${!!S.mcpOpen}">Tools for the agent (MCP)</button>
      ${S.mcpOpen ? `<div class="snip-head"><p class="note">The agent can ask this proxy which models it can serve now, what this key has left and why a request failed.</p>
        <span class="grow"></span><button class="icon-btn copy" type="button" data-act="copy" data-text="${esc(sn.text)}" data-toast="Snippet copied" aria-label="Copy MCP snippet" title="Copy MCP snippet">${ICON.copy}</button></div>
      ${off ? '<p class="note warn setup-warn" role="status"><span>The MCP endpoint is off here.</span> <a class="linkbtn" href="#/settings/mcp.enabled">Switch it on in Settings</a></p>' : ''}
      <pre class="code">${sn.html}</pre>
      <div class="setup-footer"><p class="note">${esc(sn.note)}</p>${sn.link ? `<a class="btn sm" href="${esc(sn.link.href)}">${esc(sn.link.label)}</a>` : ''}${sn.filename ? `<button class="btn sm" type="button" data-act="download-setup" data-filename="${esc(sn.filename)}" data-text="${esc(sn.text)}">Download file</button>` : ''}</div>` : ''}
    </div>`;
}

// Opening it opens it in every setup on the page; the button that was pressed keeps the focus.
document.addEventListener('click', (e) => {
  const button = e.target.closest?.('[data-act="setup-mcp"]');
  if (!button) return;
  const setup = button.closest('[data-setup]');
  S.mcpOpen = !S.mcpOpen;
  store.set('setup-mcp', S.mcpOpen ? '1' : '0');
  refreshSetups();
  setup?.querySelector('[data-act="setup-mcp"]')?.focus();
});

// ---- its key

function clientKeyHTML(client) {
  const n = S.config.named;
  const id = esc(client.id);
  const shown = !S.private && n.shown[client.id];
  const replaced = n.replaced === client.id;
  return `<section class="block" aria-label="Key"><h3>Key</h3>${replaced ? '<p class="note ok" role="status">This is the new key. The old one no longer works, so give this one to the tools that used it.</p>' : ''}
    <div class="line"><span class="mono client-key">${esc(S.private ? secret(client.key) : shown ? client.key : configMask(client.key))}</span><span class="grow"></span>
      ${S.private ? '' : `<button class="btn" type="button" data-config-act="named-reveal" data-id="${id}" aria-pressed="${!!shown}">${shown ? 'Hide' : 'Show'}</button>`}<button class="btn" type="button" data-act="copy" data-text="${esc(client.key)}" data-toast="Key copied" aria-label="Copy the key">Copy</button></div>
    ${failedHTML('key')}${n.confirm === 'replace' ? clientAskHTML(client.id, 'Replace this key? Tools that use it stop working until you give them the new one.', 'named-replace-yes', 'Replace key')
      : `<div><button class="linkbtn" type="button" data-config-act="named-replace" data-id="${id}">Replace this key</button></div>`}</section>`;
}

// Where its key was used from: kept for half a year, most recent first.
function namedAddressesHTML(client) {
  const list = S.config.clientUsage?.addresses?.[client.id] || [];
  const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const rows = list.map((a) => `<li><span class="mono">${esc(addrText(a.ip))}</span><span class="note"><span>${esc(viaText(a))}</span> · <span>${plural(a.requests, 'request')}</span> · <span>first ${esc(day(a.first))}</span> · <span>last ${liveAgo(a.last)}</span></span></li>`).join('');
  const only = client.addresses?.length ? `<p class="note">Its key only works from <span class="mono">${esc(client.addresses.map(addrText).join(', '))}</span>.</p>` : '<p class="note">To refuse other addresses, fill in “Addresses it may come from” under “More limits”.</p>';
  return `${rows ? `<ul class="client-from">${rows}</ul>` : '<p class="note">No requests with this key yet.</p>'}<p class="note">The 20 most recent of the last half year.</p>${only}`;
}

function clientNameHTML(client) {
  return `<form class="client-form" id="client-name" data-id="${esc(client.id)}" data-part="name" novalidate><div class="field"><label for="client-label">Name</label>
      <input id="client-label" name="label" data-client-field type="${S.private ? 'password' : 'text'}" value="${esc(fieldText(client.id, 'label'))}" maxlength="100" autocomplete="off" class="plain" aria-describedby="client-label-help"${busyAttr()}>
      <small id="client-label-help">${S.private ? 'Its history and limits stay with it.' : `Its history and limits stay with it: they go by its id, <span class="mono">${esc(client.id)}</span>.`}</small></div>
    ${formButtons(client.id, 'name', ['label'], 'Save name')}</form>${failedHTML('name')}`;
}

// ---- a key without a name

// From before each client had its own: anyone may send it, so nobody can tell who did.
// Naming it makes it a client with the same key, so whatever uses it keeps working.
function sharedKeyBodyHTML(id, key) {
  const n = S.config.named;
  const shown = !S.private && n.shown[id];
  return `<div class="side-parts"><section class="block"><h3 id="whose">Whose key is this?</h3>
      <form class="client-form" id="client-claim" data-id="${esc(id)}" data-part="name" novalidate><div class="field"><label class="sr-only" for="client-label">Name</label>
        <input id="client-label" name="label" data-client-field class="plain" type="${S.private ? 'password' : 'text'}" value="${esc(fieldText(id, 'label'))}" placeholder="Such as: Kitchen laptop" maxlength="100" autocomplete="off" aria-describedby="client-claim-help"${busyAttr()}>
        <small id="client-claim-help">The key itself stays the same, so nothing stops working. With a name you can see what it uses and set a budget.</small></div>
        ${formButtons(id, 'name', ['label'], 'Save name')}</form>${failedHTML('name')}</section>
    <section class="block" aria-label="Key"><h3>Key</h3><div class="line"><span class="mono client-key">${esc(shown ? key : configMask(key))}</span><span class="grow"></span>
      ${S.private ? '' : `<button class="btn" type="button" data-config-act="named-reveal" data-id="${esc(id)}" aria-pressed="${!!shown}">${shown ? 'Hide' : 'Show'}</button>`}<button class="btn" type="button" data-act="copy" data-text="${esc(key)}" data-toast="Key copied" aria-label="Copy the key">Copy</button></div></section>
    ${failedHTML('remove')}${n.confirm === 'remove' ? clientAskHTML(id, `Remove this key? Tools that use it stop working.${sharedKeys().length === 1 && !namedClients().length ? ' It is the last key, so Fusebox will accept requests without a key again.' : ''}`, 'named-remove-yes', 'Remove')
      : `<div class="line"><span class="grow"></span><button class="btn danger" type="button" data-config-act="named-remove" data-id="${esc(id)}">Remove key</button></div>`}</div>`;
}

// ---------------------------------------------------------------- a new client

SIDES['new-client'] = {
  title: () => 'Add a client',
  sub: () => 'A computer or tool that will use Fusebox',
  open: () => { if (!S.config.values) loadConfig(); },
  close: () => { const n = S.config.named; n.create.error = ''; if (n.failed?.part === 'new') n.failed = null; }, // a name typed so far is still there the next time
  keep: () => !!S.config.values && !!$('#client-new'), // it repaints itself, so what is typed stays
  body: newClientHTML,
};

function newClientHTML() {
  if (!S.config.values) return S.config.msg ? `<p class="note err" role="alert">${esc(privateError(S.config.msg.text))}</p>` : skeletonHTML();
  const n = S.config.named.create;
  const first = !sharedKeys().length && !namedClients().length;
  return `<form class="side-parts" id="client-new" novalidate><section class="block"><div class="field"><label for="client-new-name"><h3>Name</h3></label>
        <input id="client-new-name" class="plain" type="${S.private ? 'password' : 'text'}" value="${esc(n.label)}" placeholder="Such as: Work laptop" maxlength="100" autocomplete="off" aria-describedby="client-new-error"${n.error ? ' aria-invalid="true"' : ''}${busyAttr()}>
        <small class="cfg-error" id="client-new-error" role="alert">${esc(n.error)}</small></div></section>
    <section class="block"><h3>Where does it run?</h3>${whereHTML('named-new-far', n.far)}${farNoteHTML(n.far)}</section>
    <section class="block"><div><button class="btn primary" type="submit" id="client-save-new"${busyAttr()}>Make a key</button></div><p class="note">Next you get the lines to paste into the tool.</p>
      ${first ? '<p class="note">From then on Fusebox only accepts requests with a key. Tools that use it without one stop working.</p>' : ''}${failedHTML('new')}</section></form>`;
}

async function addNamedClient() {
  const n = S.config.named;
  const label = n.create.label.trim();
  n.create.error = namedLabelProblem(label, namedClients());
  if (n.create.error) { clientSidePaint(); return $('#client-new-name')?.focus(); }
  const key = generateClientKey();
  const far = n.create.far;
  let id;
  const make = () => {
    const list = namedClients();
    const problem = namedLabelProblem(label, list);
    if (problem) throw new ClashError([problem]);
    id = namedClientId(label, list.map((x) => x.id));
    return { 'named-clients': [...configClone(list), { id, label, key }] };
  };
  if (!await saveClients(make, 'Saved', 'new', undefined, '')) return;
  // The panel turns into the new client's: its setup, and a line that waits for its first request.
  n.far[id] = far;
  n.shown[id] = true;
  n.create = namedIdle().create;
  n.fresh = { id, state: 'waiting', error: '' };
  if (S.side?.kind !== 'new-client') return;
  showSide({ kind: 'client', id });
  if (S.route === 'clients') history.replaceState(null, '', SIDES.client.hash(id));
}

// ---------------------------------------------------------------- saving

// Saves what `make` gives. It is asked again when someone else saved in the meantime, so it
// always starts from the newest clients, and throws when they changed the same thing. `then`
// runs once it is saved, before the page and the panel are drawn again.
async function saveClients(make, said, part = '', then = () => {}, about = panelId()) {
  const c = S.config;
  const n = c.named;
  if (c.busy) return false;
  if (rawDirty()) { n.failed = { part, id: about, lines: ['You changed the settings file and didn’t save it yet. Save or undo that first, under Settings.'] }; clientsPaint(); return false; }
  const back = holdFocus();
  failureOver(about);
  n.note = '';
  c.busy = true; clientsPaint();
  let ok = false;
  try {
    const result = await configPatch(make);
    ok = true;
    if (result.rewritten) n.note = 'The layout of config.yaml couldn’t be kept, so its comments are gone. The original is in config.yaml.bak.';
    n.confirm = null;
    then();
    toast(said);
  } catch (e) {
    // What was typed for a client that isn't there any more is said by itself (settleDrafts).
    const typed = e.other && PART_FIELDS[part] && about && !hasDraft(about);
    if (e.other && about && whoOf(about) == null) { if (!typed) n.note = e.lines[0]; } else n.failed = typed ? null : { part, id: about, ...(e.lines ? { lines: e.lines } : e.status === 409 ? { lines: ['The settings are being changed somewhere else as well. Try again.'] } : { text: e.message }) };
    // Their panel was left before the answer came: said in passing, and in it when it is opened again.
    if (n.failed && part === 'new' && S.side?.kind !== 'new-client') toast('The new client was not saved. Open “Add a client” to see why.');
    if (n.failed && about && about !== panelId()) toast(`${namedClient(about) ? namedName(namedClient(about)) : 'A key'} was not saved. Open it to see why.`);
  }
  settleDrafts();
  c.busy = false; clientsPaint(); back();
  if (!ok) ($('#side-body .lost') || $('#side-body [data-failed]'))?.scrollIntoView({ block: 'nearest' });
  if (ok) { refreshAccounts(); loadClientUsage(true); }
  return ok;
}

// The clients with one changed: `undefined` takes a field out. Fields the dashboard doesn't
// know (now or later) stay as they are. `who` is the key it had on screen.
function namedEdit(id, change, who) {
  mustBe(id, who);
  return { 'named-clients': namedClients().map((x) => {
    const copy = configClone(x);
    if (x.id !== id) return copy;
    for (const [key, value] of Object.entries(change)) if (value === undefined) delete copy[key]; else copy[key] = value;
    return copy;
  }) };
}

// The typed fields of a form as values to save; { error, key } when one can't be. Fields
// nobody touched aren't among them: what the page shows of those may be old by now.
function readLimits(form, id) {
  const change = {};
  for (const [key, label, , kind] of LIMITS) {
    const field = form.elements[key];
    if (!field) continue;
    const bad = !!field.validity?.badInput;
    if (!bad && !hasDraft(id, [key])) continue;
    const raw = field.value.trim();
    if (!raw && !bad) { change[key] = undefined; continue; }
    if (kind === 'list') change[key] = raw.split(',').map((p) => p.trim()).filter(Boolean);
    else if (kind === 'map') {
      const map = {};
      for (const pair of raw.split(',').map((p) => p.trim()).filter(Boolean)) {
        const at = pair.indexOf('=');
        const from = at > 0 ? pair.slice(0, at).trim() : '', to = at > 0 ? pair.slice(at + 1).trim() : '';
        if (!from || !to) return { key, error: `${label}: write each one as asked = given, separated by commas.` };
        map[from] = to;
      }
      change[key] = map;
    } else if (kind === 'date') change[key] = raw;
    else if (kind === 'limits' || kind === 'boost') {
      // HiBox: each line is read as the config would read it; the one that can't be is named.
      const lines = kind === 'boost' ? [raw] : raw.toLowerCase() === 'none' ? [] : raw.split('\n').map((l) => l.trim()).filter(Boolean);
      const read = lines.map(kind === 'boost' ? parseBoost : parseLimitLine);
      const wrong = read.findIndex((line) => typeof line === 'string');
      if (wrong >= 0) return { key, error: `${label}${lines.length > 1 ? `, line ${wrong + 1}` : ''}: ${read[wrong]}.` };
      change[key] = kind === 'boost' ? read[0] : read;
    } else if (kind === 'int0') {
      const num = Number(raw);
      if (bad || !Number.isInteger(num) || num < 0) return { key, error: `${label}: enter a whole number, or leave it empty.` };
      change[key] = num;
    } else {
      const num = Number(raw);
      if (!(num > 0) || (kind === 'int' && !Number.isInteger(num))) return { key, error: `${label}: enter ${kind === 'int' ? 'a whole number' : 'an amount'} above 0, or leave it empty.` };
      change[key] = num;
    }
  }
  return { change };
}

async function saveLimits(form) {
  const n = S.config.named;
  const { id, part } = form.dataset;
  if (!namedClient(id) || S.config.busy) return;
  const { change, key, error } = readLimits(form, id);
  // HiBox: a wrong value opens the part that shows it, so what is wrong is never said out of sight.
  if (error) { n.failed = { part, id, lines: [error] }; if (part === 'limits') lastOpen.add('client|limits'); clientSidePaint(); return $(`#limit-${key}`)?.focus(); }
  const fields = Object.keys(change);
  if (!fields.length) return settledPart(part);
  const who = drawnKey(id);
  const sent = Object.fromEntries(fields.map((f) => [f, draftsOf(id)[f]?.text]));
  const make = () => {
    mustBe(id, who);
    draftClash(id, fields);
    // Without a monthly budget there is nothing for Codex to show.
    return namedEdit(id, 'usd-per-month' in change && !change['usd-per-month'] ? { ...change, 'codex-usage': undefined } : change, who);
  };
  if (!await saveClients(make, 'Saved', part, undefined, id)) return;
  keepNewer(id, sent);
  clientSidePaint();
}

// Drops what was just saved. Anything typed since is a new edit of the saved value.
function keepNewer(id, sent) {
  for (const [f, text] of Object.entries(sent)) {
    const d = draftsOf(id)[f];
    if (d && d.text !== text) { d.base = savedText(id, f); setDraft(id, f, d.text); } else dropDraft(id, [f]);
  }
}

// Nothing is unsaved in a part any more, so what was said about it is over too.
function settledPart(part) {
  const n = S.config.named;
  if (n.failed?.part !== part || n.failed.id !== panelId()) return;
  n.failed = null;
  $(`#side-body [data-failed="${part}"]`)?.remove();
}

async function renameNamedClient(form) {
  const n = S.config.named;
  const { id } = form.dataset;
  if (!namedClient(id) || !hasDraft(id, ['label'])) return settledPart('name');
  const who = drawnKey(id), sent = { label: draftsOf(id).label.text };
  const label = form.elements.label.value.trim();
  const check = () => { const problem = namedLabelProblem(label, namedClients(), id); if (problem) throw new ClashError([problem]); };
  try { check(); } catch (e) { n.failed = { part: 'name', id, lines: e.lines }; clientSidePaint(); return $('#client-label')?.focus(); }
  if (!await saveClients(() => { mustBe(id, who); draftClash(id, ['label']); check(); return namedEdit(id, { label }, who); }, 'Saved', 'name', undefined, id)) return;
  keepNewer(id, sent);
  clientSidePaint();
}

async function nameSharedKey(form) {
  const n = S.config.named;
  const { id } = form.dataset;
  const key = drawnKey(id);
  const label = form.elements.label.value.trim();
  const make = () => {
    const list = namedClients();
    const problem = namedLabelProblem(label, list) || (key == null || !sharedKeys().includes(key) ? 'This key changed in the file. Close this panel and try again.' : '');
    if (problem) throw new ClashError([problem]);
    const client = { id: namedClientId(label, list.map((x) => x.id)), label, key };
    // One save moves the key, so there is no moment it doesn't work.
    return { 'api-keys': sharedKeys().filter((k) => k !== key), 'named-clients': list.some((x) => x.key === key) ? configClone(list) : [...configClone(list), client] };
  };
  try { make(); } catch (e) { n.failed = { part: 'name', id, lines: e.lines }; clientSidePaint(); return $('#client-label')?.focus(); }
  // The draft goes by the key, which has a name after this.
  const draft = draftKey(id);
  await saveClients(make, 'Saved. The key keeps working.', 'name', () => {
    delete clientDrafts[draft];
    const named = namedClients().find((x) => x.key === key);
    if (!named || S.side?.id !== id) return;
    showSide({ kind: 'client', id: named.id });
    if (S.route === 'clients') history.replaceState(null, '', SIDES.client.hash(named.id));
  }, id);
}

// A new key under the same id, so the client keeps its name, limits and history.
async function replaceNamedKey(id) {
  const n = S.config.named;
  const key = generateClientKey();
  if (!namedClient(id) || !n.asked) return;
  const make = () => { sameAsAsked(id); return namedEdit(id, { key }, n.asked.key); };
  if (!await saveClients(make, 'Key replaced', 'key', () => { if (clientDrafts[id]) clientDrafts[id].who = key; }, id)) return;
  n.replaced = id;
  if (!S.private) n.shown[id] = true;
  clientSidePaint();
  $('#side-body [data-toast="Key copied"]')?.focus();
}

async function removeClient(id) {
  const n = S.config.named;
  if (n.asked == null) return;
  const draft = draftKey(id);
  const make = () => {
    sameAsAsked(id);
    return isMap(n.asked) ? { 'named-clients': namedClients().filter((x) => x.id !== id) } : { 'api-keys': sharedKeys().filter((k) => k !== n.asked) };
  };
  if (!await saveClients(make, 'Removed', 'remove', () => { delete clientDrafts[draft]; }, id)) return;
  // The next key without a name takes this one's place in the file, so close this panel.
  if (S.side?.kind === 'client' && S.side.id === id) closeSide();
}

async function toggleNamedCodexUsage(id) {
  const client = namedClient(id);
  if (!client) return;
  const on = !client['codex-usage'];
  const budget = () => Number(namedClient(id)?.['usd-per-month']) > 0;
  if (on && !budget()) return;
  const who = whoOf(id);
  const make = () => {
    mustBe(id, who);
    if (on && !budget()) throw new ClashError(['Its monthly budget was taken off somewhere else.']);
    return namedEdit(id, { 'codex-usage': on || undefined }, who); // off leaves the field out rather than writing false
  };
  if (await saveClients(make, 'Saved', 'switch', undefined, id)) refreshSetups();
}

// ---------------------------------------------------------------- actions

// Shows Activity for one client: today or this month, whichever the amount it is about covers.
function openNamedClientUsage(id, scope = 'month') {
  if (!id) return;
  closeSide({ route: true });
  usageOpenClient(id, scope);
}

function openUsageCollection() {
  usageOpenCollection();
}

function openClientRequests(id) {
  closeSide({ route: true });
  openRequests({ client: id });
}

function namedAction(act, id, button = null) {
  const n = S.config.named;
  const focus = (a) => $(`#side-body [data-config-act="${a}"]`)?.focus();
  const ask = (what, then) => { Object.assign(n, { confirm: what, asked: what ? configClone(namedClient(id) ?? sharedKeyOf(id) ?? null) : null }); failureOver(id); clientSidePaint(); focus(then); };
  if (act === 'named-note-ok') { lostDrafts = []; n.note = ''; return clientsPaint(); }
  if (act === 'named-usage') return openNamedClientUsage(id, button?.dataset?.scope || 'month');
  if (act === 'named-collection') return openUsageCollection();
  if (act === 'named-requests') return openClientRequests(id);
  if (act === 'named-codex-usage') return toggleNamedCodexUsage(id);
  if (act === 'named-new-far' || act === 'named-far') {
    const far = button.dataset.section === 'far';
    if (act === 'named-new-far') n.create.far = far; else n.far[id] = far;
    return clientSidePaint();
  }
  if (act === 'named-undo') {
    const part = button.dataset.section;
    dropDraft(id, PART_FIELDS[part]);
    failureOver(id);
    clientSidePaint(); clientsChanged();
    return $(`#side-body [data-part="${part}"] input`)?.focus();
  }
  if (act === 'named-reveal') { n.shown[id] = !n.shown[id]; return clientSidePaint(); }
  if (act === 'named-replace') return ask('replace', 'named-keep');
  if (act === 'named-remove') return ask('remove', 'named-keep');
  if (act === 'named-keep') return ask(null, n.confirm === 'replace' ? 'named-replace' : 'named-remove');
  if (act === 'named-replace-yes') return replaceNamedKey(id);
  if (act === 'named-remove-yes') return removeClient(id);
  if (act === 'named-record-content') {
    // HiBox: off leaves the setting out of the file rather than writing false.
    const client = namedClient(id);
    const on = !client?.['record-content'];
    const who = whoOf(id);
    return client && saveClients(() => namedEdit(id, { 'record-content': on || undefined }, who), on
      ? 'What this client asks and is answered is now kept. Tell the people who use its key.'
      : 'This client is no longer recorded. What was kept stays until it is deleted or ages out.', 'switch', undefined, id);
  }
  if (act === 'named-trust-identity') {
    const client = namedClient(id);
    const on = !client?.['trust-client-identity'];
    const who = whoOf(id);
    return client && saveClients(() => namedEdit(id, { 'trust-client-identity': on }, who), 'Saved', 'switch', undefined, id);
  }
}

document.addEventListener('submit', (e) => {
  const save = { 'client-new': addNamedClient, 'client-budget': saveLimits, 'client-limits': saveLimits, 'client-name': renameNamedClient, 'client-claim': nameSharedKey }[e.target.id];
  if (!save) return;
  e.preventDefault();
  save(e.target);
});

document.addEventListener('focusout', (e) => {
  if (!e.target.matches?.('[data-client-field]')) return;
  const id = e.target.form?.dataset.id;
  setTimeout(() => { if (S.side?.kind === 'client' && S.side.id === id) followSaved(id); }, 0);
});

// What is typed goes to the state as it is typed, and its form's button lights up.
document.addEventListener('input', (e) => {
  const n = S.config.named;
  // HiBox: finding and ordering draw the list again under the field, which keeps its place.
  if (e.target.id === 'client-find' || e.target.id === 'client-order') {
    n[e.target.id === 'client-find' ? 'find' : 'order'] = e.target.value;
    return paintClientList();
  }
  if (e.target.id === 'client-new-name') {
    n.create.label = e.target.value;
    if (n.create.error) { n.create.error = ''; e.target.removeAttribute('aria-invalid'); $('#client-new-error').textContent = ''; }
  } else if (e.target.matches?.('[data-client-field]')) {
    clientTyped(e.target);
    clientsChanged(); // the mark in the list
  }
});
function clientTyped(el) {
  const { id } = el.form.dataset;
  // What the field said before all this typing, also when that passes the saved value on its way.
  const said = draftsOf(id)[el.name]?.base ?? el.defaultValue;
  setDraft(id, el.name, el.value, said);
  if (!hasDraft(id, [el.name])) el.defaultValue = said;
  markForm(el.form);
}
