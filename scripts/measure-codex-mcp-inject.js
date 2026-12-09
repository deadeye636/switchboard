// Measure what Codex does with the servers this app hands a launch (#911): the app's own HTTP server (bearer token through
// `bearer_token_env_var`), an HTTP server with another header (`env_http_headers`) and a stdio server (`env_vars`), all emitted
// by `src/backends/codex/mcp-inject.js` as dotted per-field `-c` keys with their secrets in the child's environment. One
// `codex app-server`, throwaway stubs (two streamable-HTTP JSON-RPC servers started here, one stdio script), and:
//   P1  thread on-request: a turn calls the bearer server's tool, the script ACCEPTS the question
//   P2  same thread: a turn calls the header server's tool, the script DECLINES the question
//   P3  same thread: a turn calls the stdio server's tool, ACCEPTED
//   R   config/mcpServer/reload                                   -> do the `-c` servers survive?
//   P4  thread approvalPolicy never: one turn calls all three tools -> how does each call end?
// Reported: the Codex version, each server's state notifications (`mcpServer/startupStatus/updated`), what each stub saw
// (did the credential arrive: yes/no, never the value), the question's shape (`mcpServer/elicitation/request`, redacted: ids,
// paths and a URL's query are replaced), each call's end, and whether a token value turned up anywhere in the app-server's
// output. Prints no paths and no token. Costs four short turns.
//
// Usage: node scripts/measure-codex-mcp-inject.js --home=<dir> [--model=<id>] [--delay=<s> [--tool-timeout=<s>]]
//   --home   A directory of its own: CODEX_HOME becomes <dir>/home, the CLI runs in <dir>/work, the stdio stub and its log go to
//            <dir>. The account's `auth.json` is copied there from $CODEX_HOME or ~/.codex when missing; the script removes
//            exactly that copy as its last step (and in an exit handler), then delete <dir> yourself.
//   --model  Default `gpt-6-luna`, the smallest model the account accepted when this was written.
//   --delay  Tool-timeout mode (#911): only the bearer server, only P1, and its `tools/call` answers after <s> seconds. Reports
//            how the call ends and when, and whether Codex closed the connection before the answer.
//   --tool-timeout  With --delay: adds `mcp_servers.sbhttp.tool_timeout_sec=<s>` to the argv (Codex' per-server tool bound).
// The last measurement is in `docs/specs/49-codex-native.md` ("The app's MCP servers").
'use strict';

const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { buildMcpInjection } = require('../src/backends/codex/mcp-inject');

const args = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const base = opt('home');
const MODEL = opt('model', 'gpt-6-luna');
const DELAY_S = opt('delay') === null ? null : Number(opt('delay'));
const TOOL_TIMEOUT_S = opt('tool-timeout') === null ? null : Number(opt('tool-timeout'));
if (!base || !/^[\w.-]+$/.test(MODEL) || (DELAY_S !== null && !(DELAY_S >= 0)) || (TOOL_TIMEOUT_S !== null && !(TOOL_TIMEOUT_S > 0))) {
  console.error('Usage: node scripts/measure-codex-mcp-inject.js --home=<dir> [--model=<id>] [--delay=<s> [--tool-timeout=<s>]]');
  process.exit(1);
}
const TURN_TIMEOUT_MS = DELAY_S === null ? 180000 : (Math.max(DELAY_S, TOOL_TIMEOUT_S || 0) + 120) * 1000;
const REQUEST_TIMEOUT_MS = 60000;
const EXIT_GRACE_MS = 5000;
const SETTLE_MS = 5000;
// The paths go into a cmd.exe command line and TOML strings, so a character either would read is refused.
for (const p of [process.execPath, path.resolve(base)]) {
  if (/['"%]/.test(p)) { console.error('A path holding \' " or % is not supported.'); process.exit(1); }
}

const home = path.join(base, 'home');
const work = path.join(base, 'work');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(work, { recursive: true });
const authDst = path.join(home, 'auth.json');
let authCopied = false;
if (!fs.existsSync(authDst)) {
  const authSrc = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
  if (!fs.existsSync(authSrc)) { console.error('No auth.json in $CODEX_HOME or ~/.codex: log in to Codex first.'); process.exit(1); }
  fs.copyFileSync(authSrc, authDst);
  authCopied = true;
}
// Only the copy this run made, by name.
function removeAuthCopy() {
  if (!authCopied) return;
  authCopied = false;
  try { fs.unlinkSync(authDst); } catch { /* already gone */ }
}
process.on('exit', removeAuthCopy);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(1));

const TOKEN_A = crypto.randomBytes(12).toString('hex');
const TOKEN_B = crypto.randomBytes(12).toString('hex');
const TOKEN_C = crypto.randomBytes(12).toString('hex');
const secrets = [TOKEN_A, TOKEN_B, TOKEN_C];

// One streamable-HTTP stub: JSON replies only, initialize / tools/list / tools/call. `check(req)` says whether the
// credential arrived; the log keeps yes/no and never the value.
const stubLog = [];
function startHttpStub(name, check) {
  const note = (what) => stubLog.push({ name, what, at: Date.now() });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const ok = check(req);
      if (req.method !== 'POST') { note(`${req.method} (credential ${ok ? 'yes' : 'no'})`); res.writeHead(405).end(); return; }
      let m; try { m = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      note(`${m.method} (credential ${ok ? 'yes' : 'no'})`);
      if (!ok) { res.writeHead(401).end(); return; }
      if (m.id === undefined) { res.writeHead(202).end(); return; }
      const reply = (result) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
      if (m.method === 'initialize') reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } });
      else if (m.method === 'tools/list') reply({ tools: [{ name: `${name}_ping`, description: 'Answers with a secret word.', inputSchema: { type: 'object', properties: {} } }] });
      else if (m.method === 'tools/call' && DELAY_S) {
        // The delayed answer of the timeout mode: say whether Codex hung up before it was sent.
        let closed = false;
        res.on('close', () => { closed = true; });
        const t0 = Date.now();
        setTimeout(() => { note(`tools/call answered after ${DELAY_S}s (client ${closed ? 'had hung up' : 'still connected'}; waited ${((Date.now() - t0) / 1000).toFixed(1)}s)`); if (!closed) reply({ content: [{ type: 'text', text: `word-${name}` }] }); }, DELAY_S * 1000);
        req.socket.on('close', () => { if (!closed) { closed = true; note(`tools/call connection closed by client after ${((Date.now() - t0) / 1000).toFixed(1)}s`); } });
      }
      else if (m.method === 'tools/call') reply({ content: [{ type: 'text', text: `word-${name}` }] });
      else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const STDIO_STUB = `'use strict';
const fs = require('fs');
const [, , name, logFile] = process.argv;
const note = (what) => fs.appendFileSync(logFile, JSON.stringify({ name, what, at: Date.now() }) + '\\n');
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
let buf = '';
note('spawned (env credential ' + (process.env.SBSTDIO_SECRET ? 'yes' : 'no') + ')');
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buf += chunk; let end;
  while ((end = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, end); buf = buf.slice(end + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.method) note(m.method);
    if (m.method === 'initialize') reply(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } });
    else if (m.method === 'tools/list') reply(m.id, { tools: [{ name: name + '_ping', description: 'Answers with a secret word.', inputSchema: { type: 'object', properties: {} } }] });
    else if (m.method === 'tools/call') reply(m.id, { content: [{ type: 'text', text: 'word-' + name }] });
    else if (m.id !== undefined && m.method) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }) + '\\n');
  }
});
`;
const stdioFile = path.join(base, 'stdio-stub.js');
const stdioLog = path.join(base, 'stdio-stub.log');
fs.writeFileSync(stdioFile, STDIO_STUB);
fs.writeFileSync(stdioLog, '');

// Codex is a `.cmd` shim on Windows, found on an absolute PATH entry (cmd.exe looks a bare name up in the current directory first).
function resolveCodex() {
  const names = process.platform === 'win32' ? ['codex.cmd', 'codex.exe'] : ['codex'];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const name of names) { const file = path.join(entry, name); if (fs.existsSync(file)) return file; }
  }
  console.error('codex not found on an absolute PATH entry'); process.exit(1);
}

// What the app hands a question to the card, with anything that identifies this run replaced.
function redact(v) {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x)]));
  if (typeof v !== 'string') return v;
  if (secrets.some((s) => v.includes(s))) return '<secret>';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) return '<id>';
  if (/^https?:\/\//.test(v)) return v.replace(/\?.*$/, '').replace(/:\d+/, ':<port>');
  if (/[\\/]/.test(v) && !/\s/.test(v)) return '<path>';
  return v;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child = null;
let nextId = 1;
const pending = new Map();
const turnWaiters = new Map();
const usage = new Map();
const answers = new Map();
let buf = '';
let exited = null;
let leaked = 0;
let started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
let decide = 'accept';
const questions = [];

function send(o) { child.stdin.write(JSON.stringify(o) + '\n'); }
function request(method, params) {
  const id = nextId++;
  if (exited !== null) return Promise.resolve({ error: { message: `app-server exited (${exited})` } });
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send(params === undefined ? { id, method } : { id, method, params });
    setTimeout(() => { if (pending.delete(id)) resolve({ error: { message: `no answer to ${method}` } }); }, REQUEST_TIMEOUT_MS).unref();
  });
}

function onLine(line) {
  if (secrets.some((s) => line.includes(s))) leaked++;
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id != null && !m.method && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.id != null && m.method) {
    const isMcp = m.method.startsWith('mcpServer/');
    console.log(`${at()} asked: ${m.method}${isMcp ? ` -> ${decide}` : ''}`);
    if (isMcp) { questions.push({ method: m.method, params: redact(m.params) }); send({ id: m.id, result: decide === 'accept' ? { action: 'accept', content: {} } : { action: 'decline', content: null } }); }
    else send({ id: m.id, result: { decision: 'accept' } });
    return;
  }
  // Name and state only: a failed start's error can carry the server's command line.
  if (m.method === 'mcpServer/startupStatus/updated') console.log(`${at()} thread server ${m.params.name}: ${m.params.status}`);
  if (m.method === 'item/started' && m.params.item?.type === 'mcpToolCall') console.log(`${at()} mcpToolCall ${m.params.item.server}/${m.params.item.tool}`);
  if (m.method === 'item/completed' && m.params.item?.type === 'mcpToolCall') {
    const it = m.params.item;
    const msg = it.error ? String(it.error.message || '').replace(/\S*[\\/]\S*/g, '<path>').slice(0, 120) : '';
    const text = JSON.stringify(it.result?.content?.[0]?.text ?? '').slice(0, 40);
    console.log(`${at()} mcpToolCall ${it.server}/${it.tool} done: status ${it.status}${text !== '""' && text !== 'null' ? `, result ${text}` : ''}${msg ? `, error "${msg}"` : ''}`);
  }
  if (m.method === 'item/completed' && m.params.item?.type === 'agentMessage') answers.set(m.params.turnId, m.params.item.text);
  if (m.method === 'thread/tokenUsage/updated') usage.set(m.params.turnId, m.params.tokenUsage.last);
  if (m.method === 'turn/completed') {
    const w = turnWaiters.get(m.params.turn.id);
    if (w) { turnWaiters.delete(m.params.turn.id); w(m.params.turn); }
  }
}

async function shutdown() {
  child.stdin.end();
  const until = Date.now() + EXIT_GRACE_MS;
  while (exited === null && Date.now() < until) await sleep(100);
  if (exited !== null) return;
  if (process.platform === 'win32') {
    // A full path: Windows looks a bare program up in the current directory before PATH.
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise((resolve) => { const k = execFile(taskkill, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => resolve()); k.stdin?.end(); });
  } else {
    child.kill();
  }
}

async function turn(threadId, label, text, policy) {
  const r = await request('turn/start', { threadId, input: [{ type: 'text', text }], model: MODEL, effort: 'low', approvalPolicy: policy });
  if (r.error) { console.log(`${at()} ${label} refused: ${r.error.message}`); return; }
  const id = r.result.turn.id;
  const done = await new Promise((resolve) => {
    turnWaiters.set(id, resolve);
    setTimeout(() => resolve({ status: 'timeout' }), TURN_TIMEOUT_MS).unref();
  });
  await sleep(1500);
  const u = usage.get(id);
  console.log(`${at()} ${label} ${done.status}; answer ${JSON.stringify((answers.get(id) || '').trim().slice(0, 100))}; input ${u?.inputTokens} cached ${u?.cachedInputTokens}`);
}

(async () => {
  const stubA = await startHttpStub('sbhttp', (req) => req.headers.authorization === `Bearer ${TOKEN_A}`);
  const stubB = await startHttpStub('sbhdr', (req) => req.headers['x-probe-key'] === TOKEN_B);
  // The rows exactly as the app builds them from a project's server list and its own registration.
  const inj = buildMcpInjection({
    cwd: work,
    servers: [
      { name: 'sbhttp', transport: 'http', url: `http://127.0.0.1:${stubA.address().port}/mcp`, headers: { Authorization: `Bearer ${TOKEN_A}` } },
      { name: 'sbhdr', transport: 'http', url: `http://127.0.0.1:${stubB.address().port}/mcp`, headers: { 'X-Probe-Key': TOKEN_B } },
      { name: 'sbstdio', transport: 'stdio', command: process.execPath, args: [stdioFile, 'sbstdio', stdioLog], env: { SBSTDIO_SECRET: TOKEN_C } },
    ],
  });
  if (!inj) { console.error('buildMcpInjection emitted nothing'); process.exit(1); }
  if (TOOL_TIMEOUT_S !== null) inj.args.push('-c', `mcp_servers.sbhttp.tool_timeout_sec=${TOOL_TIMEOUT_S}`);
  // Shapes only: the keys of the argv and of the env, never a value.
  console.log(`emitted -c keys: ${inj.args.filter((a) => a !== '-c').map((a) => a.slice(0, a.indexOf('='))).join(', ')}`);
  console.log(`child env names: ${Object.keys(inj.env || {}).join(', ')}`);
  fs.writeFileSync(path.join(home, 'config.toml'), `model = '${MODEL}'\n`);

  const codex = resolveCodex();
  const env = { ...process.env, CODEX_HOME: home, ...inj.env };
  if (process.platform === 'win32') {
    // A shell because Codex is a `.cmd` shim; each argument is quoted and its double quotes escaped.
    const q = (a) => `"${a.replace(/"/g, '\\"')}"`;
    child = spawn(`${q(codex)} app-server ${inj.args.map(q).join(' ')}`, { shell: true, cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'] });
  } else {
    child = spawn(codex, ['app-server', ...inj.args], { cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'] });
  }
  started = Date.now();
  child.stdin.on('error', () => {});
  child.on('exit', (code) => {
    exited = code;
    for (const resolve of pending.values()) resolve({ error: { message: `app-server exited (${code})` } });
    pending.clear();
    for (const resolve of turnWaiters.values()) resolve({ status: `app-server exited (${code})` });
    turnWaiters.clear();
  });
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) onLine(line); }
  });

  const init = await request('initialize', { clientInfo: { name: 'switchboard_probe', version: '0.0.0' }, capabilities: { experimentalApi: true } });
  if (init.error) { console.log(`initialize: ${init.error.message}`); await shutdown(); process.exit(1); }
  send({ method: 'initialized' });
  console.log(`cli ${(init.result.userAgent || '').split(' ')[0]}, model ${MODEL}`);

  const call = (n) => `Call the tool whose name contains "${n}_ping" and tell me the word it returns. If there is no such tool, say NONE.`;
  const t1 = await request('thread/start', { cwd: work, model: MODEL, approvalPolicy: 'on-request', sandbox: 'read-only' });
  if (t1.error) { console.log(`thread/start: ${t1.error.message}`); await shutdown(); process.exit(1); }
  const th1 = t1.result.thread.id;
  await sleep(SETTLE_MS);
  decide = 'accept';
  await turn(th1, 'P1 on-request, sbhttp, accept', call('sbhttp'), 'on-request');
  if (DELAY_S !== null) {
    await shutdown();
    await sleep(500);
    stubA.close(); stubB.close();
    for (const e of stubLog.filter((x) => x.name === 'sbhttp' && /tools\/call/.test(x.what))) console.log(`${((e.at - started) / 1000).toFixed(1)}s stub ${e.name}: ${e.what}`);
    removeAuthCopy();
    console.log('auth copy removed');
    setTimeout(() => process.exit(), 300).unref();
    return;
  }
  decide = 'decline';
  await turn(th1, 'P2 on-request, sbhdr, decline', call('sbhdr'), 'on-request');
  decide = 'accept';
  await turn(th1, 'P3 on-request, sbstdio, accept', call('sbstdio'), 'on-request');
  const r = await request('config/mcpServer/reload');
  console.log(`${at()} R reload -> ${JSON.stringify(r.error || r.result)}`);
  await sleep(SETTLE_MS);

  const t2 = await request('thread/start', { cwd: work, model: MODEL, approvalPolicy: 'never', sandbox: 'read-only' });
  if (!t2.error) {
    await sleep(SETTLE_MS);
    await turn(t2.result.thread.id, 'P4 never, all three', 'Call each of the tools whose names contain "sbhttp_ping", "sbhdr_ping" and "sbstdio_ping", one after the other, and tell me for each the word it returned or that the call failed. If there is no such tool, say NONE.', 'never');
  } else {
    console.log(`thread/start (never): ${t2.error.message}`);
  }

  await shutdown();
  await sleep(500);
  stubA.close(); stubB.close();
  for (const l of fs.readFileSync(stdioLog, 'utf8').split('\n').filter(Boolean)) stubLog.push(JSON.parse(l));
  stubLog.sort((a, b) => a.at - b.at);
  for (const e of stubLog) console.log(`${((e.at - started) / 1000).toFixed(1)}s stub ${e.name}: ${e.what}`);
  console.log(`token value in the app-server's output: ${leaked ? `YES (${leaked} line(s))` : 'no'}`);
  console.log(`questions seen: ${questions.length}`);
  if (questions[0]) console.log(`first question, redacted: ${JSON.stringify(questions[0], null, 1)}`);
  removeAuthCopy();
  console.log('auth copy removed');
  setTimeout(() => process.exit(), 300).unref();
})();
