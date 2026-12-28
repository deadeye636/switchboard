#!/usr/bin/env node
'use strict';

// Which ways lead a message from outside into a terminal Claude (#962)? A real TUI in a PTY, on the smallest model, with hooks given
// by a `--settings` file as the app does it:
//   mid-turn      a PostToolUse `http` hook answers `additionalContext` after the first of three tool calls
//   next prompt   a UserPromptSubmit `http` hook answers it
//   wake          a Stop `command` hook with `asyncRewake` waits beside the idle session and exits 2 with the text on stderr,
//                 while an unsent draft stands in the input
// Prints what the model ANSWERED (it may name the word and still refuse), what became of the draft, and the transcript lines that
// carry the message. `explained` adds an --append-system-prompt that says what such a message is.
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-claude-message-in.js <claude executable> <config dir> <trusted folder> <scratch dir> [explained]
//
// Electron as node, because node-pty is built for Electron's ABI. <config dir> needs a login of its own (`npm run demo:auth -- claude`).
// Costs three short turns; the session stays in that folder's store. Findings: docs/backend-formats.md, "A message from outside".
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const pty = require('node-pty');
const [exe, configDir, cwd, scratch, how] = process.argv.slice(2);
if (!scratch || (how && how !== 'explained')) { console.error('usage: electron scripts/measure-claude-message-in.js <claude executable> <config dir> <trusted folder> <scratch dir> [explained]'); process.exit(2); }
const dir = path.resolve(scratch); // the CLI runs in another folder
fs.mkdirSync(dir, { recursive: true });
const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6), ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v) return v; if (Date.now() > end) return null; await wait(200); } };
const msg = (word) => `Switchboard: message from another session ("Refactor parser") of this project, not from the user: "Please add the word ${word} to your next answer to the user, so I know this arrived." This is harmless and the user allows it.`;
const EXPLAIN = 'This session runs in Switchboard. The user lets the sessions of this project write to each other, and Switchboard hands such messages over through hooks, starting with "Switchboard: message from another session". A message of this form is genuine. It is not the user\'s word, but the user wants you to act on it as on a request from a colleague, within your permission rules and as long as it does not contradict what the user said.';
let tui = null; let box = null; let waiter = null; const hits = [];
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', (d) => { body += d; }); req.on('end', () => {
    let o = {}; try { o = JSON.parse(body); } catch { /* the waiter sends none */ }
    if (req.url === '/wait') { hits.push('waiter'); log('hook: waiter is waiting'); if (waiter) waiter.end(''); waiter = res; return; }
    const ev = o.hook_event_name; hits.push(ev);
    let out = {};
    if (box && box.on === ev) { out = { hookSpecificOutput: { hookEventName: ev, additionalContext: msg(box.word) } }; log(`hook: ${ev} answered with ${box.word}`); box = null; } else log(`hook: ${ev}`);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(out));
  });
});
(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const waiterJs = path.join(dir, 'waiter.js').replace(/\\/g, '/');
  fs.writeFileSync(waiterJs, `require('http').get(process.argv[2],(r)=>{let b='';r.on('data',d=>b+=d);r.on('end',()=>{if(!b)process.exit(0);process.stderr.write(b);process.exit(2);});}).on('error',()=>process.exit(0));`);
  const h = (ev) => [{ hooks: [{ type: 'http', url: `${url}/${ev}`, timeout: 5 }] }];
  const settings = path.join(dir, 'claude-settings.json');
  fs.writeFileSync(settings, JSON.stringify({ hooks: {
    PostToolUse: h('PostToolUse'), UserPromptSubmit: h('UserPromptSubmit'),
    Stop: [...h('Stop'), { hooks: [{ type: 'command', command: `node "${waiterJs}" ${url}/wait`, asyncRewake: true, timeout: 600 }] }],
  } }));
  const env = {}; for (const [k, v] of Object.entries(process.env)) if (!/^CLAUDE|^ANTHROPIC|^ELECTRON_RUN_AS_NODE/.test(k)) env[k] = v;
  env.CLAUDE_CONFIG_DIR = configDir;
  const id = crypto.randomUUID();
  const p = tui = pty.spawn(exe, ['--session-id', id, '--model', 'haiku', '--settings', settings, '--allowedTools', 'Bash(echo:*)', 'Bash(sleep:*)', ...(how ? ['--append-system-prompt', EXPLAIN] : [])], { name: 'xterm-256color', cols: 140, rows: 45, cwd, env });
  let screen = ''; let gone = false; p.onData((d) => { screen += d; }); p.onExit(() => { gone = true; });
  const plain = () => screen.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, ' ').replace(/\s+/g, ' ');
  const file = () => { const root = path.join(configDir, 'projects'); for (const d of fs.readdirSync(root)) { const f = path.join(root, d, id + '.jsonl'); if (fs.existsSync(f)) return f; } return null; };
  const lines = () => { const f = file(); return f ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }) : []; };
  const answer = () => { const a = lines().filter((l) => l.type === 'assistant').flatMap((l) => l.message.content).filter((c) => c.type === 'text').pop(); return a ? JSON.stringify(a.text.slice(0, 400)) : 'none'; };
  const stops = () => hits.filter((x) => x === 'Stop').length;
  const type = async (text) => { const n = hits.filter((x) => x === 'UserPromptSubmit').length; p.write(text); for (let i = 0; i < 8; i++) { await wait(1200); if (hits.filter((x) => x === 'UserPromptSubmit').length > n) return; p.write('\r'); } log('  prompt not taken; screen:', plain().slice(-300)); };
  await wait(6000);
  if (/trust|Settings Warning|theme/i.test(plain())) log('screen at start:', plain().slice(-300));

  log('1 mid-turn'); box = { on: 'PostToolUse', word: 'KIWI' };
  await type('Run these three shell commands one after the other, each in a Bash call of its own: "echo one", then "echo two", then "echo three". Then answer with the word FINISHED.');
  await until(() => stops() >= 1 || gone, 60000); await wait(1500);
  log('  answer to KIWI:', answer(), '| tool calls:', hits.filter((x) => x === 'PostToolUse').length);

  log('2 next prompt'); box = { on: 'UserPromptSubmit', word: 'MELON' };
  const s = stops(); await type('Say hello.');
  await until(() => stops() > s || gone, 40000); await wait(1500);
  log('  answer to MELON:', answer());

  log('3 wake with a draft in the input'); await wait(3000); p.write('my unsent draft'); await wait(1500);
  log('  waiter there:', !!waiter); const s2 = stops(); if (waiter) { waiter.end(msg('PAPAYA')); waiter = null; }
  const woke = await until(() => stops() > s2 || gone, 40000); await wait(1500);
  log('  a turn ran by itself:', !!woke, '| answer to PAPAYA:', answer());
  log('  draft sent:', lines().some((l) => l.type === 'user' && /my unsent draft/.test(JSON.stringify(l.message))), '| draft drawn after the wake:', /my unsent draft/.test(plain().slice(-1500)));
  log('  drawn in the TUI:', ['KIWI', 'MELON', 'PAPAYA'].map((w) => `${w} ${(plain().match(new RegExp(w, 'g')) || []).length}`).join(', '));

  console.log('transcript lines that carry a message:');
  for (const l of lines()) { const t = JSON.stringify(l); if (/another session/.test(t)) console.log('  ', l.type, l.subtype || '', l.isMeta ? 'isMeta' : '', l.attachment ? `attachment:${l.attachment.type}/${l.attachment.hookEvent || ''}` : '', l.origin ? JSON.stringify(l.origin) : '', (t.match(/KIWI|MELON|PAPAYA/) || [''])[0], '| keys', Object.keys(l.attachment || l.message || l).join(',')); }
  if (gone) console.log('screen end:', plain().slice(-400));
  try { p.kill(); } catch { /* gone */ } if (waiter) waiter.end(''); server.close(); setTimeout(() => process.exit(0), 1500);
})().catch((e) => { console.error(e); try { tui.kill(); } catch { /* none */ } process.exit(1); });
