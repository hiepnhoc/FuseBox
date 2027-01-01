const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// The Processes page, run from its own source: sizes, sorting and filtering, the rows it
// draws for an agent tree and for other programs, and the confirmation before a signal.
const procs = fs.readFileSync(path.join(__dirname, '../ui/procs.js'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
function piece(start) {
  const at = app.indexOf(start);
  assert.ok(at >= 0, `app.js no longer has ${start}`);
  const end = start.startsWith('function') ? app.indexOf('\n}\n', at) + 2 : app.indexOf('\n', at);
  return app.slice(at, end);
}

const SNAPSHOT = {
  available: true, hook_seen: true,
  system: { load1: 7.2, num_cpu: 12, cpu_percent: 37.5, mem_used: 16 * 2 ** 30, mem_total: 18 * 2 ** 30, alerts: null },
  agents: [
    { key: 'claude:10', kind: 'claude', pid: 10, name: 'fusebox', cwd: '/Users/me/github/Fusebox', status: 'busy', tool: 'Bash: cargo build', tool_since: '2026-10-29T03:00:00Z',
      subagents: [{ id: 'a7097ec1', type: 'Explore', since: '2026-10-29T03:00:30Z', tool: 'Grep' }], tree_cpu: 184, tree_rss: 1.2 * 2 ** 30, started: '2026-10-29T01:00:00Z', pids: [10, 11, 12],
      procs: [{ pid: 11, name: 'zsh', cmd: 'zsh -c cargo build', cpu: 0, rss: 2 ** 20, depth: 0, stopped: false }, { pid: 12, name: 'rustc', cmd: 'rustc --crate-name fusebox', cpu: 180, rss: 2 ** 30, depth: 1, stopped: false }], alerts: ['CPU 184% for 45s'] },
    { key: 'hcodex:20', kind: 'hcodex', pid: 20, name: 'augur', cwd: '/Users/me/augur', status: 'idle', tool: '', subagents: [], tree_cpu: 0.5, tree_rss: 3.2 * 2 ** 30, started: '2026-10-29T02:00:00Z', pids: [20], procs: [], paused: true, alerts: [] },
  ],
  others: [
    { name: 'Arc.app', count: 54, cpu: 32, rss: 4 * 2 ** 30, pids: [100, 101], exe: '/Applications/Arc.app/Contents/MacOS/Arc', system: false },
    { name: 'trustd', count: 3, cpu: 0.1, rss: 10 * 2 ** 20, pids: [7], exe: '/usr/libexec/trustd', system: true },
    { name: 'fusebox', count: 1, cpu: 1, rss: 50 * 2 ** 20, pids: [999], exe: '/x/fusebox', system: true, self: true },
  ],
};

function load() {
  // The heading is Activity's (usage.js); the whole-page tests below draw the real one.
  const context = { S: { private: false, route: 'procs', locked: null }, ICON: { search: '' }, console, activityHeadHTML: (page) => `<h1>Activity</h1><nav data-page="${page}"></nav>` };
  vm.createContext(context);
  const helpers = [piece('const esc = (v) =>'), piece('function fmt(n) {'), piece('const plural = (n, word')].join('\n');
  vm.runInContext(`${helpers}\n${procs}`, context);
  // Values cross back through JSON, so they compare like this realm's own.
  return (code) => {
    const value = vm.runInContext(code, context);
    return value !== null && typeof value === 'object' ? JSON.parse(JSON.stringify(value)) : value;
  };
}

test('sizes, percentages and uptimes read the way top shows them', () => {
  const run = load();
  assert.equal(run('procsBytes(1.5 * 2 ** 30)'), '1.5G');
  assert.equal(run('procsBytes(300 * 2 ** 20)'), '300M');
  assert.equal(run('procsBytes(512 * 1024)'), '512K');
  assert.equal(run('procsPct(184.4)'), '184%');
  assert.equal(run('procsPct(12.6)'), '13%');
  assert.equal(run('procsPct(0.55)'), '0.6%');
  const now = Date.parse('2026-10-29T03:05:00Z');
  assert.equal(run(`procsUp('2026-10-29T03:04:20Z', ${now})`), '40s');
  assert.equal(run(`procsUp('2026-10-29T01:00:00Z', ${now})`), '2h05');
  assert.equal(run(`procsUp('2026-10-27T01:00:00Z', ${now})`), '2d2h');
  assert.equal(run('procsUp(null)'), '');
});

test('agents sort by CPU, RAM or start, and the filter reaches directories and commands', () => {
  const run = load();
  run(`Procs.data = ${JSON.stringify(SNAPSHOT)}`);
  assert.deepEqual(run('procsSorted(Procs.data.agents, "cpu").map((a) => a.key)'), ['claude:10', 'hcodex:20']);
  assert.deepEqual(run('procsSorted(Procs.data.agents, "ram").map((a) => a.key)'), ['hcodex:20', 'claude:10']);
  assert.deepEqual(run('procsSorted(Procs.data.agents, "start").map((a) => a.key)'), ['hcodex:20', 'claude:10']);
  assert.deepEqual(run('procsSorted(Procs.data.agents, "cpu", "augur").map((a) => a.key)'), ['hcodex:20']);
  assert.deepEqual(run('procsSorted(Procs.data.agents, "cpu", "rustc").map((a) => a.key)'), ['claude:10'], 'a child command matches');
  assert.deepEqual(run('procsSorted(Procs.data.agents, "cpu", "zzz")'), []);
});

test('the page shows the machine, each agent tree and the other programs', () => {
  const run = load();
  run(`Procs.data = ${JSON.stringify(SNAPSHOT)}`);
  const html = run('procsHTML()');
  assert.match(html, /<nav data-page="procs">/, 'under Activity’s heading, as its third view');
  assert.match(html, /2 agents · 1 busy · 4 processes in their trees/);
  assert.match(html, /38%<\/b><span>CPU busy/);
  assert.match(html, /16\.0G <span class="meta">\/ 18\.0G<\/span><\/b><span>memory, 89% used/);
  assert.match(html, /fusebox <span class="meta mono">10<\/span>/);
  assert.match(html, /⚠ CPU 184% for 45s/, 'an alert replaces the tool line');
  assert.match(html, /data-act="procs-ask" data-id="claude:10" data-action="kill"/);
  assert.match(html, /data-action="resume"/, 'a paused tree offers Resume');
  assert.match(html, /procs-other system/);
  assert.match(html, /title="Part of macOS">system/, 'OS daemons have no buttons');
  assert.doesNotMatch(html, /data-id="other:trustd"/);
  assert.match(html, />this server</, 'Fusebox itself is named, with no buttons');
  assert.doesNotMatch(html, /data-id="other:fusebox"/);
  assert.match(html, /data-id="other:Arc.app" data-action="term"/);
  assert.doesNotMatch(html, /rustc --crate-name/, 'children are folded by default');
  run('Procs.open.add("claude:10")');
  const open = run('procsAgentsHTML()');
  assert.match(open, /└ rustc --crate-name fusebox/);
  assert.match(open, /◆ Explore <span class="meta mono">a7097ec1/);
  assert.match(open, /data-id="claude:10\/12" data-action="kill" data-pids="12"/, 'one child can be killed alone');
});

test('privacy hides names, directories and paths', () => {
  const run = load();
  run(`Procs.data = ${JSON.stringify(SNAPSHOT)}; S.private = true`);
  const html = run('procsHTML()');
  assert.doesNotMatch(html, /github\/Fusebox/);
  assert.doesNotMatch(html, /Applications\/Arc/);
  assert.match(html, /••••••/);
});

test('a signal needs a confirmation that names the tree and how many processes', () => {
  const run = load();
  run(`Procs.data = ${JSON.stringify(SNAPSHOT)}`);
  run('procsAsk({ dataset: { id: "claude:10", action: "kill", label: "fusebox" } })');
  assert.deepEqual(run('Procs.confirm'), { key: 'claude:10', action: 'kill', pids: [10, 11, 12], label: 'fusebox' });
  const html = run('procsAgentsHTML()');
  assert.match(html, /Kill \(SIGKILL\) fusebox · 3 processes · ends every process/);
  assert.match(html, /data-act="procs-do"/);
  assert.match(html, /data-act="procs-cancel"/);
  run('procsAsk({ dataset: { id: "other:Arc.app", action: "term", label: "Arc.app" } })');
  assert.deepEqual(run('Procs.confirm.pids'), [100, 101]);
  run('procsAsk({ dataset: { id: "claude:10/12", action: "term", label: "rustc", pids: "12" } })');
  assert.deepEqual(run('Procs.confirm.pids'), [12]);
});

test('when the table cannot be read the page says why', () => {
  const run = load();
  run('Procs.data = { available: false, error: "The process table is only read on macOS." }');
  const html = run('procsHTML()');
  assert.match(html, /The process table is only read on macOS\./);
  assert.match(html, /The process table could not be read\./);
  assert.doesNotMatch(html, /Other programs/);
});

// ---------------------------------------------------------------- the page in the dashboard
//
// The whole dashboard (tests/support/dashboard.cjs) opened at Processes: where it is found,
// what a person sees there, and what pressing a button sends.

const { open, fail } = require('./support/dashboard.cjs');
const table = () => JSON.parse(JSON.stringify(SNAPSHOT));
const current = (page, selector) => page.all(selector).filter((a) => a.getAttribute('aria-current') === 'page').map((a) => page.text(a));

test('Processes is the third view of Activity, at its own address, and the old one still opens it', async () => {
  const page = await open('#/processes', { server: { 'GET /procs': table() } });
  assert.equal(page.S.route, 'procs');
  assert.equal(page.text('#view h1'), 'Activity');
  assert.deepEqual(current(page, '.tabs a'), ['Activity'], 'the rail marks Activity');
  assert.deepEqual(page.all('#view .activity-head nav a').map((a) => [a.getAttribute('href'), page.text(a)]), [['#/activity', 'Cost and speed'], ['#/requests', 'Requests'], ['#/processes', 'Processes']]);
  assert.deepEqual(current(page, '#view .activity-head nav a'), ['Processes']);
  assert.match(page.text('#procs-count'), /2 agents · 1 busy · 4 processes in their trees/);
  assert.match(page.text('#procs-agents'), /fusebox 10/);
  assert.match(page.text('#procs-others'), /Arc\.app/);

  await page.go('#/requests');
  assert.ok(page.has('#view .activity-head nav a[href="#/processes"]'), 'the other views of Activity lead to it');
  await page.go('#/procs');
  assert.equal(page.S.route, 'procs', 'the address from before');
  assert.ok(page.has('#procs-agents .procs-row'));
});

test('the search lists Processes with the pages and opens it', async () => {
  const page = await open('#/home', { server: { 'GET /procs': table() } });
  const pages = () => page.run('paletteItems("")').filter((x) => x.group === 'Pages').map((x) => x.label);
  assert.ok(pages().includes('Activity: processes'));
  for (const word of ['processes', 'procs', 'cpu']) assert.ok(page.run(`paletteItems(${JSON.stringify(word)})`).some((x) => x.kind === 'page' && x.ref === 'procs'), word);
  await page.click('[data-act="palette"]');
  await page.type('#pal-q', 'processes');
  await page.key('Enter');
  assert.equal(page.hash(), '#/processes');
  assert.equal(page.S.route, 'procs');
});

test('the table is read again every few seconds, only while the page shows', async () => {
  const page = await open('#/processes', { server: { 'GET /procs': table() } });
  const reads = () => page.calls.filter((c) => c.path.startsWith('/procs')).length;
  const first = reads();
  assert.ok(first >= 1);
  assert.match(page.calls.find((c) => c.path.startsWith('/procs')).path, /^\/procs\?others=12$/);
  const busier = table();
  busier.agents.push({ key: 'kiro:30', kind: 'kiro', pid: 30, name: 'notes', cwd: '/Users/me/notes', status: 'busy', tool: '', subagents: [], tree_cpu: 3, tree_rss: 2 ** 20, started: '2026-10-29T02:30:00Z', pids: [30], procs: [], alerts: [] });
  page.answers['GET /procs'] = busier;
  await page.advance(3000);
  assert.equal(reads(), first + 1);
  assert.match(page.text('#procs-count'), /3 agents · 2 busy/);
  await page.go('#/home');
  const away = reads();
  await page.advance(9000);
  assert.equal(reads(), away, 'nothing is read from another page');
});

test('sorting, finding and unfolding a tree', async () => {
  const page = await open('#/processes', { server: { 'GET /procs': table() } });
  const names = () => page.all('#procs-agents .procs-row .procs-name').map((el) => page.text(el).split(' ')[0]);
  const pressed = () => page.all('#procs-sorts button').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => page.text(b));
  assert.deepEqual(names(), ['fusebox', 'augur']);
  assert.deepEqual(pressed(), ['CPU']);
  await page.click('#procs-sorts [data-id="ram"]');
  assert.deepEqual(names(), ['augur', 'fusebox']);
  assert.deepEqual(pressed(), ['RAM'], 'the button shows what the list is sorted by');

  await page.type('#procs-filter', 'rustc');
  assert.deepEqual(names(), ['fusebox'], 'a child process’s command finds its tree');
  await page.type('#procs-filter', 'zzz');
  assert.match(page.text('#procs-agents'), /Nothing matches\./);
  await page.type('#procs-filter', '');

  assert.doesNotMatch(page.text('#procs-agents'), /rustc --crate-name/);
  const fold = page.find('.procs-row[data-key="claude:10"] [data-act="procs-fold"]');
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  await page.click(fold);
  assert.match(page.text('#procs-agents'), /└ rustc --crate-name fusebox/);
  assert.match(page.text('#procs-agents'), /◆ Explore a7097ec1/);
  assert.equal(page.find('.procs-row[data-key="claude:10"] [data-act="procs-fold"]').getAttribute('aria-expanded'), 'true');
});

test('a signal is sent only after the confirmation, to every process of the tree', async () => {
  const page = await open('#/processes', { server: { 'GET /procs': table(), 'POST /procs/signal': (body) => ({ sent: body.pids.length }) } });
  page.sent();
  await page.click('.procs-row[data-key="claude:10"] [data-action="kill"]');
  assert.deepEqual(page.sent(), [], 'asking sends nothing');
  assert.match(page.text('.procs-row[data-key="claude:10"] .procs-confirm'), /Kill \(SIGKILL\) fusebox · 3 processes · ends every process in the tree at once/);
  await page.click('[data-act="procs-cancel"]');
  assert.deepEqual(page.sent(), []);
  assert.equal(page.has('.procs-confirm'), false, 'Keep takes the question away');

  await page.click('.procs-row[data-key="claude:10"] [data-action="kill"]');
  await page.click('[data-act="procs-do"]');
  assert.deepEqual(page.sent().map((c) => [c.method, c.path, c.body]), [['POST', '/procs/signal', { action: 'kill', pids: [10, 11, 12] }]]);
  assert.match(page.text('#procs-msg'), /Kill \(SIGKILL\) sent to fusebox: 3 processes\./);
  assert.equal(page.toast(), 'Kill: fusebox');
  const before = page.calls.filter((c) => c.path.startsWith('/procs?')).length;
  await page.advance(400);
  assert.equal(page.calls.filter((c) => c.path.startsWith('/procs?')).length, before + 1, 'the table is read again once the signal has landed');
  await page.click('[data-act="procs-dismiss"]');
  assert.equal(page.text('#procs-msg'), '');

  // A paused tree is resumed; one child can be ended alone; another program's processes go together.
  await page.click('.procs-row[data-key="hcodex:20"] [data-action="resume"]');
  await page.click('[data-act="procs-do"]');
  await page.click('.procs-row[data-key="claude:10"] [data-act="procs-fold"]');
  await page.click('[data-id="claude:10/12"][data-action="term"]');
  await page.click('[data-act="procs-do"]');
  await page.click('[data-id="other:Arc.app"][data-action="pause"]');
  await page.click('[data-act="procs-do"]');
  assert.deepEqual(page.sent().map((c) => c.body), [{ action: 'resume', pids: [20] }, { action: 'term', pids: [12] }, { action: 'pause', pids: [100, 101] }]);
  assert.equal(page.has('[data-id="other:trustd"]'), false, 'a part of the system has no buttons');
  assert.equal(page.has('[data-id="other:fusebox"]'), false, 'nor has Fusebox itself');
});

test('a signal that is refused says why, and the tree keeps its buttons', async () => {
  const page = await open('#/processes', { server: { 'GET /procs': table(), 'POST /procs/signal': () => { throw fail(400, 'pid 10 is not yours to signal'); } } });
  await page.click('.procs-row[data-key="claude:10"] [data-action="term"]');
  await page.click('[data-act="procs-do"]');
  assert.match(page.text('#procs-msg'), /End \(SIGTERM\) fusebox failed: pid 10 is not yours to signal/);
  assert.ok(page.has('.procs-row[data-key="claude:10"] [data-action="term"]'));
  assert.equal(page.find('.procs-row[data-key="claude:10"] [data-action="term"]').disabled, false);
});

test('where the process table cannot be read the page says why; hidden names hide directories', async () => {
  const page = await open('#/processes');
  assert.match(page.text('#procs-count'), /The process table could not be read\./);
  assert.match(page.text('#procs-sys'), /No process data The process table is only read on macOS\./);
  assert.equal(page.has('.procs-table'), false);

  const shown = await open('#/processes', { server: { 'GET /procs': table() } });
  assert.match(shown.text('#view'), /\/Users\/me\/github\/Fusebox/);
  await shown.click('.rail-tools [data-act="privacy"]');
  assert.doesNotMatch(shown.text('#view'), /github\/Fusebox|Applications\/Arc/);
  assert.match(shown.text('#procs-agents'), /••••••/);
  assert.equal(shown.hash(), '#/processes');
});
