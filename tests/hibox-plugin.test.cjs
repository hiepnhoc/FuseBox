// The Claude Code plugin in plugins/hibox and the marketplace file that lists it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const json = (file) => JSON.parse(read(file));
const plugin = json('plugins/hibox/.claude-plugin/plugin.json');
const market = json('.claude-plugin/marketplace.json');
const served = [...read('src/mcp/tools.rs').matchAll(/name: "(hibox_[a-z_]+)"/g)].map((m) => m[1]);

test('the marketplace lists the plugin where it is', () => {
  assert.equal(market.plugins.length, 1);
  const [entry] = market.plugins;
  assert.equal(entry.name, plugin.name);
  assert.ok(entry.source.startsWith('./'));
  assert.ok(fs.existsSync(path.join(root, entry.source, '.claude-plugin/plugin.json')));
});

test('the plugin name is one Claude Code accepts', () => {
  assert.match(plugin.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.doesNotMatch(plugin.name, /^(claude-|anthropic-|anthropics-|cc-plugin-)/);
});

test('the MCP server uses only what the plugin asks the person for', () => {
  const { hibox } = json('plugins/hibox/.mcp.json').mcpServers;
  assert.equal(hibox.type, 'http');
  assert.equal(hibox.url, '${user_config.url}/mcp');
  assert.equal(hibox.headers.Authorization, 'Bearer ${user_config.key}');
  const asked = [...JSON.stringify(hibox).matchAll(/\$\{user_config\.([a-z_]+)\}/g)].map((m) => m[1]);
  for (const key of asked) assert.ok(plugin.userConfig[key], key);
  for (const [key, option] of Object.entries(plugin.userConfig)) {
    assert.ok(option.type && option.title && option.description, key);
    assert.ok(asked.includes(key), `${key} is asked for and never used`);
  }
});

test('the key is kept as a secret, and no file holds one', () => {
  assert.equal(plugin.userConfig.key.sensitive, true);
  assert.equal(plugin.userConfig.key.default, undefined);
  for (const file of ['plugins/hibox/.mcp.json', 'plugins/hibox/.claude-plugin/plugin.json', 'plugins/hibox/skills/hibox/SKILL.md', 'plugins/hibox/commands/status.md']) {
    assert.doesNotMatch(read(file), /fbx_[A-Za-z0-9]{8,}|Bearer [A-Za-z0-9_-]{16,}/, file);
  }
});

test('the skill and the command name only tools the server has', () => {
  assert.ok(served.length >= 5);
  for (const file of ['plugins/hibox/skills/hibox/SKILL.md', 'plugins/hibox/commands/status.md']) {
    // "hibox_*" names them all and is no tool itself.
    const named = new Set(read(file).replace(/hibox_\*/g, '').match(/hibox_[a-z_]+/g));
    assert.ok(named.size > 0, file);
    for (const name of named) assert.ok(served.includes(name), `${file}: ${name}`);
  }
});

test('the skill says when to use it, within what Claude Code reads', () => {
  const skill = read('plugins/hibox/skills/hibox/SKILL.md').replace(/\r\n/g, '\n');
  const [, front] = skill.match(/^---\n([\s\S]*?)\n---\n/);
  assert.match(front, /^name: hibox$/m);
  const [, description] = front.match(/^description: (.+)$/m);
  assert.ok(description.length > 40 && description.length <= 1536);
});

test('the dashboard installs from the repository the plugin names', () => {
  const [, source] = read('ui/clients.js').match(/const MCP_PLUGIN_SOURCE = '([^']+)';/);
  assert.equal(`https://github.com/${source.split('#')[0]}`, plugin.repository);
});

test('the page the plugin points to exists', () => {
  const [, file] = plugin.homepage.match(/\/blob\/[^/]+\/(.+)$/);
  assert.ok(fs.existsSync(path.join(root, file)), file);
});
