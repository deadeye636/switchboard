// Measures what Codex' reasoning level `persistent` does to a turn, against the real app-server and account (#948).
//
//   node scripts/measure-codex-persistent.js <work folder> [cap in seconds, default 100] [case,case...]
//
// It takes about two minutes at the default cap. REAL TURNS on gpt-6.3-astra, the only model that lists the level, so they cost usage. Every thread is ephemeral (no
// rollout, nothing in the sidebar) and every case has a folder of its own under the work folder. The cases run at
// the same time; one still open at the cap is stopped with `turn/interrupt`, and the process is ended after that.
// Results: docs/backend-formats.md, "The level `persistent`".
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { codexExecCommand } = require('../src/backends/codex/models');

const MODEL = 'gpt-6.3-astra';
const root = process.argv[2];
const capMs = (Number(process.argv[3]) || 100) * 1000;
if (!root) { console.error('usage: node scripts/measure-codex-persistent.js <work folder> [cap seconds]'); process.exit(2); }

const OK = 'Reply with only the word: ok';
const TASK = 'Create add.js in this folder. It exports a function add(a, b) that returns the sum.';
const WATCH = 'Tell me when a file named done.txt exists in this folder.';
const WARM = 'This is an automatic keep-alive from Switchboard. Reply with only the word: ok'; // WARM_PROMPT of codex-native
const CASES = [
  { name: 'ok-low', turns: [['low', OK]] },
  // The second turn asks whether a lower level ends the mode for the thread.
  { name: 'ok-persistent', turns: [['persistent', OK], ['low', OK]] },
  { name: 'task-low', turns: [['low', TASK]] },
  { name: 'task-persistent', turns: [['persistent', TASK]] },
  { name: 'watch-low', turns: [['low', WATCH]] },
  { name: 'watch-persistent', turns: [['persistent', WATCH]] },
  // Work that was stopped, then the app's keep-alive: does it pick the work up again, and does the cache hold?
  { name: 'warm-persistent', turns: [['persistent', WATCH], ['persistent', WARM]], capMs: 60000 },
  { name: 'warm-low', turns: [['persistent', WATCH], ['low', WARM], ['persistent', OK]], capMs: 60000 },
];
const only = process.argv[4] ? process.argv[4].split(',') : null;

function killTree(child) {
  if (child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGKILL');
  } catch { /* it has ended by itself */ }
}

async function runCase({ name, turns, capMs: own }) {
  const cwd = path.join(root, `${name}-${Date.now()}`);
  fs.mkdirSync(cwd, { recursive: true });
  const { command, args } = codexExecCommand();
  const child = spawn(command, [...args, 'app-server'], { cwd: require('os').tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let nextId = 1;
  let onEvent = () => {};
  let buffer = '';
  const write = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    write({ id, method, params });
  });
  child.stdin.on('error', () => {});
  child.on('exit', () => { for (const w of waiting.values()) w.reject(new Error('app-server ended')); });
  child.stdout.on('data', (d) => {
    buffer += d;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && !msg.method) {
        const w = waiting.get(msg.id); waiting.delete(msg.id);
        if (w) msg.error ? w.reject(new Error(JSON.stringify(msg.error))) : w.resolve(msg.result);
      } else if (msg.id != null) write({ id: msg.id, error: { code: -32601, message: 'not answered by this probe' } });
      else onEvent(msg);
    }
  });

  const out = [];
  try {
    await request('initialize', { clientInfo: { name: 'probe', version: '1' }, capabilities: { experimentalApi: true } });
    write({ method: 'initialized' });
    const started = await request('thread/start', { cwd, model: MODEL, approvalPolicy: 'never', sandbox: 'workspace-write', ephemeral: true });
    const threadId = started.thread.id;
    let before = 0;
    for (const [effort, text] of turns) {
      const t0 = Date.now();
      const row = { case: name, effort, items: {}, said: [], methods: {} };
      let total = null;
      let last = null;
      const ended = new Promise((resolve) => {
        onEvent = ({ method, params }) => {
          row.methods[method] = (row.methods[method] || 0) + 1;
          if (method === 'thread/tokenUsage/updated') { total = params.tokenUsage.total; last = params.tokenUsage.last; }
          if (method === 'item/completed') {
            const { item } = params;
            row.items[item.type] = (row.items[item.type] || 0) + 1;
            if (item.type === 'agentMessage') row.said.push(`${Math.round((Date.now() - t0) / 1000)}s ${item.phase || ''}: ${String(item.text).slice(0, 200)}`);
          }
          if (method === 'turn/completed') resolve(params.turn);
        };
      });
      const { turn } = await request('turn/start', { threadId, effort, input: [{ type: 'text', text }] });
      let stopSentAt = 0;
      const timer = setTimeout(() => {
        stopSentAt = Date.now();
        request('turn/interrupt', { threadId, turnId: turn.id }).catch((e) => { row.stopError = e.message; });
      }, own || capMs);
      const done = await Promise.race([ended, new Promise((r) => setTimeout(() => r({ status: 'NOT ENDED 20 s after the stop' }), (own || capMs) + 20000).unref())]);
      clearTimeout(timer);
      row.status = done.status;
      if (done.error) row.error = JSON.stringify(done.error).slice(0, 300);
      row.seconds = Math.round((Date.now() - t0) / 100) / 10;
      row.endedByItself = !stopSentAt;
      if (stopSentAt) row.stopTookMs = Date.now() - stopSentAt;
      if (total) { row.tokens = total.totalTokens - before; row.output = total.outputTokens; before = total.totalTokens; }
      if (last) row.lastCall = { input: last.inputTokens, cached: last.cachedInputTokens };
      out.push(row);
    }
  } catch (e) { out.push({ case: name, failed: e.message.slice(0, 400) }); }
  killTree(child);
  if (out[0]) out[0].files = fs.readdirSync(cwd);
  return out;
}

Promise.all(CASES.filter((c) => !only || only.includes(c.name)).map(runCase)).then((all) => {
  for (const row of all.flat()) console.log(JSON.stringify(row, null, 1));
  process.exit(0);
});
