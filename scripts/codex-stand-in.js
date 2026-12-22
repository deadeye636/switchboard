// A real `codex app-server` in a throwaway CODEX_HOME against a stand-in for the model on this machine, for the measurement
// scripts that ask what Codex sends rather than what a model says: no account, no cost, nothing of the user's is read.
// `measure-codex-resume-images.js` and `measure-codex-agent-items.js` use it; it measures nothing itself.
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { codexExecCommand } = require('../src/backends/codex/models');

const TIMEOUT_MS = 25000;

const said = (text) => ({ type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text }] });

/** `answer(body)` gives the output items for one request, or nothing for a plain "done". */
function startModel(answer) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (!req.url.endsWith('/responses')) { res.writeHead(404); res.end('{}'); return; }
      const items = answer(JSON.parse(body)) || [said('done')];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('response.created', { response: { id: 'r' } });
      items.forEach((item, i) => send('response.output_item.done', { output_index: i, item }));
      send('response.completed', { response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function startCodex(home) {
  const codex = codexExecCommand();
  if (!codex) throw new Error('Codex was not found on PATH.');
  const child = spawn(codex.command, [...codex.args, 'app-server'], { cwd: home, env: { ...process.env, CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  // A process that never started has no `exit`.
  const exited = new Promise((resolve) => { child.on('exit', resolve); child.on('error', resolve); });
  child.stdin.on('error', () => {});
  const seen = [];
  const waiting = new Set();
  let buf = '';
  let ids = 0;
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      seen.push(msg);
      for (const check of [...waiting]) check(msg);
    }
  });
  const until = (what, matches) => new Promise((resolve, reject) => {
    const hit = seen.find(matches);
    if (hit) { resolve(hit); return; }
    const timer = setTimeout(() => { waiting.delete(check); reject(new Error(`no answer: ${what}`)); }, TIMEOUT_MS);
    const check = (msg) => { if (matches(msg)) { clearTimeout(timer); waiting.delete(check); resolve(msg); } };
    waiting.add(check);
  });
  const write = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  return {
    seen,
    until,
    async request(method, params) {
      const id = ++ids;
      write({ id, method, params });
      const msg = await until(method, (m) => m.id === id && !m.method);
      if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
      return msg.result;
    },
    notify: (method) => write({ method }),
    async stop() { child.stdin.end(); const timer = setTimeout(() => child.kill(), 3000); await exited; clearTimeout(timer); },
  };
}

async function hello(codex) {
  const res = await codex.request('initialize', { clientInfo: { name: 'probe', title: 'Probe', version: '1' }, capabilities: { experimentalApi: true } });
  codex.notify('initialized');
  return /\/([\d.]+)/.exec(res.userAgent || '')?.[1] || 'unknown';
}

/**
 * Run `measure({ work, open })` in a temporary folder that is removed afterwards. `open()` starts one app-server and says
 * hello to it; each is stopped at the end, or earlier through its `stop()`.
 */
async function withStandIn(answer, measure) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-measure-'));
  const home = path.join(base, 'home');
  const work = path.join(base, 'work');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  const model = await startModel(answer);
  const started = [];
  try {
    // Without plugins, or Codex fetches its plugin list from the network into the home and still holds it at the end.
    fs.writeFileSync(path.join(home, 'config.toml'), `model = "gpt-6-luna"\nmodel_provider = "probe"\n[model_providers.probe]\nname = "probe"\nbase_url = "http://127.0.0.1:${model.address().port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[features]\nplugins = false\n`);
    await measure({ work, open: async () => { const codex = startCodex(home); started.push(codex); codex.version = await hello(codex); return codex; } });
  } finally {
    for (const codex of started) await codex.stop();
    model.close();
    model.closeAllConnections();
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { console.error(`Could not remove ${base}; delete it.`); }
  }
}

/** One turn on a new thread, to its end. -> the thread's id */
async function oneTurn(codex, work, input) {
  const { thread } = await codex.request('thread/start', { cwd: work, approvalPolicy: 'never', sandbox: 'read-only' });
  await codex.request('turn/start', { threadId: thread.id, input });
  const { params } = await codex.until('the end of the turn', (m) => m.method === 'turn/completed' && m.params.threadId === thread.id);
  if (params.turn.status !== 'completed') throw new Error(`the turn ended as ${params.turn.status}`);
  return thread.id;
}

/** The items of a thread as a resume in another process lists them, the way the app asks (`extra` on top). */
async function resumedItems(codex, work, threadId, extra = {}) {
  await codex.request('thread/resume', { threadId, cwd: work, excludeTurns: true });
  return (await codex.request('thread/items/list', { threadId, limit: 50, sortDirection: 'desc', ...extra })).data.reverse();
}

module.exports = { withStandIn, oneTurn, resumedItems, said };
