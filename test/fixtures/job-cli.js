'use strict';
// Stands in for a CLI in `test/session-job.test.js` (Windows). Starts programs once it is told to on stdin, prints their pids as one line of
// JSON and waits. As `idle` it is one of those programs. `JOB_MODE` and `JOB_OUT` (a file) stand in for the argument and the output where a
// runtime protocol has them.
//
//   orphan   a step that starts a program and ends: [step, program]
//   app      stands in for the app: a CLI of its own (`orphan`) that ends by itself, and a program of the app: [program the CLI left, own]
//   window   a program without a window, and one with a window that a Node program has started and that has started another one, as an
//            `npm start` does it: [plain, window, under, the Node program]. With `JOB_SHELL` there is a shell between the last two
//   writer   a CLI in a terminal that takes 1.5 s to write a file (`JOB_OUT`) after its terminal was closed
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [, self, mode = process.env.JOB_MODE] = process.argv;
const idle = (options) => spawn(process.execPath, [self, 'idle'], { stdio: 'ignore', windowsHide: true, detached: true, ...options });
const say = (value) => (mode === 'step' || !process.env.JOB_OUT ? process.stdout.write(`${JSON.stringify(value)}\n`) : fs.writeFileSync(process.env.JOB_OUT, JSON.stringify(value)));

// Minimised, so that it is in nobody's way.
const FORM = `Add-Type -AssemblyName System.Windows.Forms
$form = New-Object Windows.Forms.Form
$form.Text = 'session-job test'
$form.WindowState = 'Minimized'
$under = Start-Process -FilePath $env:JOB_NODE -ArgumentList ('"' + $env:JOB_SELF + '"'), 'idle' -WindowStyle Hidden -PassThru
$form.add_Shown({ [Console]::Out.WriteLine('[' + $PID + ',' + $under.Id + ']'); [Console]::Out.Flush() })
[Windows.Forms.Application]::Run($form)`;

function readLine(child, then) {
  let text = '';
  child.stdout.on('data', (d) => { text += d; if (text.includes('\n')) { child.stdout.removeAllListeners('data'); child.stdout.resume(); then(JSON.parse(text)); } });
}

const MODES = {
  orphan() {
    const step = spawn(process.execPath, [self, 'step'], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    readLine(step, (pid) => step.once('exit', () => say([step.pid, pid])));
  },
  app() {
    const { openJob, leave } = require('../../src/app/session-job');
    const cli = spawn(process.execPath, [self, 'orphan'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    const job = openJob(cli.pid);
    const own = idle({ detached: false });
    cli.stdin.write('go\n');
    readLine(cli, ([, left]) => {
      cli.once('exit', () => { job.release(); say([left, own.pid]); leave(); process.exit(); });
      cli.kill();
    });
  },
  window() {
    const plain = idle();
    // Through a shell, as a CLI's shell tool does it.
    const shell = spawn('cmd.exe', ['/d', '/s', '/c', `""${process.execPath}" "${self}" host"`],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: true, env: { ...process.env, JOB_NODE: process.execPath, JOB_SELF: self } });
    readLine(shell, ([window, under, host]) => say([plain.pid, window, under, host]));
  },
};

if (mode === 'writer') {
  process.on('SIGHUP', () => setTimeout(() => { say('written'); process.exit(); }, 1500));
  setInterval(() => {}, 1000);
  console.log('ready');
} else if (mode === 'host') {
  const form = Buffer.from(FORM, 'utf16le').toString('base64');
  const command = ['powershell.exe', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', form];
  if (process.env.JOB_SHELL) command.unshift('cmd.exe', '/d', '/s', '/c');
  const window = spawn(command[0], command.slice(1), { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  readLine(window, ([pid, under]) => say([pid, under, process.pid]));
} else if (mode === 'step') {
  const program = idle();
  program.unref();
  say(program.pid);
} else {
  if (MODES[mode]) process.stdin.once('data', MODES[mode]);
  setInterval(() => {}, 1000);
}
