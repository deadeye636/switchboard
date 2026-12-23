#!/usr/bin/env node
'use strict';

// Does `codex queue --thread <id> --message <text>` reach a terminal Codex that is running (#912)? For a real Codex TUI in a
// PTY, in a Codex home of its own, a message is queued from a second process and the session's rollout is read for the
// turn it starts:
//   new       a new session, idle: queued as is, and once more with `--resume` when that started nothing
//   busy      a new session, queued while a turn is writing
//   resumed   a session opened with `codex resume <id>`, idle
//   nodaemon  a new session started with `--no-daemon`, idle
//   override  a new session started with a `-c` key, as the app starts one with its MCP servers, idle; without and with a
//             daemon running in that home
// Per message: the exit code of `codex queue`, whether the text arrived as a user message, after how long, and the reply; and
// whether the TUI drew the reply, because a turn another process runs would be in the rollout and not on the screen.
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-codex-queue.js --home=<dir> [--case=<name>] [--model=<id>]
//
// Electron as node, because node-pty here is built for Electron's ABI. <dir> needs a login of its own, made once with
// `node scripts/measure-login.js codex --home=<dir>`. Each case costs two or three short turns on the smallest model. The daemon
// a case may leave behind is stopped at the end, in that home only. Prints no paths.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pty = require('node-pty');
const { measureHomeOrExit } = require('./measure-login');
const { findOnPath } = require('../src/backends/file-store');

const args = process.argv.slice(2);
const opt = (name, dflt = null) => { const hit = args.find((a) => a.startsWith(`--${name}=`)); return hit ? hit.slice(name.length + 3) : dflt; };
const base = opt('home') ? path.resolve(opt('home')) : null;
const MODEL = opt('model', 'gpt-6-luna');
const CASES = ['new', 'busy', 'resumed', 'nodaemon', 'override'];
const only = opt('case');
if (!base || !/^[\w.-]+$/.test(MODEL) || (only && !CASES.includes(only))) {
  console.error(`Usage: ELECTRON_RUN_AS_NODE=1 electron scripts/measure-codex-queue.js --home=<dir> [--case=${CASES.join('|')}] [--model=<id>]`);
  process.exit(1);
}
const home = measureHomeOrExit('codex', base);
const work = path.join(base, 'queue-work');
fs.mkdirSync(work, { recursive: true });
// The folder is marked trusted in this home and the update check is off, so the TUI does not stop at either question.
fs.writeFileSync(path.join(home, 'config.toml'), `model = '${MODEL}'\nmodel_reasoning_effort = 'low'\ncheck_for_update_on_startup = false\n\n[projects.'${work}']\ntrust_level = "trusted"\n`);

const env = {};
for (const [k, v] of Object.entries(process.env)) if (!/^ELECTRON_RUN_AS_NODE$|^CODEX_|^OPENAI_/.test(k)) env[k] = v;
env.CODEX_HOME = home;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, step = 500) {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) return null; await wait(step); }
}
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '');
const hidePaths = (s) => s.replace(/\S*[\\/]\S*/g, '<path>');

// The native program behind the npm shim: a `.cmd` needs a shell, and a shell would read the message text.
function codexProgram() {
  const exe = findOnPath('codex');
  if (!exe) { console.error('codex not found on PATH'); process.exit(1); }
  if (!/\.cmd$/i.test(exe)) return { file: exe, pre: [] };
  return { file: findOnPath('node'), pre: [path.join(path.dirname(exe), 'node_modules', '@openai', 'codex', 'bin', 'codex.js')] };
}
const codex = codexProgram();

function run(argv, ms = 60000) {
  return new Promise((resolve) => {
    const child = spawn(codex.file, [...codex.pre, ...argv], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    const timer = setTimeout(() => child.kill(), ms);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: e.code, out }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out: hidePaths(strip(out)).trim().slice(0, 200) }); });
  });
}

function rollouts() {
  const out = [];
  const walk = (d) => {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/^rollout-.*\.jsonl$/.test(e.name)) out.push(f); }
  };
  walk(path.join(home, 'sessions'));
  return out;
}
const idOf = (file) => (/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.exec(file) || [])[1];

/** What the rollout holds of the talk: user and agent messages and the ends of turns, in order. */
function talk(file) {
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== 'event_msg' || !o.payload) continue;
    const p = o.payload;
    const words = () => (p.item.content || []).map((c) => (c && c.text) || '').join(' ');
    if (p.type === 'item_completed' && p.item && p.item.type === 'UserMessage') out.push({ kind: 'user', text: words() });
    else if (p.type === 'item_completed' && p.item && p.item.type === 'AgentMessage') out.push({ kind: 'agent', text: words() });
    else if (p.type === 'task_complete' || p.type === 'turn_complete') out.push({ kind: 'end' });
  }
  return out;
}
const ends = (file) => talk(file).filter((e) => e.kind === 'end').length;

function openTui(argv) {
  const p = pty.spawn(codex.file, [...codex.pre, ...argv], { name: 'xterm-256color', cols: 120, rows: 40, cwd: work, env });
  const tui = { screen: '', exited: null, kill: () => { try { p.kill(); } catch { /* gone */ } } };
  p.onData((d) => { tui.screen += d; if (d.includes('\x1b[6n')) p.write('\x1b[1;1R'); });
  p.onExit(({ exitCode }) => { tui.exited = exitCode; });
  return tui;
}
const tail = (tui) => hidePaths(strip(tui.screen)).replace(/\s+/g, ' ').slice(-300);

let n = 0;
/** Queue one message and watch for it. -> true when it was answered. */
async function queueAndWatch(label, tui, file, extra = [], ms = 45000) {
  const word = `PLUM${++n}`;
  const text = `Reply with the single word ${word}.`;
  const t0 = Date.now();
  const seenBefore = tui.screen.length;
  const queue = () => run(['queue', '--thread', idOf(file), '--message', text, ...extra]);
  let q = await queue();
  if (q.code !== 0) { console.log(`  ${label}: codex queue refused, exit ${q.code}: "${q.out}"; once more after 5 s`); await wait(5000); q = await queue(); }
  console.log(`  ${label}: codex queue exit ${q.code} after ${((Date.now() - t0) / 1000).toFixed(1)}s${q.out ? `, said "${q.out.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')}"` : ''}`);
  const arrived = await until(() => talk(file).some((e) => e.kind === 'user' && e.text.includes(word)), ms);
  const tArrived = ((Date.now() - t0) / 1000).toFixed(1);
  if (!arrived) { console.log(`  ${label}: no turn within ${ms / 1000}s; TUI ${tui.exited === null ? 'running' : `exited ${tui.exited}`}`); return false; }
  const reply = await until(() => { const l = talk(file); const i = l.findIndex((e) => e.kind === 'user' && e.text.includes(word)); return l.slice(i).find((e) => e.kind === 'agent'); }, 45000);
  await wait(2000);
  const drawn = (strip(tui.screen.slice(seenBefore)).match(new RegExp(word, 'g')) || []).length;
  // The TUI draws a word in pieces, so one hit can be the request alone; the screen's end shows the reply then.
  console.log(`  ${label}: a turn started after ${tArrived}s; reply ${JSON.stringify(reply ? reply.text.slice(0, 60) : null)}; the word was drawn ${drawn} time(s) in the TUI`);
  if (drawn < 2) console.log(`  ${label}: screen ends with: ${tail(tui)}`);
  return true;
}

async function newSession(prompt, extra = [], retry = true) {
  const known = new Set(rollouts());
  const tui = openTui([...extra, '--model', MODEL, prompt]);
  const file = await until(() => rollouts().find((f) => !known.has(f)) || tui.exited !== null, 60000);
  // A fresh daemon can fail its first start (docs/backend-formats.md); the next one works.
  if (file === true && retry) { console.log(`  the TUI ended at once (exit ${tui.exited}), as with a fresh daemon; once more`); return newSession(prompt, extra, false); }
  if (!file || file === true) { console.log(`  the TUI wrote no session; exit ${tui.exited}; screen: ${tail(tui)}`); tui.kill(); return null; }
  return { tui, file };
}
async function idle(s) {
  if (await until(() => ends(s.file) > 0, 60000)) { await wait(2000); return true; }
  console.log(`  the first turn did not end; screen: ${tail(s.tui)}`);
  return false;
}

const CASE = {
  async new() {
    const s = await newSession('Reply with the single word READY.');
    if (!s) return;
    if (await idle(s) && !(await queueAndWatch('idle', s.tui, s.file))) await queueAndWatch('idle, --resume', s.tui, s.file, ['--resume']);
    s.tui.kill();
  },
  async busy() {
    const s = await newSession('Write the numbers from 1 to 1500, one per line, and nothing else.');
    if (!s) return;
    await wait(1500);
    console.log(`  queued with ${ends(s.file)} turn(s) ended`);
    await queueAndWatch('busy', s.tui, s.file, [], 90000);
    console.log(`  order in the rollout: ${talk(s.file).map((e) => e.kind).join(' ')}`);
    s.tui.kill();
  },
  async resumed() {
    const first = await newSession('Reply with the single word READY.');
    if (!first) return;
    const ok = await idle(first);
    first.tui.kill();
    if (!ok) return;
    await wait(15000);   // a thread stays held for a moment after its TUI ended (docs/backend-formats.md)
    const tui = openTui(['resume', idOf(first.file)]);
    await wait(12000);
    if (tui.exited !== null || !/READY/.test(strip(tui.screen)) || /open in another app/i.test(strip(tui.screen))) console.log(`  the resume did not come up; exit ${tui.exited}; screen: ${tail(tui)}`);
    else await queueAndWatch('resumed, idle', tui, first.file);
    tui.kill();
  },
  async nodaemon() {
    const s = await newSession('Reply with the single word READY.', ['--no-daemon']);
    if (!s) return;
    if (await idle(s)) await queueAndWatch('no daemon, idle', s.tui, s.file);
    s.tui.kill();
  },
  async override() {
    for (const daemon of ['stop', 'start']) {
      const d = await run(['app-server', 'daemon', daemon]);
      console.log(`  daemon ${daemon}: exit ${d.code}`);
      const s = await newSession('Reply with the single word READY.', ['-c', 'mcp_servers.probe.url="http://127.0.0.1:9/mcp"']);
      if (!s) continue;
      if (await idle(s)) await queueAndWatch(`-c key, daemon ${daemon === 'start' ? 'running' : 'stopped before'}`, s.tui, s.file);
      s.tui.kill();
      await wait(2000);
    }
  },
};

(async () => {
  console.log(`${(await run(['--version'])).out}, model ${MODEL}`);
  for (const name of only ? [only] : CASES) {
    console.log(name);
    await CASE[name]();
    await wait(2000);
  }
  const d = await run(['app-server', 'daemon', 'stop']);
  console.log(`daemon stop: exit ${d.code}`);
  process.exit(0);
})().catch((err) => { console.error(hidePaths(String(err && err.message))); process.exit(1); });
