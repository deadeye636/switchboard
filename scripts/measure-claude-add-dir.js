#!/usr/bin/env node
'use strict';

// What Claude does with an extra directory (`--add-dir`) the login has not trusted (#935). In a folder the login
// already trusts (`--project`) it reports, per Claude executable:
//   - interactive, new session (a real PTY, no input, so no turn): does the "Adding a new directory" question
//     appear, which hooks fired, which OSC sequences came;
//   - interactive, the same with a folder UNDER the project (a trusted parent): is it asked about;
//   - print mode with claude-native's argv (one short turn on the smallest model): does it ask, refuse or start, and
//     does the turn reach a file in the folder.
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-claude-add-dir.js \
//     --project <a folder Claude already trusts> --extra <a fresh folder outside it> <claude executable> [...]
//
// Electron as node, because node-pty here is built for Electron's ABI. The script writes a marker file and a
// subfolder into the two folders it is given, and a hook log into the project; it trusts nothing. The print case
// leaves one session in the project's store folder.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const pty = require('node-pty');

const MODEL = 'claude-haiku-4-5';
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE|^ANTHROPIC|^ELECTRON_RUN_AS_NODE/.test(k)) env[k] = v;
  return env;
}

function terminal(exe, project, extra) {
  const hookLog = path.join(project, 'sb-hooks.log');
  try { fs.unlinkSync(hookLog); } catch { /* first run */ }
  const hookCmd = `node -e "process.stdin.on('data',d=>require('fs').appendFileSync(${JSON.stringify(hookLog)},d+'\\n'))"`;
  const settings = JSON.stringify({ hooks: Object.fromEntries(['Notification', 'SessionStart', 'UserPromptSubmit', 'Stop']
    .map((e) => [e, [{ hooks: [{ type: 'command', command: hookCmd }] }]])) });
  return new Promise((resolve) => {
    const p = pty.spawn(exe, ['--model', MODEL, '--add-dir', extra, '--settings', settings], { name: 'xterm-256color', cols: 120, rows: 40, cwd: project, env: cleanEnv() });
    let out = '';
    p.onData((d) => { out += d; });
    setTimeout(() => {
      let hooks = [];
      try {
        hooks = fs.readFileSync(hookLog, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).hook_event_name; } catch { return '?'; } });
      } catch { /* none fired */ }
      const osc = [...new Set([...out.matchAll(/\x1b\](\d+);/g)].map((m) => m[1]))];
      try { p.kill(); } catch { /* gone */ }
      resolve(`asked=${/Adding\s*a\s*new\s*directory/i.test(strip(out).replace(/\s+/g, ' ')) || /Addinganewdirectory/.test(strip(out))} hooks=${JSON.stringify(hooks)} osc=${JSON.stringify(osc)}`);
    }, 20000);
  });
}

function print(exe, project, extra) {
  return new Promise((resolve) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', MODEL, `--add-dir=${extra}`];
    const child = spawn(exe, args, { cwd: project, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => child.kill(), 120000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      let init = null;
      let result = null;
      for (const l of out.split('\n')) {
        try { const o = JSON.parse(l); if (o.type === 'system' && o.subtype === 'init') init = o; if (o.type === 'result') result = o; } catch { /* not JSON */ }
      }
      resolve(`exit=${code} listed=${!!(init && (init.additional_directories || []).length)} result=${result ? `${result.subtype} "${String(result.result || '').slice(0, 40)}"` : 'none'}`);
    });
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'Read marker.txt in the additional directory and reply with its single word only, or NO-ACCESS.' } }) + '\n');
    child.stdin.end();
  });
}

async function main() {
  const args = process.argv.slice(2);
  const take = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args.splice(i, 2)[1] : null; };
  const project = take('--project');
  const extra = take('--extra');
  if (!project || !extra || !args.length) {
    console.error('usage: ELECTRON_RUN_AS_NODE=1 electron scripts/measure-claude-add-dir.js --project <trusted folder> --extra <fresh folder> <claude executable> [...]');
    process.exit(2);
  }
  fs.mkdirSync(extra, { recursive: true });
  fs.writeFileSync(path.join(extra, 'marker.txt'), 'EXTRA-MARKER\n');
  const under = path.join(project, 'sb-under');
  fs.mkdirSync(under, { recursive: true });
  for (const exe of args) {
    const label = `${path.basename(exe)} #${args.indexOf(exe)}`;
    console.log(`${label}  terminal, untrusted folder        ${await terminal(exe, project, extra)}`);
    console.log(`${label}  terminal, folder under project    ${await terminal(exe, project, under)}`);
    console.log(`${label}  print, untrusted folder           ${await print(exe, project, extra)}`);
  }
}

main().then(() => process.exit(0));
