// A setup's MCP block: how each tool adds this proxy's own tools.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
function piece(start) {
  const at = source.indexOf(start);
  assert.ok(at >= 0, start);
  const end = start.startsWith('function') ? source.indexOf('\n}\n', at) + 2 : source.indexOf(';\n', at) + 1;
  assert.ok(end > at, `app.js no longer ends ${start}`);
  return source.slice(at, end);
}
const KEY = 'fbx_laptop_key';
const ORIGIN = 'https://hibox.test';
function load({ keyed = true, hidden = false, values = null, open = true, tool = 'claude' } = {}) {
  const context = { S: { overview: { client_keys: [], named_clients: keyed ? 1 : 0 }, private: hidden, config: { values }, snippet: tool, mcpOpen: open },
    location: { origin: ORIGIN }, ICON: { copy: '' }, btoa };
  vm.createContext(context);
  vm.runInContext([piece('const esc ='), piece('const HIDDEN ='), piece('const secret ='), piece('const MCP_PLUGIN_SOURCE ='), piece('const MCP_KEY_ENV ='),
    piece('function mcpSnippet('), piece('function setupMcpHTML(')].join('\n'), context);
  const run = (code) => vm.runInContext(code, context);
  return { run, state: context.S, mcp: (kind, key = KEY) => run(`mcpSnippet(${JSON.stringify(kind)}, ${JSON.stringify(key)})`) };
}
const TOOLS = ['claude', 'codex', 'opencode', 'gemini', 'cursor', 'cline', 'zed', 'curl'];

test('every tool with an MCP client gets the endpoint of this address', () => {
  const page = load();
  for (const kind of TOOLS) assert.ok(page.mcp(kind).text.includes(`${ORIGIN}/mcp`), kind);
  for (const kind of ['sdk', 'aider', 'continue']) assert.equal(page.mcp(kind), null, kind);
});

test('a tool that reads a variable is given its name and never the key', () => {
  const page = load();
  const header = { opencode: 'Bearer {env:HIBOX_KEY}', gemini: 'Bearer $HIBOX_KEY', cursor: 'Bearer ${env:HIBOX_KEY}', cline: 'Bearer ${env:HIBOX_KEY}' };
  for (const [kind, value] of Object.entries(header)) {
    const sn = page.mcp(kind);
    assert.ok(!sn.text.includes(KEY), kind);
    assert.ok(sn.text.includes(JSON.stringify(value)), kind);
    assert.match(sn.note, /Set HIBOX_KEY to this client’s key first\./, kind);
  }
  const codex = page.mcp('codex');
  assert.equal(codex.text, `codex mcp add hibox --url ${ORIGIN}/mcp --bearer-token-env-var FUSEBOX_KEY\n`);
  assert.ok(!codex.text.includes(KEY));
});

test('each file has the shape its tool reads', () => {
  const page = load();
  assert.deepEqual(JSON.parse(page.mcp('opencode').text).mcp.servers.hibox,
    { type: 'remote', url: `${ORIGIN}/mcp`, oauth: false, headers: { Authorization: 'Bearer {env:HIBOX_KEY}' } });
  assert.equal(JSON.parse(page.mcp('gemini').text).mcpServers.hibox.httpUrl, `${ORIGIN}/mcp`);
  assert.equal(JSON.parse(page.mcp('cline').text).mcpServers.hibox.type, 'streamableHttp');
  assert.match(page.mcp('cline').note, /"streamable-http"/);
  assert.equal(JSON.parse(page.mcp('cursor').text).mcpServers.hibox.url, `${ORIGIN}/mcp`);
  assert.deepEqual(JSON.parse(page.mcp('zed').text).context_servers.hibox, { url: `${ORIGIN}/mcp`, headers: { Authorization: `Bearer ${KEY}` } });
  assert.match(page.mcp('zed').note, /this file holds the key/);
});

test('Claude Code gets the plugin in one line, and the plain command beside it', () => {
  const sn = load().mcp('claude');
  const lines = sn.text.split('\n').filter((l) => l.startsWith('claude '));
  assert.equal(lines[0], `claude plugin install hibox --marketplace 'hiepnhoc/FuseBox#kiro' --config url=${ORIGIN} --config key=${KEY}`);
  assert.equal(lines[1], `claude mcp add --transport http --scope user hibox ${ORIGIN}/mcp --header 'Authorization: Bearer ${KEY}'`);
  assert.equal(sn.filename, null);
});

test('the Cursor link installs the same server and holds no key', () => {
  const sn = load().mcp('cursor');
  const link = new URL(sn.link.href);
  assert.equal(link.protocol, 'cursor:');
  assert.equal(link.searchParams.get('name'), 'hibox');
  const server = JSON.parse(atob(link.searchParams.get('config')));
  assert.deepEqual(server, JSON.parse(sn.text).mcpServers.hibox);
  assert.ok(!sn.link.href.includes(KEY) && !atob(link.searchParams.get('config')).includes(KEY));
});

test('with no key required the header is left out', () => {
  const page = load({ keyed: false });
  for (const kind of ['opencode', 'gemini', 'cursor', 'cline']) {
    const sn = page.mcp(kind, null);
    assert.ok(!sn.text.includes('Authorization'), kind);
    assert.doesNotMatch(sn.note, /HIBOX_KEY/, kind);
  }
  assert.equal(page.mcp('codex', null).text, `codex mcp add hibox --url ${ORIGIN}/mcp\n`);
  assert.doesNotMatch(page.mcp('curl', null).text, /Authorization/);
  assert.match(page.mcp('claude', null).text, /claude mcp add --transport http --scope user hibox https:\/\/hibox\.test\/mcp\n/);
});

test('the hand call names a tool the server has', () => {
  const sn = load().mcp('curl');
  const body = JSON.parse(sn.text.match(/-d '(.*)'\n/)[1]);
  assert.deepEqual(body, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hibox_status' } });
  const tools = fs.readFileSync(path.join(__dirname, '../src/mcp/tools.rs'), 'utf8');
  for (const name of ['hibox_status', ...sn.note.match(/hibox_[a-z_]+/g)]) assert.ok(tools.includes(`name: "${name}"`), name);
});

test('the block stays closed until asked for, and tools without MCP have none', () => {
  const closed = load({ open: false }).run(`setupMcpHTML(${JSON.stringify(KEY)})`);
  assert.match(closed, /data-act="setup-mcp" aria-expanded="false"/);
  assert.doesNotMatch(closed, /<pre/);
  const open = load().run(`setupMcpHTML(${JSON.stringify(KEY)})`);
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /<pre class="code">/);
  assert.equal(load({ tool: 'sdk' }).run('setupMcpHTML(null)'), '');
});

test('privacy hides the key on the page and leaves it in what is copied', () => {
  const html = load({ hidden: true, tool: 'zed' }).run(`setupMcpHTML(${JSON.stringify(KEY)})`);
  const [, shown] = html.match(/<pre class="code">([\s\S]*?)<\/pre>/);
  assert.ok(!shown.includes(KEY));
  assert.ok(html.includes(`data-text="`) && html.includes(KEY));
});

test('it says when the endpoint is off, once the settings are known', () => {
  const html = (values) => load({ values }).run(`setupMcpHTML(${JSON.stringify(KEY)})`);
  assert.doesNotMatch(html(null), /MCP endpoint is off/);
  assert.match(html({}), /MCP endpoint is off here\. Set mcp: \{ enabled: true \}/);
  assert.match(html({}), /href="#\/config\/yaml"/);
  assert.doesNotMatch(html({ mcp: { enabled: true } }), /MCP endpoint is off/);
});

test('Cursor offers its link as a button and a file to download', () => {
  const html = load({ tool: 'cursor' }).run(`setupMcpHTML(${JSON.stringify(KEY)})`);
  assert.match(html, /<a class="btn sm" href="cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=hibox&amp;config=[^"]+">Add to Cursor<\/a>/);
  assert.match(html, /data-act="download-setup" data-filename="mcp\.json"/);
});
