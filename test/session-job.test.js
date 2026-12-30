'use strict';
// `src/app/session-job.js` (#986): what a session has started ends with it. The order of things with a stand-in for the native module,
// then the module itself (`native/session-job`) with real processes, on Windows and where it was built.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { openJob, followTerminal, endPrograms, settled, leave, loadNative } = require('../src/app/session-job');
const { stopSession } = require('../src/app/terminal/stop-session');
const shutdown = require('../src/app/session-shutdown');
const lifecycle = require('../src/app/lifecycle');
const agentRpc = require('../src/app/agent-rpc');
const { harness } = require('./helpers/agent-rpc-harness');
const { stripComments } = require('./helpers/strip-comments');

const until = async (cond, what = 'timed out') => {
  for (const end = Date.now() + 20000; !(await cond());) {
    assert.ok(Date.now() < end, what);
    await new Promise((r) => setTimeout(r, 10));
  }
};

// A job that holds something is remembered for the end of the quit; each test starts without the ones before it.
const standIns = [];
test.afterEach(() => { for (const m of standIns.splice(0)) m.members = []; });

/** A native module whose job holds what the test says. A pass ends all but `windows`, and calls `onPass` after it. `console` is on the terminal's. */
function standIn({ members = [], windows = [], console: attached = [], onPass = () => {} } = {}) {
  const m = { members: [...members], windows, passes: [], opened: [] };
  standIns.push(m);
  m.api = {
    open: (pid) => { m.opened.push(pid); return { pid }; },
    members: () => [...m.members],
    commandLine: (pid) => `program ${pid}`,
    leave: (jobs) => { m.leftIn = jobs; return true; },
    attached: () => { m.onRead?.(); return attached; },
    end: (_job, clis, spared) => {
      const kept = m.members.filter((p) => (m.windows.includes(p) || spared.includes(p)) && !clis.includes(p));
      const ended = m.members.length - kept.length;
      m.passes.push([...m.members]);
      m.members = kept.slice();
      onPass(m);
      return { ended, kept };
    },
  };
  return m;
}

test('a CLI on a pipe is ended at once with everything it started', async () => {
  const m = standIn({ members: [7, 8, 9] });
  const done = openJob(7, { api: m.api }).endNow();
  assert.deepEqual(m.passes, [[7, 8, 9]], 'before anything is waited for');
  await done;
  assert.deepEqual([m.members, m.passes.length], [[], 1]);
});

test('a terminal\'s CLI may end by itself before its programs are ended', async () => {
  const m = standIn({ members: [7, 8] });
  const done = openJob(7, { api: m.api }).endWithCli();
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(m.passes, [], 'the CLI is still there');
  m.members = [8];
  await done;
  assert.deepEqual(m.passes, [[8]]);
});

test('through a shell the CLI is not the first process of its terminal, and gets the same time', async () => {
  const m = standIn({ members: [7, 8, 9], console: [7, 8] });
  const done = openJob(7, { api: m.api }).endWithCli();
  m.members = [8, 9]; // the shell ends at once
  await new Promise((r) => setTimeout(r, 1000));
  assert.deepEqual(m.passes, []);
  m.members = [9];
  await done;
  assert.deepEqual(m.passes, [[9]]);
});

test('a CLI below a shell is ended even with a window, and an end that hangs is not among what was left on purpose', async () => {
  const m = standIn({ members: [8], windows: [8], console: [8] });
  const done = openJob(7, { api: m.api }).endWithCli();
  assert.equal(leave(), false);
  await done;
  assert.deepEqual(m.members, []);
});

test('a CLI that does not end by itself is ended too', async () => {
  const m = standIn({ members: [7, 8] });
  const start = Date.now();
  await openJob(7, { api: m.api }).endWithCli();
  assert.deepEqual(m.passes, [[7, 8]]);
  assert.ok(Date.now() - start > 2000, 'it had the time to write what it still had to');
});

test('a program with a window stays, and what starts while the others are ended goes in the next pass', async () => {
  let late = [10];
  const m = standIn({ members: [7, 8, 9], windows: [9], onPass: (at) => { at.members.push(...late); late = []; } });
  await openJob(7, { api: m.api }).endNow();
  assert.deepEqual(m.members, [9]);
  assert.deepEqual(m.passes, [[7, 8, 9], [9, 10]]);
});

test('a shell line ends with all of it, a window and what starts meanwhile too', async () => {
  let late = [10];
  const m = standIn({ members: [7, 8, 9], windows: [9, 10], onPass: (at) => { at.members.push(...late); late = []; } });
  const job = openJob(7, { api: m.api });
  const done = job.endAll();
  assert.equal(await settled(0), 1, 'the quit knows of it');
  await done;
  assert.deepEqual([m.members, m.passes], [[], [[7, 8, 9], [10]]]);
  m.members = [11];
  await job.endAll();
  assert.deepEqual(m.members, [], 'a Stop can be repeated');
});

test('a server that other sessions share stays, the CLI itself never does', async () => {
  const m = standIn({ members: [7, 8, 9] });
  await openJob(7, { api: m.api, isSharedHelper: (line) => ['program 7', 'program 9'].includes(line) }).endNow();
  assert.deepEqual(m.members, [9]);
});

test('at the end of the quit the jobs that still hold a program are let go, also one of a CLI that ended by itself', async () => {
  const empty = standIn({ members: [27] });
  await openJob(27, { api: empty.api }).endNow();
  const m = standIn({ members: [7, 8] });
  openJob(7, { api: m.api }).release();
  m.members = [8];
  assert.equal(leave(), true);
  assert.deepEqual(m.leftIn, [{ pid: 7 }]);
  assert.equal(empty.leftIn, undefined);
  m.members = [];
  assert.equal(leave(), false, 'nothing is left');
});

test('a CLI that ended by itself leaves its programs, and an end that was asked for is not undone by that', async () => {
  const left = standIn({ members: [8] });
  const over = openJob(7, { api: left.api });
  over.release();
  await over.endWithCli(); // its tab is closed later
  assert.deepEqual(left.passes, []);
  const m = standIn({ members: [7, 8] });
  const job = openJob(7, { api: m.api });
  const done = job.endWithCli();
  m.members = [8];
  job.release(); // what the exit handler does on every exit
  await done;
  assert.deepEqual(m.passes, [[8]]);
});

test('a terminal says its pid late: the job is opened then, and a Stop before it is kept', async () => {
  const m = standIn({ members: [7] });
  const terminal = { pid: 0 };
  const job = followTerminal(terminal, { api: m.api });
  const done = job.endWithCli();
  assert.equal(await settled(30), 1, 'the quit knows of it');
  terminal.pid = 7;
  await done;
  assert.deepEqual([m.opened, m.passes], [[7], [[7]]]);
});

test('Stop and the quit read who is on the console before the terminal closes', async () => {
  for (const end of [(s) => stopSession(s, 'a', { timeline: { recordLifecycle() {} }, reason: 'x' }), (s) => shutdown.killSession(s)]) {
    const order = [];
    const m = standIn({ members: [999999003] });
    m.onRead = () => order.push('read');
    const pty = { pid: 999999003, kill: () => { order.push('closed'); m.members = []; } };
    const session = { exited: false, pty, _job: followTerminal(pty, { api: m.api }) };
    await until(() => m.opened.length);
    end(session);
    await settled(5000);
    assert.deepEqual(order, ['read', 'closed']);
  }
  await shutdown.awaitAllStopped({ isAlive: () => false });
});

test('without the module, or when Windows refuses, there is no job and nothing throws', async () => {
  assert.equal(openJob(7, { api: null }), null);
  assert.equal(openJob(7, { api: { open: () => null } }), null);
  assert.equal(openJob(7, { api: { open: () => { throw new Error('no'); } } }), null);
  assert.equal(openJob(0, { api: standIn().api }), null);
  assert.equal(followTerminal({ pid: 7 }, { api: null }), null);
  endPrograms({});
  assert.equal(await settled(10), 0);
});

test('Stop and the quit both end the programs, and the quit waits for a session that was stopped just before', async () => {
  const stopped = standIn({ members: [8] });
  const quit = standIn({ members: [18] });
  const session = (m, pid) => ({ exited: false, pty: { pid, kill() {} }, _job: openJob(pid, { api: m.api }) });
  assert.deepEqual(stopSession(session(stopped, 999999001), 'a', { timeline: { recordLifecycle() {} }, reason: 'x' }), { ok: true });
  shutdown.killAll(new Map([['b', session(quit, 999999002)]]));
  await shutdown.awaitAllStopped({ isAlive: () => false });
  assert.deepEqual([stopped.members, quit.members], [[], []]);
});

test('the quit lets go of what is left, before the database closes', () => {
  const m = standIn({ members: [8] });
  openJob(7, { api: m.api }).release();
  const handlers = {};
  const app = { on: (name, fn) => { handlers[name] = fn; }, quit() {} };
  let leftAtClose = null;
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  lifecycle.registerQuitHandlers(new Proxy({ app, log, closeDb: () => { leftAtClose = m.leftIn; } }, { get: (t, p) => (p in t ? t[p] : () => {}) }));
  handlers['will-quit']();
  assert.deepEqual(leftAtClose, [{ pid: 7 }]);
});

// node-pty is loaded with `spawn.js`, so a terminal's start is read and not run.
test('a terminal\'s CLI gets its job, and its own end lets go of it', () => {
  const spawnSrc = stripComments(fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'terminal', 'spawn.js'), 'utf8'));
  assert.match(spawnSrc, /if \(launchBackend && !launchBackend\.transport && !launchBackend\.sharedDescendants\) session\._job = followTerminal\(ptyProcess, \{ log: ctx\.log, isSharedHelper: ctx\.backends\.isSharedHelper \}\);/);
  assert.match(spawnSrc, /onExit\(\(\{ exitCode \}\) => \{[^}]{0,200}if \(session\._job\) session\._job\.release\(\);/);
  assert.match(spawnSrc, /sharedDescendants: !!backend\.sharedDescendants,\s*isSharedHelper: ctx\.backends\.isSharedHelper,/, 'and one on a pipe hears both');
});

// --- the module itself ---

const native = loadNative();
const CLI = path.join(__dirname, 'fixtures', 'job-cli.js');
const real = { skip: !native && 'native/session-job is built on Windows only' };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** A stand-in for a CLI (`test/fixtures/job-cli.js`). `go()` lets it start its programs and answers their pids. */
function cli(t, mode, env = {}) {
  const child = spawn(process.execPath, [CLI, mode], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, cwd: os.tmpdir(), env: { ...process.env, ...env } });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(() => child.kill());
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const go = async () => {
    child.stdin.write('go\n');
    await until(() => out.includes('\n'), 'the stand-in has started its programs');
    const pids = JSON.parse(out);
    t.after(() => { for (const pid of pids) if (alive(pid)) process.kill(pid); });
    return pids;
  };
  return { child, exited, go };
}

test('module: a program whose own parent has ended is still in the job, and one of somebody else never is', real, async (t) => {
  const other = spawn(process.execPath, [CLI, 'idle'], { stdio: 'ignore', windowsHide: true });
  t.after(() => other.kill());
  const { child, exited, go } = cli(t, 'orphan');
  const job = native.open(child.pid);
  const [step, left] = await go();
  assert.deepEqual([alive(step), alive(left)], [false, true]);
  assert.ok(native.members(job).includes(left));
  assert.ok(!native.members(job).includes(other.pid));
  await openJob(child.pid, { api: { ...native, open: () => job } }).endNow();
  await exited;
  await until(() => !alive(left), 'the program that was left has ended');
  assert.equal(alive(other.pid), true);
});

test('module: a program is told by its command line, and a shared one stays', real, async (t) => {
  const { child, exited, go } = cli(t, 'orphan');
  const job = openJob(child.pid, { isSharedHelper: (line) => line.includes('job-cli.js') && line.endsWith('idle') });
  const [, left] = await go();
  await job.endNow();
  await exited;
  assert.equal(alive(left), true);
  assert.equal(native.commandLine(999999999), null);
});

test('module: what a CLI on a pipe has left runs on after the app, and the app\'s own programs end with it', real, async (t) => {
  const { exited, go } = cli(t, 'app');
  const [left, own] = await go();
  await exited;
  await until(() => !alive(own), 'the app\'s own program has ended');
  assert.equal(alive(left), true);
});

/** The stand-in as a session on a pipe, started by the app's own code. Resolves with its handle and the pid of the program it has left. */
async function pipeSession(t, over = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-job-'));
  const out = path.join(dir, 'pids.json');
  // The harness sets the module up; the session under test is started beside its own, for the parameters it does not know.
  const own = harness();
  t.after(() => own.proc.kill());
  const proc = agentRpc.start({ tag: 'session-job', rpc: require('../src/backends/pi-native').rpc, command: process.execPath, args: [CLI], cwd: os.tmpdir(), env: { ...process.env, JOB_MODE: 'orphan', JOB_OUT: out }, label: 'Fake', ...over });
  t.after(() => proc.kill());
  const read = () => { try { return JSON.parse(fs.readFileSync(out, 'utf8')); } catch { return null; } };
  await until(read, 'the stand-in has started its programs');
  const [, left] = read();
  t.after(() => { if (alive(left)) process.kill(left); fs.rmSync(dir, { recursive: true, force: true }); });
  return { proc, left, exited: new Promise((resolve) => { proc.onExit(resolve); }) };
}

test('module: a session on a pipe takes along what it started, but a shared server', real, async (t) => {
  const plain = await pipeSession(t);
  const shared = await pipeSession(t, { isSharedHelper: (line) => line.endsWith('idle') });
  const spared = await pipeSession(t, { sharedDescendants: true });
  for (const s of [plain, shared, spared]) s.proc.kill();
  await Promise.all([plain, shared, spared].map((s) => s.exited));
  await until(() => !alive(plain.left), 'the program has ended');
  await settled(5000);
  assert.deepEqual([alive(shared.left), alive(spared.left)], [true, true]);
});

test('module: a program with a window stays with what it started, all else ends', real, async (t) => {
  const { child, exited, go } = cli(t, 'window');
  let handle;
  const job = openJob(child.pid, { api: { ...native, open: (pid) => { handle = native.open(pid); return handle; } } });
  const [plain, window, under, host] = await go();
  const consoles = native.members(handle).filter((pid) => /conhost\.exe/i.test(native.commandLine(pid) || ''));
  assert.ok(consoles.length > 0);
  await job.endNow();
  await exited;
  await until(() => !alive(plain), 'the program without a window has ended');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual([alive(window), alive(under), alive(host)], [true, true, true]);
  assert.deepEqual(consoles.map(alive), consoles.map(() => true), 'with their consoles');
});

test('module: of what a window was started through only a Node program right above it stays', real, async (t) => {
  const { child, exited, go } = cli(t, 'window', { JOB_SHELL: '1' });
  const job = openJob(child.pid);
  const [, window, , host] = await go();
  await job.endNow();
  await exited;
  await until(() => !alive(host), 'the Node program above the shell has ended');
  assert.equal(alive(window), true);
});

// Started without a shell it has no such time, with or without a job: node-pty ends it with the terminal (measured).
test('module: a CLI below a shell gets its time to write when its terminal closes', real, async (t) => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'session-job-')), 'written.json');
  t.after(() => fs.rmSync(path.dirname(out), { recursive: true, force: true }));
  const terminal = require('node-pty').spawn('cmd.exe', `/d /s /c ""${process.execPath}" "${CLI}" writer"`, { cwd: os.tmpdir(), env: { ...process.env, JOB_OUT: out }, useConptyDll: true });
  let seen = '';
  terminal.onData((d) => { seen += d; });
  const session = { exited: false, pty: terminal, _job: followTerminal(terminal) };
  await until(() => seen.includes('ready'), 'the CLI runs');
  stopSession(session, 'x', { timeline: { recordLifecycle() {} }, reason: 'x' });
  await settled(10000);
  assert.equal(fs.existsSync(out), true);
});

test('module: a pid that nobody has gives no job', real, () => {
  assert.equal(native.open(999999999), null);
  assert.equal(native.open(0), null);
  assert.deepEqual(native.members({}), []);
});
