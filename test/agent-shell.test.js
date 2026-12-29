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

// #983: the shell of `server &` ends at once and its child holds the output. `taskkill /T` finds nothing then. The `sleep` under Git Bash
// gives a busy machine the time for a look while the second bash lives (the header of `src/app/shell-line-tree.js` has that limit).
const GIT_BASH = process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : null;
const BACKGROUND = process.platform === 'win32'
  ? [['cmd', SHELL, 'start /b ping -n 60 127.0.0.1'], ['Git Bash', GIT_BASH, 'ping -n 60 127.0.0.1 & sleep 3']]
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
    if (process.platform === 'win32' && !(await listProcesses()).length) { t.skip('no process list on this machine'); return; }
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

test('a line stopped before its shell runs never runs', { skip: process.platform !== 'win32' && 'elsewhere the shell starts at once' }, async () => {
  const run = runShellLine({ command: 'echo ran', cwd: os.tmpdir(), shellPath: SHELL, env: process.env });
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
  const run = require('../src/app/agent-shell').runShellLine({ command: LONG, cwd: os.tmpdir(), shellPath: SHELL, env: process.env });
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
