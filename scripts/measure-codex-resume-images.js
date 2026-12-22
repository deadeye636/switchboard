// Measure what Codex' app-server gives for the pictures of a prompt when a thread is resumed (#928): since 0.178 a history
// list can leave them out and name them by a reference instead. A real app-server runs in a throwaway CODEX_HOME against a
// stand-in for the model on this machine, so it needs no account and costs nothing: one turn with two pictures, the
// process ends, a second one resumes the thread and lists its items, first as the app asks and then with `deferImages`.
//
// Usage: node scripts/measure-codex-resume-images.js
//
// Prints for both lists what each part of the prompt was and what the app draws of it. The temporary folder is removed. The
// last measurement is in `docs/backend-formats.md` (Codex, "Pictures after a resume").
'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { codexExecCommand } = require('../src/backends/codex/models');
const items = require('../src/backends/codex-native/items');

const TIMEOUT_MS = 25000;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
// The same picture with bytes behind its end, which a PNG reader ignores: a large one without a file of its own.
const LARGE = Buffer.concat([Buffer.from(PNG, 'base64'), crypto.randomBytes(400000)]).toString('base64');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-images-'));
const home = path.join(base, 'home');
const work = path.join(base, 'work');
fs.mkdirSync(home);
fs.mkdirSync(work);

function startModel() {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (!req.url.endsWith('/responses')) { res.writeHead(404); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('response.created', { response: { id: 'r' } });
      send('response.output_item.done', { output_index: 0, item: { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'red' }] } });
      send('response.completed', { response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } });
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function startCodex() {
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

const raw = (part) => (part.type !== 'image' ? part.type : part.url ? `image, ${part.url.length} characters` : `image, no url, ${Object.keys(part).filter((k) => part[k] && k !== 'type').join('+')}`);
const drawn = (block) => (block.type === 'image' ? `picture, ${block.source.data.length} characters` : `text "${block.text}"`);

async function main() {
  const model = await startModel();
  let codex = null;
  try {
    // Without plugins, or Codex fetches its plugin list from the network into the home and still holds it at the end.
    fs.writeFileSync(path.join(home, 'config.toml'), `model = "gpt-6-luna"\nmodel_provider = "probe"\n[model_providers.probe]\nname = "probe"\nbase_url = "http://127.0.0.1:${model.address().port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[features]\nplugins = false\n`);
    codex = startCodex();
    console.log(`Codex ${await hello(codex)}`);
    const { thread } = await codex.request('thread/start', { cwd: work, approvalPolicy: 'never', sandbox: 'read-only' });
    await codex.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'colour?' }, ...[PNG, LARGE].map((data) => ({ type: 'image', url: `data:image/png;base64,${data}` }))] });
    const { params } = await codex.until('the end of the turn', (m) => m.method === 'turn/completed');
    if (params.turn.status !== 'completed') throw new Error(`the turn ended as ${params.turn.status}`);
    await codex.stop();

    codex = startCodex();
    await hello(codex);
    await codex.request('thread/resume', { threadId: thread.id, cwd: work, excludeTurns: true });
    for (const [label, extra] of [['as the app asks', {}], ['with deferImages', { deferImages: true }]]) {
      const { data } = await codex.request('thread/items/list', { threadId: thread.id, limit: 50, sortDirection: 'desc', ...extra });
      const line = data.find((l) => l.item.type === 'userMessage');
      if (!line) throw new Error('the prompt is not listed');
      console.log(`${label}\n  listed: ${line.item.content.map(raw).join(' | ')}\n  drawn:  ${items.entriesOf(line.item, line)[0].message.content.map(drawn).join(' | ')}`);
    }
  } finally {
    if (codex) await codex.stop();
    model.close();
    model.closeAllConnections();
  }
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; }).finally(() => {
  try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { console.error(`Could not remove ${base}; delete it.`); }
});
