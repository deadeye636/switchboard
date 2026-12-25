#!/usr/bin/env node
'use strict';

// Drives a real, interactive Hermes in a pseudo terminal the way the app starts one, against a stand-in model server on this
// machine, and prints what it leaves: the rows and messages in `state.db`, what this app's reader makes of them, and the
// OSC 7501 states it reported (#936). No login, no model call, no cost.
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-hermes-session.js --home=<throwaway HERMES_HOME>
//       [--exe=<hermes executable>] [--case=turns|branch|rewind|fork|new|approval|subagent|queue|stop|fail|read]
//
// GIVE IT A HOME OF ITS OWN. It writes `config.yaml` there, and a newer Hermes migrates `state.db` on the first open, after
// which an older one refuses it. A second Hermes version is best installed beside the first: clone the tag, then
// `UV_PROJECT_ENVIRONMENT=<venv> uv sync --frozen --no-dev`. The first start of a home can take minutes, and it leaves its
// gateway running, which ends by itself about ten minutes after the last client. Electron as Node, because node-pty is built
// for Electron's ABI. Results: docs/backend-formats.md, "Hermes 1.1.1".

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const arg = (name, fallback) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : fallback; };
const home = arg('home', '');
const which = arg('case', 'turns');
if (!home) { console.error('usage: ELECTRON_RUN_AS_NODE=1 electron scripts/measure-hermes-session.js --home=<dir> [--exe=<hermes>] [--case=<name>]'); process.exit(2); }
process.env.SWITCHBOARD_STORE_HERMES = path.resolve(home);

// A step is a text to type and send, or { keys, wait }. The next one waits until Hermes has said that it is done; a version that
// says nothing (0.23) gets SILENT_MS instead.
const SILENT_MS = 9000;
const ESC = '\x1b';
const CASES = {
  read: null,
  turns: ['one', 'two'],
  branch: ['one', '/branch side', 'three in the branch'],
  rewind: ['one', 'two', { keys: [ESC, ESC], wait: 1800 }, { keys: ['\r'], wait: 1500 }, ' edited'],
  fork: ['one', 'two', { keys: [ESC, ESC], wait: 1800 }, { keys: ['f'], wait: 5000 }, ' in the fork'],
  new: ['one', '/new', { keys: ['\r'], wait: 4000 }, 'after new'],
  approval: ['please RUNCMD', { keys: [], wait: 30000 }, { keys: ['1', '\r'], wait: 6000 }],
  subagent: ['please DELEGATE', { keys: [], wait: 12000 }, 'after the subagent'],
  queue: [{ keys: ['SLOW one', '\r'], wait: 1500 }, { keys: ['two', '\t'], wait: 400 }, { keys: ['three', '\t'], wait: 12000 }],
  stop: [{ keys: ['SLOW one', '\r'], wait: 2500 }, { keys: ['\x03'], wait: 4000 }],
  fail: ['please FAILNOW'],
};
if (!(which in CASES)) { console.error(`no such case: ${which}`); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every turn answers "ok: <the end of the prompt>"; RUNCMD and DELEGATE in a prompt make it call a tool first, SLOW takes six
// seconds to answer, FAILNOW is refused.
function modelServer() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      if (req.url.endsWith('/models')) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model', context_length: 200000 }] }));
        return;
      }
      let ask = {};
      try { ask = JSON.parse(body); } catch { /* answered as an empty one */ }
      const messages = ask.messages || [];
      const last = messages.at(-1) || {};
      const user = [...messages].reverse().find((m) => m.role === 'user');
      const text = typeof user?.content === 'string' ? user.content : (user?.content || []).map((c) => c.text || '').join(' ');
      const tool = last.role !== 'user' ? null
        : /RUNCMD/.test(text) ? { name: 'terminal', arguments: JSON.stringify({ command: 'rm -rf ./some-dir' }) }
          : /DELEGATE/.test(text) ? { name: 'delegate_task', arguments: JSON.stringify({ goal: 'child goal', context: 'none' }) } : null;
      if (/FAILNOW/.test(text)) {
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'stand-in failure', type: 'invalid_request_error' } }));
        return;
      }
      const usage = { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 };
      const answer = `ok: ${text.slice(-60)}`;
      const base = { id: 'c1', created: 1, model: 'fake-model' };
      if (!ask.stream) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ...base, object: 'chat.completion', usage, choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] }));
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      const part = (choice, more) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, ...choice }], ...more })}\n\n`);
      for (let i = 0; i < 24 && /SLOW/.test(text) && !res.destroyed; i++) { part({ delta: { role: 'assistant', content: 'tick ' }, finish_reason: null }); await sleep(250); }
      const delta = tool ? { tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: tool }] } : { content: answer };
      part({ delta: { role: 'assistant', ...delta }, finish_reason: null });
      part({ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }, { usage });
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

function environment() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(OPENAI|ANTHROPIC|OPENROUTER|NOUS|HERMES|GEMINI|GOOGLE|CLAUDE|ELECTRON|SWITCHBOARD)_?/.test(k)) env[k] = v;
  const { terminalEnv } = require('../src/backends/hermes/terminal-identity');
  return { ...env, HERMES_HOME: path.resolve(home), ...terminalEnv('measure') };
}

async function drive(steps) {
  const server = await modelServer();
  fs.mkdirSync(home, { recursive: true });
  const project = path.join(path.resolve(home), '..', `${path.basename(home)}-project`);
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(home, 'config.yaml'), ['model:', '  default: fake-model', '  provider: custom', `  base_url: http://127.0.0.1:${server.address().port}/v1`,
    '  api_key: not-a-key', '  context_length: 200000', 'telemetry:', '  shared_metrics:', '    enabled: false', '    send: false', '    offer_version: 2', ''].join('\n'));
  const exe = arg('exe', '') || require('../src/backends/file-store').findOnPath('hermes');
  const child = require('node-pty').spawn(exe, [], { name: 'xterm-256color', cols: 120, rows: 40, cwd: project, env: environment() });
  let out = '';
  let gone = false;
  const heard = []; // when each state came, to see how close two of them are
  child.onData((d) => {
    out += d;
    for (const m of d.matchAll(/\x1b\]7501;state=(\w+)/g)) heard.push([Date.now(), m[1]]);
  });
  child.onExit(() => { gone = true; });
  const states = (from = 0) => [...out.slice(from).matchAll(/\x1b\]7501;([^\x07\x1b]*)/g)].map((m) => m[1].replace(/:msg=.*/, ':msg=…').replace(':app=hermes', ''));
  const start = Date.now();
  while (!gone && !/\/help for commands/.test(out) && Date.now() - start < 480000) await sleep(500);
  await sleep(4000);
  console.log(`ready after ${Math.round((Date.now() - start) / 1000)} s`);
  for (const step of steps) {
    if (gone) break;
    if (typeof step === 'object') {
      for (const k of step.keys) { child.write(k); await sleep(300); }
      await sleep(step.wait);
      continue;
    }
    child.write(step);
    await sleep(700);
    const from = out.length;
    const speaks = states().length > 0;
    child.write('\r');
    if (!speaks) { await sleep(SILENT_MS); continue; }
    for (let i = 0; i < 160 && !gone && !/^state=(done|idle|error|blocked)/.test(states(from).at(-1) || ''); i++) {
      await sleep(250);
      if (i === 20 && !states(from).length) child.write('\r'); // on a busy machine an Enter can get lost in a repaint
    }
    await sleep(1500);
  }
  console.log('OSC 7501:', states().join(' > ') || 'nothing');
  console.log('ms after the one before:', heard.map(([at, state], i) => `${state} ${i ? at - heard[i - 1][0] : 0}`).join(', '));
  if (!gone) child.kill();
  server.close();
  await sleep(1500);
}

function report() {
  const hermes = require('../src/backends/hermes');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(path.resolve(home), 'state.db'), { readOnly: true });
  const short = (s) => (s == null ? null : String(s).length > 24 ? `${String(s).slice(0, 12)}…${String(s).slice(-4)}` : String(s));
  console.log('schema', db.prepare('SELECT MAX(version) AS v FROM schema_version').get().v);
  for (const s of db.prepare('SELECT * FROM sessions ORDER BY started_at').all()) {
    const row = hermes.parseSession({ kind: 'db', sessionId: s.id });
    const read = Array.isArray(row) ? row[0] : row;
    const follow = hermes.followLiveSession(s.id, { sinceMs: (s.started_at - 5) * 1000 });
    console.log(JSON.stringify({ id: short(s.id), source: s.source, created: s.created_source, parent: short(s.parent_session_id), end: s.end_reason, cwd: !!s.cwd, title: s.title }));
    console.log('   read as', JSON.stringify({ title: read && read.summary, first: read && read.firstPrompt, messages: read && read.messageCount, prompts: read && read.userMessageCount, moves: follow && [short(follow.sessionId), follow.reason] }));
    for (const m of db.prepare('SELECT role, substr(content, 1, 50) AS text, active, compacted, display_kind AS kind FROM messages WHERE session_id = ? ORDER BY id').all(s.id)) {
      console.log('     ', m.active ? ' ' : '-', m.role, JSON.stringify(m.text), m.kind || '', m.compacted ? 'compacted' : '');
    }
  }
}

(async () => {
  if (CASES[which]) await drive(CASES[which]);
  report();
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
