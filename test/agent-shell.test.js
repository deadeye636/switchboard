'use strict';
// `src/app/agent-shell.js` (#786): one shell line run to completion with no terminal, and the arguments each
// shell family is started with for it (`commandArgs` in `src/app/terminal/shell-profiles.js`).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runShellLine } = require('../src/app/agent-shell');
const { listProcesses } = require('../src/app/shell-line-tree');
const { loadNative } = require('../src/app/session-job');
const { commandArgs } = require('../src/app/terminal/shell-profiles');

const SHELL = process.platform === 'win32' ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh';
const LONG = process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30';

test('a login shell, never an interactive one: there is no terminal behind it', () => {
  assert.deepEqual(commandArgs('/bin/bash', 'ls -la'), { args: ['-l', '-c', 'ls -la'], verbatim: false });
  assert.deepEqual(commandArgs('/usr/bin/zsh', 'ls'), { args: ['-l', '-c', 'ls'], verbatim: false });
  assert.deepEqual(commandArgs('/usr/bin/fish', 'ls'), { args: ['-l', '-c', 'ls'], verbatim: false });
  assert.deepEqual(commandArgs('wsl.exe', 'ls', '/work'), { args: ['--cd', '/work', '--', 'bash', '-l', '-c', 'ls'], verbatim: false });
});

test('cmd gets the line quoted the way Node quotes `shell: true`, and verbatim', { skip: process.platform !== 'win32' && 'cmd exists only on Windows' }, () => {
  assert.deepEqual(commandArgs('cmd.exe', 'echo "a b"'), { args: ['/d', '/s', '/c', '"echo "a b""'], verbatim: true });
});

test('off Windows, a shell of no known family takes `-c`, never cmd\'s arguments', { skip: process.platform === 'win32' && 'the fallback there is cmd' }, () => {
  assert.deepEqual(commandArgs('/bin/dash', 'ls'), { args: ['-c', 'ls'], verbatim: false });
});

test('PowerShell gets the line encoded inside a script that keeps its output plain', () => {
  const { args, verbatim } = commandArgs('pwsh.exe', 'Write-Output "it\'s"');
  assert.equal(verbatim, false);
  assert.deepEqual(args.slice(0, 6), ['-NoLogo', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand']);
  const script = Buffer.from(args[6], 'base64').toString('utf16le');
  assert.ok(script.includes('\nWrite-Output "it\'s"\n'), 'the line itself, untouched');
  assert.match(script, /\$ProgressPreference = 'SilentlyContinue'/);
});

// Measured on both editions (#786): with the streams redirected, PowerShell wrote CLIXML to stderr and exited 1
// for a native command's 3. Run for real where PowerShell exists.
for (const ps of ['powershell.exe', 'pwsh.exe']) {
  test(`${ps}: plain errors and the line's own exit code`, { skip: process.platform !== 'win32' && 'Windows PowerShell editions' }, async (t) => {
    // The lines are independent, so they run at once. A login shell loads the user's profile, and Windows PowerShell
    // took 18 s per start on one machine: six in a row ran this file past the suite's cap.
    const line = (command) => runShellLine({ command, cwd: os.tmpdir(), shellPath: ps, env: process.env }).done;
    const [ok, code, err, warn, host, thrown] = await Promise.all([
      line('Write-Output ok'),
      line('cmd /c exit 3'),
      line('Get-Item C:\\no-such-item-786'),
      line('cmd /c "echo warn 1>&2"'),
      line('Write-Host hosttext; Write-Warning careful'),
      line('throw "boom-786"'),
    ]);
    if (ok.failed) { t.skip(`${ps} is not installed`); return; }
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.stderr, '', 'no progress record');
    assert.equal(code.exitCode, 3);
    assert.equal(err.exitCode, 1);
    assert.match(err.stderr, /no-such-item-786/);
    assert.doesNotMatch(err.stderr, /CLIXML|\u001b\[/, 'text, not CLIXML or escape codes');
    assert.equal(warn.exitCode, 0, 'a native command writing to stderr has not failed');
    assert.match(host.stdout, /hosttext/);
    assert.match(host.stderr, /^WARNING: careful/);
    assert.equal(thrown.exitCode, 1);
    for (const r of [host, thrown]) assert.doesNotMatch(r.stdout + r.stderr, /CLIXML|\u001b\[/);
  });
}

test('a line runs in its directory and reports what it wrote and its exit code', async () => {
  const seen = [];
  const run = runShellLine({ command: 'echo out-here && exit 4', cwd: os.tmpdir(), shellPath: SHELL, env: process.env, onOutput: (text) => seen.push(text) });
  const r = await run.done;
  assert.match(r.stdout, /out-here/);
  assert.equal(r.exitCode, 4);
  assert.equal(r.cancelled, false);
  assert.equal(r.failed, false);
  assert.ok(seen.length >= 1 && /out-here/.test(seen[seen.length - 1]), 'the output was handed on as it came');
});

test('stop ends a running line and says it was stopped', async () => {
  const run = runShellLine({ command: LONG, cwd: os.tmpdir(), shellPath: SHELL, env: process.env });
  setTimeout(() => run.stop(), 300);
  const started = Date.now();
  const r = await run.done;
  assert.equal(r.cancelled, true);
  assert.ok(Date.now() - started < 20000, 'well before the command would have ended by itself');
});

// #983, #988: the shell of `server &` ends at once and its child holds the output. `taskkill /T` finds nothing then. With the native module
// the line has a job. Without it the process list is followed, and the `sleep` under Git Bash gives that the time for a look while the
// second bash lives (the header of `src/app/shell-line-tree.js` has that limit).
const JOBS = loadNative();
const GIT_BASH = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : null;
const BACKGROUND = process.platform === 'win32'
  ? [['cmd', SHELL, 'start /b ping -n 60 127.0.0.1'], ['Git Bash', GIT_BASH, `ping -n 60 127.0.0.1 &${JOBS ? '' : ' sleep 3'}`],
    ['PowerShell', path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), 'Start-Process -NoNewWindow ping -ArgumentList "-n 60 127.0.0.1"']]
  : [['sh', SHELL, 'sleep 60 &']];
const pidOf = async (run) => {
  for (const end = Date.now() + 20000; !run.pid;) {
    assert.ok(Date.now() < end, 'the shell runs');
    await new Promise((r) => setTimeout(r, 5));
  }
  return run.pid;
};
for (const [name, shellPath, command] of BACKGROUND) {
  test(`${name}: stop ends what the shell left running after its own end`, { skip: !fs.existsSync(shellPath) && 'not installed' }, async (t) => {
    if (process.platform === 'win32' && !JOBS && !(await listProcesses()).length) { t.skip('no process list on this machine'); return; }
    const started = Date.now();
    const run = runShellLine({ command, cwd: os.tmpdir(), shellPath, env: process.env });
    t.after(() => run.stop());
    let over = false;
    run.done.then(() => { over = true; });
    const pid = await pidOf(run);
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    while (alive() && Date.now() - started < 30000) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(over, false, 'the child still holds the output');
    run.stop();
    assert.equal((await run.done).cancelled, true);
    assert.ok(Date.now() - started < 40000, 'before the child would have ended by itself, after 59 s');
  });
}

// #988: what made Stop miss a program before the line had a job. The first list came too late or empty.
test('Stop needs no process list where a line has a job', { skip: !JOBS && 'needs native/session-job' }, async (t) => {
  const file = require.resolve('../src/app/agent-shell');
  const kept = require.cache[file];
  t.after(() => { require.cache[file] = kept; });
  t.mock.method(require('../src/app/shell-line-tree'), 'listProcesses', async () => []);
  delete require.cache[file];
  const run = require('../src/app/agent-shell').runShellLine({ command: 'start /b ping -n 60 127.0.0.1', cwd: os.tmpdir(), shellPath: SHELL, env: process.env });
  const pid = await pidOf(run);
  for (const end = Date.now() + 20000; Date.now() < end;) {
    try { process.kill(pid, 0); } catch { break; }
    await new Promise((r) => setTimeout(r, 20));
  }
  const stopped = Date.now();
  run.stop();
  assert.equal((await run.done).cancelled, true);
  assert.ok(Date.now() - stopped < 20000, 'before the child would have ended by itself');
});

test('Stop on a line spares no program with a window, and a refused job is logged', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const WINDOW = 999999999;
  const never = [];
  let run;
  const jobApi = {
    open: () => ({}),
    members: () => [run.pid, WINDOW],
    commandLine: () => null,
    end: (_job, clis) => { never.push(clis); try { process.kill(run.pid); } catch { /* it has ended */ } return { ended: 1, kept: [] }; },
  };
  run = runShellLine({ command: 'ping -n 3 127.0.0.1', cwd: os.tmpdir(), shellPath: SHELL, env: process.env, jobApi });
  run.stop();
  assert.equal((await run.done).cancelled, true);
  assert.deepEqual(never[0], [run.pid, WINDOW]);
  const warned = [];
  await runShellLine({ command: 'echo x', cwd: os.tmpdir(), shellPath: SHELL, env: process.env, jobApi: { open: () => null }, log: { warn: (m) => warned.push(m) } }).done;
  assert.match(warned.join(), /no job/);
});

test('what a line leaves without its output runs on when nobody stops it, also after a late Stop', { skip: !JOBS && 'needs native/session-job' }, async (t) => {
  const program = `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' }); console.log(String(c.pid)); c.unref();`;
  const run = runShellLine({ command: `"${process.execPath}" -e "${program}"`, cwd: os.tmpdir(), shellPath: SHELL, env: process.env });
  const r = await run.done;
  const left = Number(r.stdout);
  t.after(() => { try { process.kill(left); } catch { /* it has ended */ } });
  assert.deepEqual([r.exitCode, r.cancelled, left > 0], [0, false, true], r.stderr);
  run.stop();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(process.kill(left, 0), true);
});

test('without the native module, what the shell started is followed and Stop ends what is left', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const tree = require('../src/app/shell-line-tree');
  const file = require.resolve('../src/app/agent-shell');
  const kept = require.cache[file];
  t.after(() => { require.cache[file] = kept; });
  const calls = [];
  let over;
  t.mock.method(tree, 'listProcesses', async () => [{ pid: 1, ppid: 0, name: 'x' }]);
  t.mock.method(tree, 'followShellLine', (pid, before) => {
    calls.push(`follow ${before.length}`);
    return { look() {}, shellEnded() { calls.push('ended'); over(); }, endLeft() { calls.push('endLeft'); }, close() { calls.push('close'); } };
  });
  const ended = new Promise((resolve) => { over = resolve; });
  delete require.cache[file];
  // The child holds the output for 3 s, so the line is still running at the Stop.
  const run = require('../src/app/agent-shell').runShellLine({ command: 'start /b ping -n 4 127.0.0.1', cwd: os.tmpdir(), shellPath: SHELL, env: process.env, jobApi: null });
  await ended;
  run.stop();
  assert.equal((await run.done).cancelled, true);
  assert.deepEqual(calls, ['follow 1', 'ended', 'endLeft', 'close']);
});

test('without the native module, a line stopped before its shell runs never runs', { skip: process.platform !== 'win32' && 'elsewhere the shell starts at once' }, async () => {
  const run = runShellLine({ command: 'echo ran', cwd: os.tmpdir(), shellPath: SHELL, env: process.env, jobApi: null });
  run.stop();
  const r = await run.done;
  assert.deepEqual([r.cancelled, r.failed, r.stdout], [true, false, '']);
  assert.equal(run.pid, null);
});

test('a stop that did not end the line can be repeated', async (t) => {
  const childProcess = require('node:child_process');
  const file = require.resolve('../src/app/agent-shell');
  const kept = require.cache[file];
  t.after(() => { require.cache[file] = kept; });
  // The first kill is lost, on either platform.
  let kills = 0;
  const { execFile } = childProcess;
  const { kill } = process;
  t.mock.method(childProcess, 'execFile', (exe, args, opts, cb) => (exe === 'taskkill' && !kills++ ? execFile(process.execPath, ['-e', ''], opts, cb) : execFile(exe, args, opts, cb)));
  t.mock.method(process, 'kill', (pid, signal) => (signal === 'SIGTERM' && !kills++ ? true : kill.call(process, pid, signal)));
  delete require.cache[file];
  const run = require('../src/app/agent-shell').runShellLine({ command: LONG, cwd: os.tmpdir(), shellPath: SHELL, env: process.env, jobApi: null });
  t.after(() => run.stop());
  const started = Date.now();
  await pidOf(run);
  run.stop();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(kills, 1);
  run.stop();
  assert.equal((await run.done).cancelled, true);
  assert.equal(kills, 2);
  assert.ok(Date.now() - started < 20000, 'well before the command would have ended by itself');
});

test('a shell that cannot be started is a failed line, not a throw', async () => {
  const run = runShellLine({ command: 'echo x', cwd: os.tmpdir(), shellPath: 'no-such-shell-anywhere', env: process.env });
  const r = await run.done;
  assert.equal(r.failed, true);
});
