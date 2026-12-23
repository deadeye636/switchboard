#!/usr/bin/env node
'use strict';

// Which hooks Claude Code fires when a terminal turn is interrupted with Esc (#937), and what a CLI that does not know the
// `Interrupt` hook makes of a settings file that names it. Prints every hook that arrived with its time and its fields, the title and
// progress signals around the key, and the first screen.
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-claude-interrupt.js \
//     --project <a folder Claude already trusts> --cwd <a scratch folder> <claude executable>
//
// Electron as node, because node-pty here is built for Electron's ABI. Two short turns on the smallest model, with the login the CLI
// has (`CLAUDE_CONFIG_DIR` is passed on). The settings file goes into --cwd; the session stays in Claude's store.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const pty = require('node-pty');

const EVENTS = ['UserPromptSubmit', 'PreToolUse', 'Stop', 'Interrupt'];
const TURNS = [['while it writes', 'Count from 1 to 400 in words, one per line. No tools.', 3000], ['while a command runs', 'Run the shell command: sleep 60', 12000]];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const started = Date.now();
const say = (...a) => console.log(((Date.now() - started) / 1000).toFixed(1), ...a);

async function main() {
  const args = process.argv.slice(2);
  const take = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args.splice(i, 2)[1] : null; };
  const project = take('--project');
  const cwd = take('--cwd');
  if (!project || !cwd || !args[0]) {
    console.error('usage: ELECTRON_RUN_AS_NODE=1 electron scripts/measure-claude-interrupt.js --project <trusted folder> --cwd <scratch folder> <claude executable>');
    process.exit(2);
  }
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      try {
        const o = JSON.parse(body);
        say('hook', o.hook_event_name, JSON.stringify({ source: o.source, reason: o.reason, via: o.via, model: o.model, context_window: o.context_window }));
      } catch { say('hook, unreadable'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const hook = [{ hooks: [{ type: 'http', url: `http://127.0.0.1:${server.address().port}/`, timeout: 2 }] }];
  fs.mkdirSync(path.resolve(cwd), { recursive: true });
  const file = path.join(path.resolve(cwd), 'interrupt-settings.json');
  fs.writeFileSync(file, JSON.stringify({ hooks: Object.fromEntries(EVENTS.map((e) => [e, hook])) }));

  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (k === 'CLAUDE_CONFIG_DIR' || !/^CLAUDE|^ANTHROPIC|^ELECTRON_RUN_AS_NODE/.test(k)) env[k] = v;
  let out = '';
  const child = pty.spawn(args[0], ['--model', 'haiku', '--settings', file], { cwd: path.resolve(project), cols: 110, rows: 40, env });
  child.onData((d) => { out += d; });
  const plain = () => out.replace(/\x1b\[\d*C/g, ' ').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\s+/g, ' ');
  const signals = () => [...out.matchAll(/\x1b\](9;4;[^\x07\x1b]*|0;.)/g)].slice(-3).map((m) => m[1]).join(' ');

  await wait(10000);
  say('first screen:', plain().slice(0, 600));
  if (/Settings Warning/.test(plain())) { child.kill(); process.exit(0); }
  child.write('\x1b');   // a notice of the CLI's own may be open
  await wait(1500);
  for (const [label, prompt, ms] of TURNS) {
    say('--', label);
    child.write(prompt);
    await wait(500);
    child.write('\r');
    await wait(ms);
    say('Esc; signals before:', signals());
    child.write('\x1b');
    await wait(4000);
    say('signals after:', signals());
    child.write('\x15');   // the interrupted prompt comes back into the input
    await wait(300);
  }
  child.kill();
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
