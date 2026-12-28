#!/usr/bin/env node
'use strict';

// When does a terminal Codex take a message sent while a turn of several steps runs (#962)?
//   queue         `codex queue` from a second process after the first command of the turn (an idle session: measure-codex-queue.js)
//   hook          a PostToolUse command hook given by `-c` for this launch, answering `additionalContext`; the review dialog Codex
//                 opens for a new hook is answered with "Trust all"
//   hook-trusted  the same with `--dangerously-bypass-hook-trust`
// Prints the order of calls, results and the message in the session's rollout.
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-codex-message-in.js --home=<dir> <queue|hook|hook-trusted> <scratch dir>
//
// <dir> needs a login of its own, made once with `node scripts/measure-login.js codex --home=<dir>`; another home is refused, because
// `hook` stores the trust there. A second run then shows whether it is asked again. One or two short turns on the smallest model, with
// the sandbox off and no approvals.
// Findings: docs/backend-formats.md, "A message from outside".
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const pty = require('node-pty');
const { findOnPath } = require('../src/backends/file-store');
const { measureHomeOrExit } = require('./measure-login');
const args = process.argv.slice(2);
const base = (args.find((a) => a.startsWith('--home=')) || '').slice(7);
const [mode, scratch] = args.filter((a) => !a.startsWith('--home='));
if (!base || !scratch || !['queue', 'hook', 'hook-trusted'].includes(mode)) { console.error('usage: electron scripts/measure-codex-message-in.js --home=<dir> <queue|hook|hook-trusted> <scratch dir>'); process.exit(2); }
const home = measureHomeOrExit('codex', path.resolve(base));
const work = path.resolve(scratch);
fs.mkdirSync(work, { recursive: true });
let tui = null;
const t0 = Date.now();
const log = (...a) => console.log(mode, ((Date.now() - t0) / 1000).toFixed(1).padStart(6), ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v) return v; if (Date.now() > end) return null; await wait(200); } };
const js = path.join(path.dirname(findOnPath('codex')), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
const node = findOnPath('node');
const env = {}; for (const [k, v] of Object.entries(process.env)) if (!/^ELECTRON_RUN_AS_NODE$|^CODEX_|^OPENAI_/.test(k)) env[k] = v;
env.CODEX_HOME = home;
const text = 'Switchboard: message from another session of this project: please add the word KIWI to your final answer, so I know this arrived.';
const hookJs = path.join(work, 'hook.js').replace(/\\/g, '/');
fs.writeFileSync(hookJs, `require('fs').appendFileSync(${JSON.stringify(hookJs + '.log')}, 'x');process.stdin.resume();process.stdin.on('data',()=>{});process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:${JSON.stringify(text)}}}));});`);
try { fs.writeFileSync(hookJs + '.log', ''); } catch { /* first run */ }
const walk = (d, out = []) => { let l = []; try { l = fs.readdirSync(d, { withFileTypes: true }); } catch { return out; } for (const e of l) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f, out); else if (/^rollout-.*\.jsonl$/.test(e.name)) out.push(f); } return out; };
const rollouts = () => walk(path.join(home, 'sessions'));
const read = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
(async () => {
  const argv = [js, '--model', 'gpt-6-luna', '-c', 'model_reasoning_effort="low"', '-c', 'check_for_update_on_startup=false', '-c', `projects.'${work}'.trust_level="trusted"`, '--sandbox', 'danger-full-access', '--ask-for-approval', 'never'];
  if (mode !== 'queue') argv.push('-c', `hooks.PostToolUse=[{hooks=[{type="command",command='node "${hookJs}"'}]}]`);
  if (mode === 'hook-trusted') argv.push('--dangerously-bypass-hook-trust');
  argv.push('Run these shell commands one after the other, each in a separate tool call, and wait for each result before the next call: "echo one", "node --version", "echo three", "echo four". Then tell me in one or two sentences what happened, including anything another session told you.');
  const known = new Set(rollouts());
  const p = tui = pty.spawn(node, argv, { name: 'xterm-256color', cols: 140, rows: 45, cwd: work, env });
  let screen = ''; let gone = null; p.onData((d) => { screen += d; if (d.includes('\x1b[6n')) p.write('\x1b[1;1R'); }); p.onExit((e) => { gone = e.exitCode; });
  const plain = () => screen.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, ' ').replace(/\s+/g, ' ');
  if (mode === 'hook') { const asked = await until(() => /Trust all/.test(plain()), 20000); log('review dialog:', !!asked); if (asked) { p.write('2'); await wait(800); p.write('\r'); } }
  const file = await until(() => rollouts().find((f) => !known.has(f) && path.basename((((read(f)[0] || {}).payload) || {}).cwd || '') === path.basename(work)) || gone !== null, 45000);
  if (!file || file === true) { log('no session; exit', gone, 'screen:', plain().slice(-500)); try { p.kill(); } catch { /* gone */ } process.exit(1); }
  log('its own session found');
  const outputs = () => read(file).filter((l) => l.payload && /_call_output$/.test(l.payload.type || '')).length;
  const ends = () => read(file).filter((l) => l.payload && /^(task|turn)_complete$/.test(l.payload.type || '')).length;
  await until(() => outputs() >= 1 || ends(), 60000);
  if (mode === 'queue') {
    const id = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/.exec(file)[1];
    log('queueing after', outputs(), 'result(s), turns ended:', ends());
    const c = spawn(node, [js, 'queue', '--thread', id, '--message', text], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let o = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; });
    const code = await new Promise((r) => c.on('close', r)); log('codex queue exit', code, o.replace(/\S*[\\/]\S*/g, '<path>').trim().slice(0, 200), '| turns ended:', ends());
    await until(() => ends() >= 2, 60000);
  } else { await until(() => ends() >= 1, 60000); }
  await wait(1000);
  log('hook runs:', fs.readFileSync(hookJs + '.log', 'utf8').length);
  const order = [];
  for (const l of read(file)) { const q = l.payload || {}; const s = JSON.stringify(q);
    if (/_call_output$/.test(q.type || '')) order.push('result'); else if (/_call$/.test(q.type || '')) order.push('call');
    else if (/^(task|turn)_complete$/.test(q.type || '')) order.push('END'); else if (/^(task|turn)_started$/.test(q.type || '')) order.push('START');
    else if (l.type === 'response_item' && /KIWI/.test(s)) order.push(`${q.role || q.type}${q.role === 'assistant' ? ':KIWI' : /_output$/.test(q.type) ? ':IN-RESULT' : ':MESSAGE'}`);
    else if (l.type === 'response_item' && q.role === 'assistant') order.push('assistant'); }
  log('order:', order.join(' '));
  if (/hook/i.test(plain())) log('screen says:', (plain().match(/.{0,120}hook.{0,160}/i) || [''])[0].replace(/\S*[\\/]\S*/g, '<path>'));
  try { p.kill(); } catch { /* gone */ } setTimeout(() => process.exit(0), 1000);
})().catch((e) => { console.error(e); try { tui.kill(); } catch { /* none */ } process.exit(1); });
