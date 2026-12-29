'use strict';
// `src/app/shell-line-tree.js` (#983): what a `!` line has started, and what of it Stop still ends when the shell is gone. Driven with
// invented process lists, so no test depends on when something starts or ends. The real shells are in `test/agent-shell.test.js`.
const test = require('node:test');
const assert = require('node:assert/strict');

const { followShellLine, END_ROUNDS } = require('../src/app/shell-line-tree');

const SHELL = 100;
const p = (pid, ppid, name = 'x.exe') => ({ pid, ppid, name });
const OTHERS = [p(1, 0, 'system'), p(2, 1, 'app.exe'), p(3, 2, 'other.exe')];

/** A machine whose processes the test sets. */
function machine(t, onKill = () => {}, before = OTHERS) {
  const m = { now: [], killed: [], looks: 0 };
  const line = followShellLine(SHELL, before, {
    pauses: [],
    list: async () => {
      m.looks++;
      const now = m.stale || m.now;
      m.stale = null;
      return now.length ? [...now, ...OTHERS] : [];
    },
    kill: async (pids) => {
      m.killed.push([...pids].sort((a, b) => a - b));
      m.now = m.now.filter((x) => !pids.includes(x.pid));
      onKill(m);
    },
  });
  t.after(() => line.close());
  const done = () => !m.now.length;
  return { m, line, stop: () => line.endLeft(done) };
}

test('a child the shell left behind is ended, and nothing else', async (t) => {
  const { m, line, stop } = machine(t);
  m.now = [p(11, SHELL, 'server.exe'), p(12, 11, 'worker.exe')];
  await line.shellEnded();
  await stop();
  assert.deepEqual(m.killed, [[11, 12]]);
});

test('a shell that works through a second one: its child is known from the looks before', async (t) => {
  // Measured with Git for Windows' bin/bash.exe: 100 starts bash 10, that one starts the program, 100 and 10 end together.
  const { m, line, stop } = machine(t);
  m.now = [p(SHELL, 2, 'bash.exe'), p(10, SHELL, 'bash.exe')];
  await line.look();
  m.now = [p(11, 10, 'server.exe')];
  await line.shellEnded();
  await stop();
  assert.deepEqual(m.killed, [[11]]);
});

test('a pid that belongs to somebody else by now is left alone', async (t) => {
  const { m, line, stop } = machine(t);
  m.now = [p(SHELL, 2, 'cmd.exe'), p(10, SHELL, 'step.exe'), p(11, SHELL, 'server.exe')];
  await line.look();
  m.now = [p(11, SHELL, 'server.exe')];
  await line.shellEnded();
  await line.look();
  // The shell's pid and the one of a step that ended came back, each with a child, and the server's pid as well.
  m.now = [p(SHELL, 2, 'editor.exe'), p(20, SHELL, 'plugin.exe'), p(10, 3, 'backup.exe'), p(21, 10, 'copy.exe'), p(11, 3, 'server.exe')];
  await stop();
  assert.deepEqual(m.killed, []);
});

test('what was there before the line is never the line\'s, whatever parent it names', async (t) => {
  // Windows never clears the parent's pid: 50 and 60 are orphans of processes that died long ago, whose pids the shell and a step got.
  const old = [p(50, SHELL, 'explorer.exe'), p(51, 50, 'editor.exe'), p(60, 10, 'browser.exe')];
  const { m, line, stop } = machine(t, undefined, [...OTHERS, ...old]);
  m.now = [...old, p(SHELL, 2, 'cmd.exe'), p(10, SHELL, 'step.exe')];
  await line.look();
  m.now = [...old, p(10, SHELL, 'step.exe'), p(11, 10, 'server.exe')];
  await line.shellEnded();
  await stop();
  assert.deepEqual(m.killed[0], [10, 11]);
  assert.deepEqual(m.killed.flat().filter((pid) => pid >= 50), []);
});

test('a program that was opened while the line ran stays a stranger when a step gets the pid of its parent', async (t) => {
  const { m, line, stop } = machine(t);
  const editor = p(41, 40, 'editor.exe'); // its launcher, 40, has ended
  m.now = [p(SHELL, 2, 'cmd.exe'), editor];
  await line.look();
  m.now = [p(SHELL, 2, 'cmd.exe'), editor, p(40, SHELL, 'step.exe')];
  await line.look();
  m.now = [editor, p(40, SHELL, 'step.exe')];
  await line.shellEnded();
  await stop();
  assert.deepEqual(m.killed, [[40]]);
});

test('the snapshot of a look that was under way when the shell ended does not close the shell as a parent', async (t) => {
  const { m, line, stop } = machine(t);
  m.stale = [p(SHELL, 2, 'cmd.exe')]; // taken before the end, answered after it
  m.now = [p(11, SHELL, 'server.exe')];
  await line.shellEnded();
  await stop();
  assert.deepEqual(m.killed, [[11]]);
});

test('a list that does not come leaves the shell a parent for the next one', async (t) => {
  const { m, line, stop } = machine(t);
  await line.shellEnded(); // two empty answers
  m.now = [p(11, SHELL, 'server.exe')];
  await stop();
  assert.deepEqual(m.killed, [[11]]);
});

test('a child that starts while the others are being ended is ended in the next round', async (t) => {
  let late = [p(12, 11, 'late.exe')];
  const { m, line, stop } = machine(t, (at) => { at.now.push(...late); late = []; });
  m.now = [p(11, SHELL, 'server.exe')];
  await line.shellEnded();
  await stop();
  assert.deepEqual(m.killed, [[11], [12]]);
});

test('a process that cannot be ended is tried a few times, and again by the next Stop', async (t) => {
  const stubborn = p(11, SHELL, 'server.exe');
  let holds = true;
  const { m, line, stop } = machine(t, (at) => { if (holds) at.now = [stubborn]; });
  m.now = [stubborn];
  await line.shellEnded();
  await stop();
  assert.equal(m.killed.length, END_ROUNDS);
  holds = false;
  await stop();
  assert.equal(m.killed.length, END_ROUNDS + 1);
  assert.deepEqual(m.now, []);
});

test('without a process list nothing is ended, and a line that is over is not looked at', async (t) => {
  const { m, line } = machine(t);
  await line.shellEnded();
  await line.endLeft(() => false);
  assert.deepEqual(m.killed, []);
  const before = m.looks;
  line.close();
  await line.look();
  assert.equal(m.looks, before);
});
