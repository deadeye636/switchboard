#!/usr/bin/env node
'use strict';

// What Claude does when it resumes a session another account started (#927). It makes one session with the
// smallest model on YOUR login (one short turn), then gives each case its own copy whose `session-owner` names
// another account and organization, and reports:
//   - interactive (a real PTY, no input, so no turn): does the "belongs to another account" dialog appear, plain,
//     with --fork-session, with CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 and with --allow-account-switch;
//   - print mode (claude-native's argv): does the turn run or is it refused, and with which result line.
// Each print case that is not refused costs one short turn on the smallest model.
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-claude-account-switch.js \
//     --project <empty test folder> <claude executable> [<another claude executable> ...]
//
// Electron as node, because node-pty here is built for Electron's ABI (docs/ai/driving-the-app.md). The test
// folder is trusted by the CLI on first use (the script answers the trust dialog), which the CLI records in your
// main config. The folder must be one Claude keeps no sessions for yet (the script refuses one that has any), because
// every session in its store folder is removed at the end; the folder itself is left for you to delete.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const pty = require('node-pty');

const MODEL = 'claude-haiku-4-5';

function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE|^ANTHROPIC|^ELECTRON_RUN_AS_NODE/.test(k)) env[k] = v;
  return { ...env, ...extra };
}

const storeDirFor = (cwd) => path.join(os.homedir(), '.claude', 'projects', path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'));

function foreignCopy(dir, baseId, written) {
  const id = crypto.randomUUID();
  const text = fs.readFileSync(path.join(dir, baseId + '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => {
    const o = JSON.parse(l);
    if (o.sessionId === baseId) o.sessionId = id;
    if (o.type === 'session-owner') { o.accountUuid = crypto.randomUUID(); o.organizationUuid = crypto.randomUUID(); }
    return JSON.stringify(o);
  }).join('\n') + '\n';
  fs.writeFileSync(path.join(dir, id + '.jsonl'), text);
  written.push(id);
  return id;
}

const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

function screenCase(exe, cwd, id, args, env) {
  return new Promise((resolve) => {
    const p = pty.spawn(exe, ['--resume', id, '--model', MODEL, ...args], { name: 'xterm-256color', cols: 120, rows: 40, cwd, env });
    let out = '';
    let exited = null;
    let trusted = false;
    p.onData((d) => {
      out += d;
      if (!trusted && /Yes,\s*I\s*trust\s*this\s*folder/i.test(strip(out))) {
        trusted = true;
        setTimeout(() => { p.write('\x1b[B'); setTimeout(() => p.write('\r'), 300); }, 500);
      }
    });
    p.onExit(({ exitCode }) => { exited = exitCode; });
    setTimeout(() => {
      const text = strip(out);
      const err = (text.match(/error:[^\n]{0,100}/i) || [''])[0].trim();
      try { p.kill(); } catch { /* gone */ }
      resolve(`dialog=${/belongs to another account/i.test(text)} exited=${exited}${err ? ` ${err}` : ''}`);
    }, 20000);
  });
}

function printCase(exe, cwd, id, extraArgs, env) {
  return new Promise((resolve) => {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', `--resume=${id}`, '--model', MODEL, ...extraArgs];
    const child = spawn(exe, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    const timer = setTimeout(() => child.kill(), 120000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      let result = null;
      for (const l of out.split('\n')) { try { const o = JSON.parse(l); if (o.type === 'result') result = o; } catch { /* not JSON */ } }
      resolve(`exit=${code} result=${result ? `${result.subtype}${result.startup_failure_reason ? ' ' + result.startup_failure_reason : ''}` : 'none'}`);
    });
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: 'Reply with the single word ok.' } }) + '\n');
    child.stdin.end();
  });
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--project');
  const project = at >= 0 ? args.splice(at, 2)[1] : null;
  if (!project || !args.length) {
    console.error('usage: ELECTRON_RUN_AS_NODE=1 electron scripts/measure-claude-account-switch.js --project <empty test folder> <claude executable> [...]');
    process.exit(2);
  }
  const dir = storeDirFor(project);
  // The clean-up below removes every session in this project's store folder, so the folder must hold none yet:
  // a real project's history is never in reach of it.
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
    console.error(`Claude already keeps sessions for ${project}; use an empty test folder that has never had one.`);
    process.exit(2);
  }
  fs.mkdirSync(project, { recursive: true });
  const written = [];
  try {
    for (const exe of args) {
      const made = spawnSync(exe, ['-p', '--model', MODEL, '--output-format', 'json', 'Reply with the single word ok.'],
        { cwd: project, env: cleanEnv(), encoding: 'utf8', input: '' });
      const base = JSON.parse(made.stdout).session_id;
      written.push(base);
      const label = `${path.basename(exe)} #${args.indexOf(exe)}`;
      for (const [name, extra, env] of [
        ['terminal, plain', [], {}],
        ['terminal, --fork-session', ['--fork-session'], {}],
        ['terminal, DISABLE_ACCOUNT_DIALOG=1', [], { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1' }],
        ['terminal, --allow-account-switch', ['--allow-account-switch'], {}],
      ]) console.log(`${label}  ${name.padEnd(36)} ${await screenCase(exe, project, foreignCopy(dir, base, written), extra, cleanEnv(env))}`);
      for (const [name, extra] of [['print, resume', []], ['print, fork', ['--fork-session']]]) {
        console.log(`${label}  ${name.padEnd(36)} ${await printCase(exe, project, foreignCopy(dir, base, written), extra, cleanEnv())}`);
      }
    }
  } finally {
    // The store folder held nothing when the script started (checked above), so everything in it is the script's:
    // the copies, the base sessions, the forks the CLI made of them and the `memory` folder it adds.
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a file still held; left for the OS */ }
  }
}

main().then(() => process.exit(0));
