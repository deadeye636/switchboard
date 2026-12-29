const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { getFolderIndexMtimeMs, getFolderIndexState, matchesStamp } = require('../src/index/folder-index-state');

test('folder index timestamp advances when an existing session file is appended', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-folder-index-'));

  try {
    const sessionPath = path.join(tmpDir, 'session.jsonl');
    fs.writeFileSync(sessionPath, '{"type":"user","message":"first"}\n', 'utf8');

    const before = getFolderIndexMtimeMs(tmpDir);

    fs.appendFileSync(sessionPath, '{"type":"assistant","message":"second"}\n', 'utf8');
    // Bump the file mtime well past the folder's own mtime instead of sleeping
    // ~1.1 s for the wall clock to advance — instant and deterministic. The index
    // takes MAX(dir mtime, jsonl file mtimes), so the new mtime must exceed the
    // folder mtime (which equals the creation time here) (#82).
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(sessionPath, future, future);

    const after = getFolderIndexMtimeMs(tmpDir);

    assert.ok(after > before, `expected index mtime to increase (${before} -> ${after})`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('folder index timestamp advances on a SUBAGENT-only append (recurses into subagent dirs, #199)', () => {
  // The change gate used to stat only the folder's top-level .jsonl files, so a burst that appended only
  // to subagent transcripts (`<folder>/<uuid>/subagents/<agent>.jsonl`) never tripped it — the reconcile
  // then missed those changes. getFolderIndexMtimeMs now recurses; this pins that.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-folder-index-sub-'));
  try {
    // A top-level session plus a nested subagent transcript.
    fs.writeFileSync(path.join(tmpDir, 'parent.jsonl'), '{"type":"user","message":"p"}\n', 'utf8');
    const subDir = path.join(tmpDir, 'parent-uuid', 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const subPath = path.join(subDir, 'agent-1.jsonl');
    fs.writeFileSync(subPath, '{"type":"assistant","message":"a"}\n', 'utf8');

    const before = getFolderIndexMtimeMs(tmpDir);

    // Bump ONLY the subagent file's mtime past everything else. If the walk still recurses, the gate moves.
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(subPath, future, future);

    const after = getFolderIndexMtimeMs(tmpDir);
    assert.ok(after > before, `a subagent-only append must trip the gate (${before} -> ${after})`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a folder matches its stamp by the time and the total size, and by the time alone where a size is missing (#984)', () => {
  const stamp = { indexMtimeMs: 100, indexSize: 50 };
  const state = (mtimeMs, size) => ({ mtimeMs, size, complete: size !== null });
  assert.equal(matchesStamp(stamp, state(100, 50)), true);
  assert.equal(matchesStamp(stamp, state(90, 50)), true);
  assert.equal(matchesStamp(stamp, state(101, 50)), false, 'newer');
  assert.equal(matchesStamp(stamp, state(100, 51)), false, 'grown within the tick');
  assert.equal(matchesStamp(stamp, state(100, null)), true, 'a walk that was not complete knows no size');
  for (const indexSize of [null, undefined]) assert.equal(matchesStamp({ indexMtimeMs: 100, indexSize }, state(100, 51)), true, 'a stamp from before the column');
  assert.equal(matchesStamp({ indexMtimeMs: null, indexSize: null }, state(1, 0)), false, 'never stamped');
});

test('the size is the total of all transcripts, nested ones too, and null when one could not be read (#984)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-folder-size-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nested = path.join(dir, 'parent', 'subagents');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.jsonl'), '12345');
  fs.writeFileSync(path.join(nested, 'b.jsonl'), '123');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not counted');
  assert.equal(getFolderIndexState(dir).size, 8);
  const real = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...rest) => { if (String(file).endsWith('b.jsonl')) throw new Error('EBUSY'); return real(file, ...rest); });
  assert.deepEqual([getFolderIndexState(dir).size, getFolderIndexState(dir).complete], [null, false]);
});
