#!/usr/bin/env node
'use strict';

// Does Claude fire `SessionStart` from a `--settings` FILE, the way the app hands its binding hooks over
// (`src/backends/claude/live-binding.js`)? Registers it as `command` and as `http` beside `SessionEnd`,
// `UserPromptSubmit` and `Stop`, and prints every hook that arrived, with its source or reason and session id:
//   - print:    a new session and a resume of it (two short turns on the smallest model, in --cwd);
//   - terminal: a new session, then `/clear` typed into it (a real PTY, no turn, in --project).
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-claude-session-start.js \
//     --project <a folder Claude already trusts> --cwd <a scratch folder> <claude executable>
//
// Electron as node, because node-pty here is built for Electron's ABI. It uses the login the CLI has and copies
// nothing. The settings file and the hook logs go into --cwd; the runs leave their sessions in Claude's store.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pty = require('node-pty');

const MODEL = 'claude-haiku-4-5';
const EVENTS = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Stop'];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE|^ANTHROPIC|^ELECTRON_RUN_AS_NODE/.test(k)) env[k] = v;
  return env;
}

const describe = (channel, raw) => {
  try {
    const o = JSON.parse(raw);
    return `${channel}:${o.hook_event_name}${o.source || o.reason ? `(${o.source || o.reason})` : ''} ${String(o.session_id).slice(0, 8)}`;
  } catch { return `${channel}:unreadable`; }
};

async function main() {
  const args = process.argv.slice(2);
  const take = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args.splice(i, 2)[1] : null; };
  const projectArg = take('--project');
  const cwdArg = take('--cwd');
  const exe = args[0];
  if (!projectArg || !cwdArg || !exe) {
    console.error('usage: ELECTRON_RUN_AS_NODE=1 electron scripts/measure-claude-session-start.js --project <trusted folder> --cwd <scratch folder> <claude executable>');
    process.exit(2);
  }
  // Absolute: the children run in these folders and are handed paths built from them.
  const project = path.resolve(projectArg);
  const cwd = path.resolve(cwdArg);
  fs.mkdirSync(cwd, { recursive: true });
  const posted = {}; // run label -> what arrived over http
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { (posted[req.url.slice(1)] ||= []).push(describe('http', body)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // One command log and one URL per run, so a late hook of one run is not read as the next one's.
  const settingsFor = (label) => {
    const log = path.join(cwd, `hooks-${label}.log`);
    const writer = path.join(cwd, 'hook-writer.js');
    fs.writeFileSync(log, '');
    fs.writeFileSync(writer, "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>require('fs').appendFileSync(process.argv[2],s.replace(/\\n/g,' ')+'\\n'));\n");
    const slash = (p) => p.replace(/\\/g, '/');
    const hooks = Object.fromEntries(EVENTS.map((e) => [e, [{ hooks: [
      { type: 'command', command: `node "${slash(writer)}" "${slash(log)}"` },
      { type: 'http', url: `${base}/${label}`, timeout: 3 },
    ] }]]));
    const file = path.join(cwd, `settings-${label}.json`);
    fs.writeFileSync(file, JSON.stringify({ hooks }));
    const commands = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => describe('command', l));
    return { file, arrived: () => [...commands(), ...(posted[label] || [])] };
  };
  // A run that failed must not read as "this hook does not fire": it is named, and the script exits 1.
  const report = (label, hooks, failure) => {
    if (failure) process.exitCode = 1;
    console.log(`${label}${failure ? `  RUN FAILED, says nothing about hooks: ${failure}` : ''}\n  ${hooks.join('\n  ') || 'no hook arrived'}`);
  };

  const print = async (label, extra) => {
    const s = settingsFor(label);
    const out = await new Promise((resolve) => {
      const child = spawn(exe, ['-p', '--model', MODEL, '--output-format', 'json', '--settings', s.file, ...extra, 'Reply with OK only.'],
        { cwd, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      let text = '';
      let err = '';
      const timer = setTimeout(() => child.kill(), 120000);
      child.stdout.on('data', (d) => { text += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => { clearTimeout(timer); resolve({ text, failure: `could not start (${e.code})` }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ text, failure: code === 0 ? null : `exit ${code} ${(err || text).trim().slice(-200)}` }); });
    });
    await wait(1500);
    report(`print, ${label}`, s.arrived(), out.failure);
    return out.failure ? null : (/"session_id":\s*"([^"]+)"/.exec(out.text) || [])[1] || null;
  };

  const id = await print('new', []);
  if (id) await print('resume', ['--resume', id]);
  else console.log('print, resume\n  skipped: the first run gave no session id');

  const s = settingsFor('terminal');
  const p = pty.spawn(exe, ['--model', MODEL, '--settings', s.file], { name: 'xterm-256color', cols: 120, rows: 40, cwd: project, env: cleanEnv() });
  p.onData(() => {});
  await wait(15000);
  const first = s.arrived();
  report('terminal, new', first, first.length ? null : 'no hook of any kind; is --project trusted and the CLI logged in?');
  p.write('/clear');
  await wait(1500);
  p.write('\r');
  await wait(8000);
  const later = s.arrived().filter((h) => !first.includes(h));
  report('terminal, after /clear', later, later.some((h) => h.includes('SessionEnd(clear)')) ? null : 'no SessionEnd(clear); the /clear did not run');
  try { p.kill(); } catch { /* gone */ }
  server.close();
}

main().then(() => process.exit(process.exitCode || 0), (err) => { console.error(err); process.exit(1); });
