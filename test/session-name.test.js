'use strict';
// #961: a name given in the app and a title given in the CLI, the last one given wins. The rule on its own, then over the real stores, sink
// and parsers, where every read of a transcript brings its title along again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { nameAfterRead, nameAfterRename, UNKNOWN } = require('../src/db/session-name');
const { machine, meta, turns, storeIndexer, uuid, said, find, j } = require('./helpers/search-machine');
const { migrations, runMigrations, SCHEMA_VERSION } = require('../src/db/migrations');
const { applySchema } = require('../src/db/schema');
const { stripComments } = require('./helpers/strip-comments');

const ID = uuid(1);
const title = (t) => j({ type: 'custom-title', customTitle: t, sessionId: ID });
const named = () => { const m = meta.getMeta(ID); return m && m.name; };
/** What the app does with a rename (`rename-session` in main.js). */
const rename = (name) => { const now = nameAfterRename(meta.getMeta(ID), name); meta.setName(ID, now); return now; };

test('the rule: only a title that is new counts, and a name of unknown origin is kept once', () => {
  const read = nameAfterRead;
  assert.deepEqual(read(null, 'A'), { name: 'A', cliTitle: 'A' });
  assert.deepEqual(read({ name: 'mine', cliTitle: null }, 'A'), { name: 'A', cliTitle: 'A' }, 'the first title comes after the rename');
  assert.equal(read({ name: 'mine', cliTitle: 'A' }, 'A'), null);
  assert.deepEqual(read({ name: 'mine', cliTitle: 'A' }, 'B'), { name: 'B', cliTitle: 'B' });
  assert.deepEqual(read({ name: null, cliTitle: 'A' }, 'A'), { name: 'A', cliTitle: 'A' });
  assert.deepEqual(read({ name: 'mine', cliTitle: UNKNOWN }, 'A'), { name: 'mine', cliTitle: 'A' });
  assert.deepEqual(read({ name: 'mine', cliTitle: UNKNOWN }, null), { name: 'mine', cliTitle: null });
  for (const m of [null, { name: 'mine', cliTitle: null }, { name: 'mine', cliTitle: 'A' }]) assert.equal(read(m, null), null);
  assert.deepEqual([nameAfterRename(null, 'x'), nameAfterRename({ cliTitle: 'A' }, null), nameAfterRename({ cliTitle: UNKNOWN }, ''), nameAfterRename(null, null)], ['x', 'A', null, null]);
});

test('claude: a rename in the app survives an append, a sweep, a rebuild and a restart, in the list and in the search', async () => {
  const m = machine();
  const file = m.write(ID, [said(m.cwd, 'user', 'question'), title('quagga')]);
  await m.sweep();
  assert.equal(named(), 'quagga');
  assert.equal(rename('okapi'), 'okapi');
  turns.updateTurnTitle(ID, 'okapi question');
  const kept = (why) => assert.deepEqual([named(), find('okapi'), find('quagga')], ['okapi', [ID], []], why);
  await m.append(file, said(m.cwd, 'assistant', 'more'));
  kept('append');
  await m.append(file, title('quagga'));
  kept('Claude writes its title again');
  await m.sweep({ force: true });
  kept('rebuild');
  m.launch();
  await storeIndexer.populateCacheViaWorker({ incremental: false });
  await m.sweep();
  kept('restart');
});

test('claude: a title given in the CLI after that arrives, and without a name of its own a session takes the CLI\'s back', async () => {
  const m = machine();
  const file = m.write(ID, [said(m.cwd, 'user', 'question')]);
  await m.sweep();
  rename('okapi');
  await m.append(file, title('quagga'));
  assert.deepEqual([named(), find('quagga'), find('okapi')], ['quagga', [ID], []], 'the search has it with the same read');
  rename('okapi');
  await m.append(file, title('tapir'));
  assert.equal(named(), 'tapir');
  rename('okapi');
  assert.equal(rename(null), 'tapir');
  await m.append(file, said(m.cwd, 'assistant', 'more'));
  assert.equal(named(), 'tapir');
});

test('pi: the name of the session in its transcript follows the same rule', async () => {
  const m = machine({ enabled: { pi: true } });
  const file = path.join(m.root, 'pi', 'p', `2026-01-01T10-00-00-000Z_${ID}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = '2026-01-01T10:00:00.000Z';
  const write = (...names) => {
    const lines = [{ type: 'session', version: 3, id: ID, timestamp: at, cwd: m.cwd }, { type: 'message', id: 'a', parentId: null, timestamp: at, message: { role: 'user', content: [{ type: 'text', text: 'question' }] } }];
    names.forEach((name, i) => lines.push({ type: 'session_info', id: `n${i}`, parentId: i ? `n${i - 1}` : 'a', timestamp: at, name }));
    fs.writeFileSync(file, lines.map((l) => `${j(l)}\n`).join(''));
  };
  write('quagga');
  await m.sweep();
  assert.equal(named(), 'quagga');
  rename('okapi');
  write('quagga', 'quagga');
  await m.sweep();
  assert.equal(named(), 'okapi', 'Pi writes the name of its launch option at every start');
  write('quagga', 'quagga', 'tapir');
  await m.sweep();
  assert.equal(named(), 'tapir');
});

test('pi: going back to an earlier point brings no earlier name back', () => {
  const file = path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pi-name-')), `2026-01-01T10-00-00-000Z_${ID}.jsonl`);
  const at = '2026-01-01T10:00:00.000Z';
  const say = (id, parentId, role) => ({ type: 'message', id, parentId, timestamp: at, message: { role, content: [{ type: 'text', text: id }] } });
  const name = (id, parentId, value) => ({ type: 'session_info', id, parentId, timestamp: at, name: value });
  const titleOf = (lines) => {
    fs.writeFileSync(file, [{ type: 'session', version: 3, id: ID, timestamp: at, cwd: '/x' }, ...lines].map((l) => `${j(l)}\n`).join(''));
    return require('../src/backends/pi/parser').parseSession({ kind: 'file', path: file }).customTitle;
  };
  const tree = [say('u1', null, 'user'), name('n1', 'u1', 'old'), say('a1', 'n1', 'assistant'), name('n2', 'a1', 'new'), say('u2', 'n2', 'user')];
  try {
    assert.equal(titleOf(tree), 'new');
    assert.equal(titleOf([...tree, say('u3', 'a1', 'user')]), 'new', 'a branch from before the second name');
    assert.equal(titleOf([...tree, name('n3', 'u2', '')]), null, 'an empty name clears it, as in Pi');
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

test('the update: names that are stored keep their text, whoever gave them, and later titles count again', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const own = migrations.findIndex((fn) => /cliTitle/.test(fn.toString()));
  const all = migrations.slice();
  try {
    migrations.length = own;   // the version before
    runMigrations(db);
    db.exec("INSERT INTO session_meta (sessionId, name) VALUES ('a', 'mine'); INSERT INTO session_meta (sessionId, starred) VALUES ('b', 1)");
  } finally { migrations.splice(0, migrations.length, ...all); }
  runMigrations(db);
  assert.equal(SCHEMA_VERSION, all.length);
  const rows = db.prepare('SELECT sessionId, name, cliTitle FROM session_meta ORDER BY sessionId').all();
  assert.deepEqual(rows, [{ sessionId: 'a', name: 'mine', cliTitle: UNKNOWN }, { sessionId: 'b', name: null, cliTitle: null }]);
  assert.equal(nameAfterRead(rows[0], 'old title').name, 'mine');
});

test('main.js asks the rule and answers the name that holds, and both rename boxes take that answer', () => {
  const read = (f) => stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8'));
  const handler = read('main.js').split("ipcMain.handle('rename-session'")[1].slice(0, 900);
  assert.match(handler, /name = nameAfterRename\(getMeta\(sessionId\), name\);\s*setName\(sessionId, name\);[\s\S]*return \{ name \};/);
  assert.match(read('renderer/app.js'), /nameToSave = \(await window\.api\.renameSession\([^;]*\)\)\.name;/);
  assert.match(read('renderer/shell/sidebar-session-row.js'), /const \{ name: nameToSave \} = await window\.api\.renameSession\(/);
});
