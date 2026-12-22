'use strict';
// A removed task worktree takes back the trust its start was granted (spec 41 O16), and a CLI that could not is logged.
//
// Its own file, because every test in task-worktree.test.js runs real git. Here the checkout's folder is already gone and
// `runGit` lists nothing, so `remove` drops the record and asks the CLIs, without a child process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const service = require('../src/app/task-worktree');
const codexTrust = require('../src/backends/codex/trust');

/** A CLI's trust as its descriptor offers it, with every `set` recorded. */
function asker(id, { held = true, answer = { ok: true }, describe } = {}) {
  const calls = [];
  const projectTrust = {
    get: () => { if (held instanceof Error) throw held; return held; },
    set: (p, v) => { calls.push([p, v]); if (answer instanceof Error) throw answer; return answer; },
  };
  if (describe) projectTrust.describeMany = ([p]) => new Map([[p, describe]]);
  return { id, projectTrust, calls };
}

/** Remove one recorded checkout. `trustAskers` is what main hands over. */
async function withRemoval(trustAskers, run) {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-twtrust-'));
  try {
    const repoPath = path.join(box, 'repo');
    const worktreePath = path.join(box, 'data', 'wt', 't1');
    fs.mkdirSync(repoPath);
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    const rows = [{ worktreePath, repoPath, branch: 'switchboard/task-t1', taskId: 't1' }];
    const warnings = [];
    const worktree = { pruneArgs: () => [], listArgs: () => [], parseList: () => [] };
    service.init({
      vcs: { detect: () => ({ bin: 'none', worktree }) },
      dataDir: path.join(box, 'data'),
      db: { getAppWorktrees: () => rows.slice(), recordAppWorktree() {}, forgetAppWorktree: () => rows.splice(0) },
      log: { info() {}, warn: (m) => warnings.push(m) },
      getAppQuitting: () => false,
      runGit: async () => ({ code: 0, stdout: '', stderr: '' }),
      trustAskers,
    });
    const remove = async () => {
      const gone = await service.remove({ worktreePath });
      assert.equal(gone.ok, true, 'the worktree is removed whatever the CLIs answer');
      assert.equal(rows.length, 0);
    };
    await run({ box, worktreePath, warnings, remove });
  } finally { fs.rmSync(box, { recursive: true, force: true }); }
}

test('every CLI that holds the path\'s own trust is asked to take it back', async () => {
  const plain = asker('plain');
  const own = asker('own', { describe: { trusted: true, scope: 'own' } });
  const others = [asker('shared', { describe: { trusted: true, scope: 'shared' } }),
    asker('inherited', { describe: { trusted: true, scope: 'inherited' } }), asker('not-held', { held: null })];
  await withRemoval(() => [{ id: 'no-gate' }, plain, own, ...others], async ({ worktreePath, warnings, remove }) => {
    await remove();
    // `null`, not `false`: the answer is taken back, the folder is not marked as untrusted by the user.
    for (const a of [plain, own]) assert.deepEqual(a.calls, [[worktreePath, null]], a.id);
    for (const a of others) assert.deepEqual(a.calls, [], `${a.id}: that answer is not the task's to take back`);
    assert.deepEqual(warnings, []);
  });
});

test('a CLI that could not take it back is logged, and the next one is still asked', async () => {
  const failing = [
    [asker('refused', { answer: { ok: false, error: 'The file is locked.' } }), /refused still trusts .*The file is locked\./],
    [asker('bare-error', { answer: { error: 'It cannot be read.' } }), /bare-error still trusts .*It cannot be read\./],
    [asker('throws', { answer: Object.assign(new Error('boom'), { code: 'EBUSY' }) }), /throws may still trust .*EBUSY/],
    [asker('unread', { held: new Error('unreadable') }), /unread may still trust .*unreadable/],
  ];
  const last = asker('last');
  await withRemoval(() => [...failing.map(([a]) => a), last], async ({ worktreePath, warnings, remove }) => {
    await remove();
    assert.equal(warnings.length, failing.length, warnings.join('\n'));
    failing.forEach(([, pattern], i) => assert.match(warnings[i], pattern));
    assert.deepEqual(last.calls, [[worktreePath, null]]);
  });
});

test('nobody to ask is logged too', async () => {
  await withRemoval(undefined, async ({ warnings, remove }) => {
    await remove();
    assert.match(warnings.join(), /nobody was asked/);
  });
});

test('the real Codex trust file is as before once the worktree is gone (#945)', async () => {
  const saved = { CODEX_HOME: process.env.CODEX_HOME, SWITCHBOARD_STORE_CODEX: process.env.SWITCHBOARD_STORE_CODEX };
  const codex = { id: 'codex', projectTrust: { get: codexTrust.get, set: codexTrust.set } };
  try {
    await withRemoval(() => [codex], async ({ box, worktreePath, warnings, remove }) => {
      delete process.env.SWITCHBOARD_STORE_CODEX;
      process.env.CODEX_HOME = box;
      const config = path.join(box, 'config.toml');
      fs.writeFileSync(config, 'model = "x"\n');
      assert.equal(codexTrust.set(worktreePath, true).ok, true);
      assert.equal(codexTrust.get(worktreePath), true);
      await remove();
      assert.equal(fs.readFileSync(config, 'utf8'), 'model = "x"\n');
      assert.deepEqual(warnings, []);
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});
