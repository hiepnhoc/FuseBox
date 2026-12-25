const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// The model picker of the "Add an API key" form: the server's list becomes chips,
// clicking one adds or removes it in the Models field, and aliases are kept.
const app = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8');
function piece(start) {
  const at = app.indexOf(start);
  assert.ok(at >= 0, `app.js no longer has ${start}`);
  const end = start.startsWith('function') ? app.indexOf('\n}\n', at) + 2 : app.indexOf('\n', at);
  return app.slice(at, end);
}

function load(models, list) {
  const input = { value: models };
  const chips = [];
  const context = {
    S: { keyModels: { status: 'done', list, host: 'api.example', filter: '' } },
    $: (sel) => (sel.includes('name="models"') ? input : null),
    $$: () => chips,
    input, chips,
  };
  vm.createContext(context);
  const code = [piece('const esc = (v) =>'), piece('const PICK_ALL_TITLE ='), piece('function keyModelsHTML() {'),
    piece('function keyModelsShown() {'), piece('function keyModelChipsHTML() {'),
    piece('const keyModelEntries = () =>'), piece('const upstreamOf = (entry) =>'), piece('const pickedKeyModels = () =>'),
    piece('function pickKeyModel(id) {'), piece('function pickAllKeyModels(on) {'), piece('function syncKeyModelChips() {')].join('\n');
  vm.runInContext(code, context);
  return (s) => vm.runInContext(s, context);
}

test('chips mark the models already in the field, upstream names of aliases included', () => {
  const run = load('kimi=moonshotai/kimi-k3, mercury-2', ['mercury-2', 'mercury-3', 'moonshotai/kimi-k3']);
  const html = run('keyModelChipsHTML()');
  assert.match(html, /data-id="mercury-2" aria-pressed="true"/);
  assert.match(html, /data-id="mercury-3" aria-pressed="false"/);
  assert.match(html, /data-id="moonshotai\/kimi-k3" aria-pressed="true"/);
});

test('the filter narrows the chips and says when nothing matches', () => {
  const run = load('', ['mercury-2', 'mercury-3', 'llama3:8b']);
  run('S.keyModels.filter = "MERC"');
  const html = run('keyModelChipsHTML()');
  assert.equal((html.match(/data-act="pick-model"/g) || []).length, 2);
  assert.doesNotMatch(html, /llama3/);
  run('S.keyModels.filter = "zzz"');
  assert.match(run('keyModelChipsHTML()'), /No model matches/);
});

test('picking a chip adds the model, picking it again removes it, aliases survive', () => {
  const run = load('kimi=moonshotai/kimi-k3', ['mercury-2', 'moonshotai/kimi-k3']);
  run('pickKeyModel("mercury-2")');
  assert.equal(run('input.value'), 'kimi=moonshotai/kimi-k3, mercury-2');
  run('pickKeyModel("mercury-2")');
  assert.equal(run('input.value'), 'kimi=moonshotai/kimi-k3');
  run('pickKeyModel("moonshotai/kimi-k3")');
  assert.equal(run('input.value'), '', 'removing by upstream name drops the aliased entry too');
});

test('the list header and loading state render', () => {
  const run = load('', Array.from({ length: 13 }, (_, i) => `m${i}`));
  const html = run('keyModelsHTML()');
  assert.match(html, /api\.example/);
  assert.match(html, /13 models/);
  assert.match(html, /name="key-model-filter"/, 'a filter box appears once the list is long');
  assert.match(html, /data-act="pick-all-models"[^>]*>Add all</);
  assert.match(html, /data-act="pick-no-models"[^>]*>Remove all</);
  run('S.keyModels = { status: "loading" }');
  assert.match(run('keyModelsHTML()'), /Asking the server/);
  run('S.keyModels = null');
  assert.equal(run('keyModelsHTML()'), '');
});

test('Add all puts every listed model in the field once, Remove all takes them out', () => {
  const run = load('kimi=moonshotai/kimi-k3, my-own', ['mercury-2', 'mercury-3', 'moonshotai/kimi-k3']);
  run('pickAllKeyModels(true)');
  assert.equal(run('input.value'), 'kimi=moonshotai/kimi-k3, my-own, mercury-2, mercury-3', 'the aliased one is not added twice');
  run('pickAllKeyModels(true)');
  assert.equal(run('input.value'), 'kimi=moonshotai/kimi-k3, my-own, mercury-2, mercury-3', 'a second click changes nothing');
  run('pickAllKeyModels(false)');
  assert.equal(run('input.value'), 'my-own', 'an entry written by hand that the server does not list stays');
});

test('with a filter, Add all and Remove all act on the models shown only', () => {
  const run = load('llama3:8b', ['mercury-2', 'mercury-3', 'llama3:8b']);
  run('S.keyModels.filter = "merc"');
  run('pickAllKeyModels(true)');
  assert.equal(run('input.value'), 'llama3:8b, mercury-2, mercury-3');
  run('S.keyModels.filter = "mercury-3"');
  run('pickAllKeyModels(false)');
  assert.equal(run('input.value'), 'llama3:8b, mercury-2');
  run('S.keyModels = { status: "loading" }');
  run('pickAllKeyModels(true)');
  assert.equal(run('input.value'), 'llama3:8b, mercury-2', 'nothing to add while the list is loading');
});

// The same picker on an account page, editing a configured key's list.
function loadAcct(M) {
  const context = { S: { modelEdit: M }, ICON: {}, patch: () => {}, detailBodyHTML: () => '' };
  vm.createContext(context);
  const code = [piece('const esc = (v) =>'), piece('const acctModelUniverse = (M) =>'), piece('const PICK_ALL_TITLE ='),
    piece('function acctModelsShown(M) {'), piece('function acctModelChipsHTML(M) {'), piece('function acctModelPickerHTML(M) {'),
    piece('function pickAllAccountModels(on) {'), piece('const acctModelEntries = (M) =>')].join('\n');
  vm.runInContext(code, context);
  return (s) => vm.runInContext(s, context);
}

test('the account picker shows configured models the server dropped, marked, and keeps aliases on save', () => {
  const M = { id: 'x', status: 'done', list: ['mercury-2', 'mercury-3'], picked: ['test', 'mercury-2'], aliases: { 'mercury-2': 'fast' }, host: 'h', filter: '' };
  const run = loadAcct(M);
  const html = run('acctModelChipsHTML(S.modelEdit)');
  assert.match(html, /data-id="test" aria-pressed="true"[^>]*>test<span class="tag">not listed<\/span>/);
  assert.match(html, /data-id="mercury-2" aria-pressed="true"[^>]*><span class="pfx">fast=<\/span>mercury-2/);
  assert.match(html, /data-id="mercury-3" aria-pressed="false"/);
  assert.deepEqual(JSON.parse(JSON.stringify(run('acctModelEntries(S.modelEdit)'))), [{ name: 'test' }, { name: 'mercury-2', alias: 'fast' }]);
  run('S.modelEdit.filter = "fast"');
  assert.equal((run('acctModelChipsHTML(S.modelEdit)').match(/data-act="acct-pick-model"/g) || []).length, 1, 'the filter also matches aliases');
});

test('the account picker adds or removes every model shown, and keeps what the filter hides', () => {
  const M = { id: 'x', status: 'done', list: ['mercury-2', 'mercury-3', 'llama3:8b'], picked: ['test'], aliases: {}, host: 'h', filter: '' };
  const run = loadAcct(M);
  assert.match(run('acctModelPickerHTML(S.modelEdit)'), /data-act="acct-pick-all-models"[^>]*>Add all<.*data-act="acct-pick-no-models"[^>]*>Remove all</s);
  run('pickAllAccountModels(true)');
  assert.deepEqual([...run('S.modelEdit.picked')], ['test', 'mercury-2', 'mercury-3', 'llama3:8b']);
  run('S.modelEdit.filter = "merc"');
  run('pickAllAccountModels(false)');
  assert.deepEqual([...run('S.modelEdit.picked')], ['test', 'llama3:8b'], 'only the two the filter shows are removed');
  run('S.modelEdit.filter = ""');
  run('pickAllAccountModels(false)');
  assert.deepEqual([...run('S.modelEdit.picked')], []);
  assert.match(run('acctModelPickerHTML(S.modelEdit)'), /data-act="acct-save-models"[^>]*disabled/, 'nothing picked, nothing to save');
});
