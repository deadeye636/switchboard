'use strict';
// src/app/file-restore.js (#924, spec 55) against real files, with a stand-in for the CLI's rewind.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fileRestore = require('../src/app/file-restore');

const SESSION = 'sess-1';
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

// `goal` is what each file holds before the prompt (null = not there). The stand-in changes the files as the CLI does.
function world(t, { now = {}, goal = {}, edits, rewind, foreign, free = true, clock, around = {}, dry } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'file-restore-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, 'project');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(cwd); fs.mkdirSync(dataDir);
  const at = (name) => path.join(cwd, name);
  for (const [name, text] of Object.entries(now)) if (text !== null) fs.writeFileSync(at(name), text);
  const calls = [];
  const w = { cwd, dataDir, at, calls, free, logs: [], time: clock || Date.now(), held: 0, holds: [] };
  const log = (m) => w.logs.push(m);
  const put = () => {
    for (const [name, text] of Object.entries(goal)) if (text === null) fs.rmSync(at(name), { force: true }); else fs.writeFileSync(at(name), text);
  };
  fileRestore.init({
    dataDir, cwdOf: () => cwd, sessionFree: () => w.free, now: () => w.time,
    isForeignNetworkFile: (f) => !!foreign && foreign(f),
    hold: () => { w.held += 1; w.holds.push('hold'); return () => { w.held -= 1; }; },
    backgroundTasks: () => w.tasks || 0,
    restoreContext: async () => ({ found: true, forkAt: 'a1', forkFrom: null, forkBlocked: null, cwd, ...around, edits: edits || Object.keys(now).map((n) => ({ path: at(n), at: Date.now() + 60000 })) }),
    restoreFiles: async (id, point, { dryRun }) => {
      calls.push([id, point, dryRun]);
      if (dryRun && w.onDry) await w.onDry(calls.filter((c) => c[2]).length);
      if (!dryRun) w.heldAtRewind = w.held;
      if (!dryRun && rewind) return rewind(put);
      if (!dryRun) put();
      const files = Object.keys(goal).map(at).filter((f, i) => read(f) !== Object.values(goal)[i]);
      return { ok: true, files, insertions: 1, deletions: 2, skipped: 0, ...(dry || {}) };
    },
    log: { info: log, warn: log },
  });
  return w;
}
const kept = (w) => { try { return fs.readdirSync(path.join(w.dataDir, fileRestore.DIR_NAME)); } catch { return []; } };

test('a preview lists what will change and changes nothing', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two', 'b.txt': 'new' }, goal: { 'a.txt': 'one', 'b.txt': null } });
  const p = await fileRestore.preview(SESSION, 'u2');
  assert.deepEqual(p.files, [{ name: 'a.txt', state: 'file', changedSince: false }, { name: 'b.txt', state: 'file', changedSince: false }]);
  assert.deepEqual([p.insertions, p.deletions, p.conversation], [1, 2, { possible: true, reason: null }]);
  assert.ok(!JSON.stringify(p).includes(w.cwd.replace(/\\/g, '\\\\')), 'no full path of a project file reaches the window');
  assert.deepEqual(w.calls, [[SESSION, 'u2', true]]);
  assert.equal(read(w.at('a.txt')), 'two');
  assert.deepEqual(kept(w), []);
});

test('a file somebody changed after the session\'s last edit is marked, and one with no known edit says nothing', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two', 'b.txt': 'x' }, goal: { 'a.txt': 'one', 'b.txt': 'y' }, edits: [{ path: 'a.txt', at: Date.now() - 60000 }] });
  assert.deepEqual((await fileRestore.preview(SESSION, 'u2')).files.map((f) => f.changedSince), [true, null]);
  assert.equal(read(w.at('a.txt')), 'two');
});

const confirm = async (point = 'u2') => fileRestore.restore(SESSION, point, (await fileRestore.preview(SESSION, point)).token);

test('a restore and its undo: hand-made changes come back, a deleted file too, and one the restore made goes', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two\nby hand', 'b.txt': 'new', 'gone.txt': null }, goal: { 'a.txt': 'one', 'b.txt': null, 'gone.txt': 'was here' } });
  const { id, ...res } = await confirm();
  assert.deepEqual(res, { ok: true, restored: 3, left: 0, partly: false, forkAt: 'a1', forkFrom: null });
  assert.deepEqual([w.heldAtRewind, w.held], [1, 0], 'the user\'s prompts wait meanwhile');
  assert.deepEqual(['a.txt', 'b.txt', 'gone.txt'].map((n) => read(w.at(n))), ['one', null, 'was here']);
  assert.deepEqual((({ id: i, files, unknown }) => [i, files, unknown])((await fileRestore.pending(SESSION)).restore), [id, 3, false]);
  assert.equal((await fileRestore.pending('another')).restore, null);
  assert.deepEqual(await fileRestore.undo(SESSION, id), { ok: true, files: 3, kept: false });
  assert.deepEqual(['a.txt', 'b.txt', 'gone.txt'].map((n) => read(w.at(n))), ['two\nby hand', 'new', null]);
  assert.deepEqual(kept(w), [], 'the copies go with the undo');
  assert.match((await fileRestore.undo(SESSION, id)).error, /no longer be undone/);
  for (const bad of ['../x', 'f'.repeat(32)]) assert.match((await fileRestore.undo(SESSION, bad)).error, /no longer be undone/);
});

test('bytes come back as they were', async (t) => {
  const bytes = Buffer.from([0, 255, 13, 10, 254, 10, 0]);
  const w = world(t, { now: { 'x.bin': '' }, goal: { 'x.bin': 'text' } });
  fs.writeFileSync(w.at('x.bin'), bytes);
  const { id } = await confirm();
  assert.equal(read(w.at('x.bin')), 'text');
  await fileRestore.undo(SESSION, id);
  assert.deepEqual(fs.readFileSync(w.at('x.bin')), bytes);
});

test('a file that moved after the preview is asked about again, and nothing is restored', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two' }, goal: { 'a.txt': 'one' } });
  const p = await fileRestore.preview(SESSION, 'u2');
  fs.writeFileSync(w.at('a.txt'), 'written meanwhile');
  const res = await fileRestore.restore(SESSION, 'u2', p.token);
  assert.deepEqual([res.ok, res.changed, res.preview.files.length], [false, true, 1]);
  assert.equal(read(w.at('a.txt')), 'written meanwhile');
  assert.ok(w.calls.every((c) => c[2] === true), 'only dry runs went out');
  assert.equal((await fileRestore.restore(SESSION, 'u2', res.preview.token)).ok, true, 'the new list can be confirmed');
  assert.equal((await fileRestore.restore(SESSION, 'u3', res.preview.token)).ok, false, 'a token is good for its prompt only');
});

test('an undo names a file changed after the restore, and a yes is good for that list only', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two', 'b.txt': 'two' }, goal: { 'a.txt': 'one', 'b.txt': 'one' } });
  const { id } = await confirm();
  fs.writeFileSync(w.at('a.txt'), 'later work');
  const first = await fileRestore.undo(SESSION, id);
  assert.deepEqual([first.ok, first.conflicts], [false, ['a.txt']]);
  assert.deepEqual([read(w.at('a.txt')), read(w.at('b.txt'))], ['later work', 'one'], 'nothing is undone before the answer');
  fs.writeFileSync(w.at('b.txt'), 'written while the question was open');
  const second = await fileRestore.undo(SESSION, id, { token: first.token });
  assert.deepEqual([second.ok, second.conflicts], [false, ['a.txt', 'b.txt']]);
  assert.equal(read(w.at('b.txt')), 'written while the question was open');
  w.free = false;
  assert.match((await fileRestore.undo(SESSION, id, { token: second.token })).error, /current turn/);
  w.free = true;
  assert.equal((await fileRestore.undo(SESSION, id, { token: second.token })).ok, true);
  assert.deepEqual([read(w.at('a.txt')), read(w.at('b.txt'))], ['two', 'two']);
});

test('a CLI that does not answer may still act: the copies stay, before and after an undo', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two' }, goal: { 'a.txt': 'one' }, rewind: () => ({ ok: false, unknown: true, error: 'x' }) });
  const res = await confirm();
  assert.deepEqual([res.ok, res.unknown, typeof res.id], [false, true, 'string']);
  assert.equal((await fileRestore.pending(SESSION)).restore.unknown, true);
  fs.writeFileSync(w.at('a.txt'), 'one'); // the late rewind
  const asked = await fileRestore.undo(SESSION, res.id);
  assert.deepEqual(asked.conflicts, ['a.txt'], 'what the restore did is not known, so the file is named');
  assert.deepEqual(await fileRestore.undo(SESSION, res.id, { token: asked.token }), { ok: true, files: 1, kept: true });
  assert.equal(read(w.at('a.txt')), 'two');
  fs.writeFileSync(w.at('a.txt'), 'one'); // later still
  const again = await fileRestore.undo(SESSION, res.id);
  assert.equal((await fileRestore.undo(SESSION, res.id, { token: again.token })).ok, true);
  assert.equal(read(w.at('a.txt')), 'two');
});

test('a write while the copies are made is seen before the CLI is asked', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two' }, goal: { 'a.txt': 'one' } });
  const { token } = await fileRestore.preview(SESSION, 'u2');
  w.onDry = (n) => { if (n === 3) fs.writeFileSync(w.at('a.txt'), 'saved meanwhile'); }; // the look after the copies
  const res = await fileRestore.restore(SESSION, 'u2', token);
  assert.deepEqual([res.ok, res.changed], [false, true]);
  assert.equal(read(w.at('a.txt')), 'saved meanwhile');
  assert.ok(w.calls.every((c) => c[2]), 'the CLI was not told to restore');
  assert.deepEqual(kept(w), []);
});

test('a list with a path that cannot be shown stops the restore', async (t) => {
  for (const files of [['b.txt'], [null], [path.resolve('x'), 7]]) {
    world(t, { now: { 'b.txt': 'new' }, goal: { 'b.txt': 'old' }, dry: { files } });
    assert.match((await fileRestore.preview(SESSION, 'u2')).error, /list of files could not be read/);
  }
});

test('a file the restore left alone is none of the undo\'s, and one already back is not a conflict', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two', 'b.txt': 'two' }, goal: { 'a.txt': 'one', 'b.txt': 'one' }, rewind: () => { fs.writeFileSync(w.at('a.txt'), 'one'); return { ok: true, files: [] }; } });
  const res = await confirm();
  assert.deepEqual([res.restored, res.left], [1, 1]);
  fs.writeFileSync(w.at('b.txt'), 'edited later');
  fs.writeFileSync(w.at('a.txt'), 'two');
  assert.deepEqual(await fileRestore.undo(SESSION, res.id), { ok: true, files: 1, kept: false });
  assert.equal(read(w.at('b.txt')), 'edited later');
});

test('a restore the CLI breaks off halfway keeps its undo; one that changed nothing keeps none and the earlier one stays', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two', 'b.txt': 'new' }, goal: { 'a.txt': 'one', 'b.txt': null },
    rewind: () => { if (!w.half) fs.writeFileSync(w.at('a.txt'), 'one'); return { ok: false, error: 'It stopped.' }; } });
  const first = await confirm();
  assert.deepEqual([first.ok, first.restored, first.left, first.partly], [true, 1, 1, true]);
  w.half = true;
  assert.deepEqual(await confirm(), { ok: false, error: 'It stopped.' });
  assert.deepEqual(kept(w), [first.id]);
  assert.equal((await fileRestore.undo(SESSION, first.id)).ok, true);
  assert.equal(read(w.at('a.txt')), 'two');
});

test('a refused restore beside somebody else\'s write does not cost the earlier undo', async (t) => {
  const w = world(t, { now: { 'a.txt': 'by hand' }, goal: { 'a.txt': 'one' }, rewind: (put) => {
    if (!w.refuse) { put(); return { ok: true, files: [] }; }
    fs.writeFileSync(w.at('a.txt'), 'an editor saved');
    return { ok: false, error: 'It refused.' };
  } });
  const first = await confirm();
  fs.writeFileSync(w.at('a.txt'), 'two');
  w.refuse = true;
  assert.equal((await confirm()).partly, true);
  assert.ok(kept(w).includes(first.id));
});

test('a newer restore takes the place of the older one, an open handle on a copy costs neither', async (t) => {
  const w = world(t, { now: { 'a.txt': 'three' }, goal: { 'a.txt': 'two' } });
  const first = await confirm();
  const handle = fs.openSync(path.join(w.dataDir, fileRestore.DIR_NAME, first.id, '0.bin'), 'r');
  fs.writeFileSync(w.at('a.txt'), 'four');
  const second = await confirm();
  assert.equal(second.ok, true);
  assert.equal((await fileRestore.pending(SESSION)).restore.id, second.id);
  assert.equal((await fileRestore.undo(SESSION, second.id)).ok, true);
  assert.equal(read(w.at('a.txt')), 'four');
  fs.closeSync(handle);
});

test('the preview says what else is to be known: no usable copy, a running task, a fork from the parent', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two' }, goal: { 'a.txt': 'one' }, dry: { skipped: 2 }, around: { forkFrom: 'parent' } });
  w.tasks = 1;
  const p = await fileRestore.preview(SESSION, 'u2');
  assert.deepEqual([p.skipped, p.tasks], [2, 1]);
  assert.equal((await fileRestore.restore(SESSION, 'u2', p.token)).forkFrom, 'parent');
});

test('copies that cannot be written stop the restore before it starts', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two' }, goal: { 'a.txt': 'one' } });
  const p = await fileRestore.preview(SESSION, 'u2');
  fs.writeFileSync(path.join(w.dataDir, fileRestore.DIR_NAME), 'a file where the folder goes');
  assert.match((await fileRestore.restore(SESSION, 'u2', p.token)).error, /nothing was changed/);
  assert.equal(read(w.at('a.txt')), 'two');
  assert.ok(!w.logs.join('\n').includes(w.cwd), 'no path in the log');
});

test('a hard link is shown as left alone, and a file on a foreign share stops it all', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two' }, goal: { 'a.txt': 'one' }, foreign: (f) => w && w.block && f.endsWith('a.txt') });
  fs.linkSync(w.at('a.txt'), w.at('second-name.txt'));
  assert.deepEqual((await fileRestore.preview(SESSION, 'u2')).files, [{ name: 'a.txt', state: 'other', changedSince: null }]);
  w.block = true;
  assert.match((await fileRestore.preview(SESSION, 'u2')).error, /network share/);
});

test('the CLI\'s refusal is passed on, and two at once are not', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two' }, goal: { 'a.txt': 'one' } });
  const { token } = await fileRestore.preview(SESSION, 'u2');
  const both = await Promise.all([fileRestore.restore(SESSION, 'u2', token), fileRestore.restore(SESSION, 'u2', token)]);
  assert.deepEqual(both.map((r) => r.ok), [true, false]);
  assert.match(both[1].error, /already under way/);
  assert.equal(read(w.at('a.txt')), 'one');
});

test('old copies are swept, the newest restore stays', async (t) => {
  const w = world(t, { now: { 'a.txt': 'two' }, goal: { 'a.txt': 'one' } });
  await confirm();
  await fileRestore.sweep();
  assert.equal(kept(w).length, 1);
  w.time += fileRestore.KEEP_MS + 1;
  assert.equal((await fileRestore.pending(SESSION)).restore, null);
  await fileRestore.sweep();
  assert.deepEqual(kept(w), []);
});

test('the IPC takes ids only', async (t) => {
  world(t, { now: {}, goal: {} });
  const doors = {};
  fileRestore.registerIpc({ handle: (name, fn) => { doors[name] = fn; } });
  assert.deepEqual(Object.keys(doors).sort(), ['file-restore-pending', 'file-restore-preview', 'file-restore-run', 'file-restore-undo']);
  for (const bad of [null, '', 7, {}, 'x'.repeat(300)]) assert.equal((await doors['file-restore-run'](null, SESSION, bad, 't')).ok, false);
  assert.equal((await doors['file-restore-undo'](null, null)).ok, false);
});
