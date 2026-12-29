'use strict';
// #665 — a dev run follows an edit under src/: a renderer file reloads the windows, anything else restarts
// the app, and the restart goes through app.quit() so the ordered teardown runs. The old reloader called
// app.exit(0), which skips before-quit/will-quit; with a terminal open the old process never finished
// exiting and the relauncher waited for it for good. It also judged "main process" from the modules loaded
// before its own require line, so an edit to most of src/app reloaded only the renderer.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { stripComments } = require('./helpers/strip-comments');

const devReload = require('../src/app/dev-reload');
const { classifyChange } = devReload;

function fakeElectron() {
  const calls = [];
  const app = new EventEmitter();
  app.isPackaged = false;
  app.relaunch = () => calls.push('relaunch');
  app.quit = () => calls.push('quit');
  app.exit = () => calls.push('exit');
  const reloaded = [];
  const win = { isDestroyed: () => false, webContents: { reloadIgnoringCache: () => reloaded.push('win') } };
  const BrowserWindow = { getAllWindows: () => [win] };
  let listener = null;
  let closed = 0;
  const watcher = new EventEmitter();
  watcher.close = () => { closed++; };
  const watch = (_dir, opts, cb) => { assert.equal(opts.recursive, true); listener = cb; return watcher; };
  return { app, BrowserWindow, watch, calls, reloaded, emit: (f) => listener('change', f), closedCount: () => closed };
}

const settle = () => new Promise((r) => setTimeout(r, 30));
// For what comes after some polls: how many fit into a time is the machine's (#981). The limit only ends a test whose event never comes.
const until = async (cond) => {
  for (const end = Date.now() + 20000; !cond();) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('a renderer file reloads, everything else under src/ restarts', () => {
  assert.equal(classifyChange('renderer/app.js'), 'reload');
  assert.equal(classifyChange('renderer\\styles\\panes.css'), 'reload');
  // The files the old snapshot missed: required below its line in main.js, or loaded by a worker.
  for (const f of ['app/terminal/spawn.js', 'app/lifecycle.js', 'db/db.js', 'workers/index-worker.js',
    'main.js', 'preload.js', 'shared/worktree-path.js', 'backends/claude/session-reader.js']) {
    assert.equal(classifyChange(f), 'restart', f);
  }
});

test('noise is not followed', () => {
  for (const f of ['', null, undefined, 'app/.spawn.js.swp', '.DS_Store', 'renderer/app.js.map',
    'app/spawn.js~', 'app/dist/x.js']) {
    assert.equal(classifyChange(f), null, String(f));
  }
});

test('a main-process edit restarts through quit, never exit', async () => {
  const e = fakeElectron();
  const handle = devReload.start({ ...e, srcDir: '.', settleMs: 5 });
  e.emit('app\\terminal\\spawn.js');
  await settle();
  assert.deepEqual(e.calls, ['relaunch', 'quit'], 'app.exit would skip the teardown and hang with a PTY open');
  assert.equal(e.closedCount(), 1, 'the watch is closed once the restart is under way');
  handle.close();
});

test('a burst of events restarts once, and a renderer edit in the same burst does not reload first', async () => {
  const e = fakeElectron();
  const handle = devReload.start({ ...e, srcDir: '.', settleMs: 5 });
  e.emit('renderer/app.js');
  e.emit('app/windows.js');
  e.emit('app/windows.js');
  await settle();
  e.emit('app/lifecycle.js');
  await settle();
  assert.deepEqual(e.calls, ['relaunch', 'quit']);
  assert.deepEqual(e.reloaded, []);
  handle.close();
});

test('a renderer-only edit reloads the windows and keeps the main process', async () => {
  const e = fakeElectron();
  const handle = devReload.start({ ...e, srcDir: '.', settleMs: 5 });
  e.emit('renderer/panes/panes-view.js');
  e.emit('renderer/styles.css');
  await settle();
  assert.deepEqual(e.calls, []);
  assert.deepEqual(e.reloaded, ['win']);
  handle.close();
});

test('the watch is closed at will-quit, and a packaged build starts nothing', () => {
  const e = fakeElectron();
  const handle = devReload.start({ ...e, srcDir: '.', settleMs: 5 });
  e.app.emit('will-quit');
  assert.equal(e.closedCount(), 1);
  handle.close();

  const p = fakeElectron();
  p.app.isPackaged = true;
  assert.equal(devReload.start({ ...p, srcDir: '.' }), null);
});

test('a watch that cannot start is reported, not thrown', () => {
  const e = fakeElectron();
  const warned = [];
  const out = devReload.start({
    ...e, srcDir: '.', log: { warn: (m) => warned.push(m) },
    watch: () => { throw new Error('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM'); },
  });
  assert.equal(out, null);
  assert.equal(warned.length, 1);
});

// #975: a session that ran in the dev run and edited src/ ended itself in the middle of its turn.
function holding(e, extra = {}) {
  const sent = [];
  const handlers = {};
  const log = [];
  const state = { working: true };
  const win = { isDestroyed: () => false, webContents: { send: (channel) => sent.push(channel), reloadIgnoringCache: () => e.reloaded.push('win') } };
  const handle = devReload.start({
    ...e, BrowserWindow: { getAllWindows: () => [win] }, srcDir: '.', settleMs: 5, pollMs: 10, working: () => state.working,
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } }, log: { info: (line) => log.push(line) }, ...extra,
  });
  return { sent, handlers, log, state, handle };
}

test('a restart waits while a session works, says so once, and comes when the work is over', async () => {
  const e = fakeElectron();
  const h = holding(e);
  e.emit('app/build-dirs.js');
  await settle();
  e.emit('app/windows.js');
  e.emit('renderer/app.js');
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual([e.calls, e.reloaded, h.sent], [[], [], ['dev-restart-held']], 'a new page would talk to an old main process');
  assert.match(h.log.join(), /app\/build-dirs\.js changed — the restart waits/);
  h.state.working = false;
  await until(() => e.calls.length >= 2);
  await settle();
  assert.deepEqual(e.calls, ['relaunch', 'quit'], 'once');
  h.handle.close();
});

test('a gap between two turns is not the end of the work', async () => {
  const e = fakeElectron();
  let asked = 0;
  const h = holding(e, { working: () => ++asked % devReload.QUIET_POLLS === 1 }); // never quiet long enough
  e.emit('main.js');
  await until(() => asked > devReload.QUIET_POLLS * 2);
  assert.deepEqual(e.calls, []);
  h.handle.close();
});

test('the user can restart at once, and only a held restart', async () => {
  const e = fakeElectron();
  const h = holding(e);
  h.handlers['dev-restart-now']();
  assert.deepEqual(e.calls, []);
  e.emit('main.js');
  await settle();
  h.handlers['dev-restart-now']();
  h.handlers['dev-restart-now']();
  assert.deepEqual(e.calls, ['relaunch', 'quit']);
  h.handle.close();
});

test('a main process that did not finish loading is restarted by the save that fixes it', async () => {
  const e = fakeElectron();
  const h = holding(e, { working: () => { throw new ReferenceError('activeSessions before initialization'); } });
  e.emit('main.js');
  await settle();
  assert.deepEqual(e.calls, ['relaunch', 'quit']);
  h.handle.close();
});

test('closing gives a held restart up', async () => {
  const e = fakeElectron();
  const h = holding(e);
  e.emit('main.js');
  await settle();
  e.app.emit('will-quit');
  h.state.working = false;
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(e.calls, []);
});

test('a watch that fails while a restart waits does not take the restart with it', async () => {
  const e = fakeElectron();
  const watcher = new EventEmitter();
  watcher.close = () => {};
  let listener = null;
  const h = holding(e, { watch: (_dir, _options, cb) => { listener = cb; return watcher; }, log: { info() {}, warn() {} } });
  listener('change', 'main.js');
  await settle();
  watcher.emit('error', new Error('gone'));
  h.state.working = false;
  await until(() => e.calls.length >= 2);
  assert.deepEqual(e.calls, ['relaunch', 'quit']);
  h.handle.close();
});

// main.js has no seam to call this through; what is pinned is that none of the sources drops out.
test('main asks every source that knows a session at work', () => {
  const main = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'));
  const body = main.slice(main.indexOf('function sessionsAtWork()'), main.indexOf('\n}', main.indexOf('function sessionsAtWork()')));
  for (const source of ['checkRun.isUnderWay()', 'session._cliBusy', 'session._progressRuns', 'liveBusy.get(id)', 'agentRpc.atWork(id)']) assert.ok(body.includes(source), source);
});
