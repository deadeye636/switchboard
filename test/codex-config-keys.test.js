// #925 — Codex 0.175+ takes only its legacy keys through `-c` and refuses to start on any other.
//
// Three layers: the lookup against the generated table (`src/backends/codex/config-keys.js`), the offline guard that
// every `-c` key this app sends is in that table (the live half is `npm run codex:help-check`), and the notes the
// settings forms show for a user's own overrides.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const codex = require('../src/backends/codex');
const keys = require('../src/backends/codex/config-keys');
const { parseTable } = require('../scripts/codex-legacy-fields');
const { sentConfigEntries } = require('../scripts/check-codex-help');

test('the lookup walks the key one segment at a time, as Codex does', () => {
  assert.equal(keys.legacyPath('model_reasoning_effort'), 'model_reasoning_effort');
  assert.equal(keys.legacyPath('mcp_servers.anything.command'), 'mcp_servers.*.command', '`*` matches a map key');
  assert.equal(keys.legacyPath('mcp_servers.x.env_http_headers.X-Any'), 'mcp_servers.*.env_http_headers.*');
  assert.equal(keys.legacyPath('use_legacy_landlock'), 'features.use_legacy_landlock', 'the alias Codex rewrites first');
  assert.equal(keys.legacyPath('not_a_real_key'), null);
  assert.equal(keys.legacyPath('mcp_servers.x.not_a_field'), null, 'a nested unknown field is refused too (measured on 0.179.0)');
});

test('a `**` parent holds an opaque value: nothing below it is checked', () => {
  const table = require('../src/backends/codex/legacy-config-fields.json');
  const opaque = Object.keys(table.fields).find((k) => table.fields[k] === '**' && !k.includes('*'));
  assert.ok(opaque, 'the table has an opaque path without a wildcard to test with');
  assert.equal(keys.legacyPath(`${opaque}.whatever.below`), opaque);
});

test('every -c key this app sends is one Codex 0.175+ still takes', () => {
  const sent = sentConfigEntries();
  assert.ok(sent.has('model_reasoning_effort'), 'the derivation sees the effort');
  assert.ok([...sent.keys()].some((k) => k.startsWith('mcp_servers.')), 'the derivation sees the MCP rows');
  for (const key of sent.keys()) {
    assert.notEqual(keys.legacyPath(key), null, `${key} is not in the legacy table (${keys.TABLE_REF}); Codex 0.175+ refuses it`);
  }
});

test('the user\'s overrides: a refused key gets a note, an accepted one none, and the split is buildLaunch\'s', () => {
  assert.deepEqual(codex.optionNotes('configOverrides', ''), []);
  assert.deepEqual(codex.optionNotes('configOverrides', 'plan_mode_reasoning_effort=high, model_verbosity="low"'), []);
  const notes = codex.optionNotes('configOverrides', 'model_verbosity="low", not_a_real_key=1, broken-entry');
  assert.equal(notes.length, 1, 'one refused key, and an entry without `=` is Codex\'s own syntax error, not ours to word');
  assert.match(notes[0], /"not_a_real_key"/);
  assert.match(notes[0], /config\.toml/);
  assert.deepEqual(codex.optionNotes('model', 'not_a_real_key=1'), [], 'only the field that declares notesOnValue is judged');
  assert.equal(codex.configFields.find((f) => f.id === 'configOverrides').notesOnValue, true);
});

test('the overrides still reach the argv unchanged: a note never drops an entry', () => {
  const { args } = codex.buildLaunch({ cwd: '/project', options: { configOverrides: 'not_a_real_key=1' } });
  const i = args.indexOf('not_a_real_key=1');
  assert.ok(i > 0 && args[i - 1] === '-c');
});

test('the table generator reads upstream\'s match arms, comments and concat! included, and refuses what it does not know', () => {
  const rust = [
    'pub(super) fn fields(path: &str) -> &\'static str {',
    '    match path {',
    '        "" => concat!(',
    '            "alpha beta',
    '            gamma",',
    '        ),',
    '        // a comment between arms',
    '        "alpha" | "beta" => "*",',
    '        "alpha.*" => "x y",',
    '        _ => "",',
    '    }',
    '}',
  ].join('\n');
  assert.deepEqual(parseTable(rust), { '': 'alpha beta gamma', alpha: '*', beta: '*', 'alpha.*': 'x y' });
  assert.throws(() => parseTable(rust.replace('"alpha.*" => "x y",', 'some_fn() => "x",')), /unrecognised/);
});
