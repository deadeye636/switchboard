// Measure whether a running Codex app-server thread takes an MCP server added after its start (#910). One app-server
// with its own CODEX_HOME whose config.toml names a throwaway stdio server "alpha", and a second one, "delta", handed over
// as a `-c` launch override the way this app hands a launch its own servers; one thread. Then:
//   T1  asks whether beta_ping is listed (expected: no)
//   W   config.toml gains "beta", no request                    -> mcpServerStatus/list (does it come by itself?)
//   R1  config/mcpServer/reload                                  -> answer, the thread's server states, mcpServerStatus/list
//   T2  asks the model to CALL beta_ping on the same thread      -> did the stub see tools/call? cached tokens
//   R2  config.toml drops "alpha", config/mcpServer/reload       -> the thread's server states (does a removal reach it?)
//   T3  asks which of alpha_ping and delta_ping are still listed (does the `-c` server survive two reloads?)
// The thread's server states come from `mcpServer/startupStatus/updated`. Prints figures, its own stubs' names and the
// model's short answers; no paths. Costs three short turns.
//
// Usage: node scripts/measure-codex-mcp-hot-add.js --home=<dir> [--model=<id>] [--approval=never|on-request]
//   --home   A directory of its own: CODEX_HOME becomes <dir>/home, the CLI runs in <dir>/work, the stub and its log go
//            to <dir>. The account's `auth.json` is copied there from $CODEX_HOME or ~/.codex when missing, so delete
//            <dir> afterwards.
//   --model  Default `gpt-6-luna`, the smallest model the account accepted when this was written.
//   --approval  The thread's approval policy, default `on-request` (Codex then asks before a server's tool; the script
//            accepts). Under `never` such a call fails.
// The last measurement is in `docs/specs/49-codex-native.md` ("A server added while the session runs").
'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const args = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const base = opt('home');
const MODEL = opt('model', 'gpt-6-luna');
const APPROVAL = opt('approval', 'on-request');
if (!base || !/^[\w.-]+$/.test(MODEL) || !['never', 'on-request'].includes(APPROVAL)) {
  console.error('Usage: node scripts/measure-codex-mcp-hot-add.js --home=<dir> [--model=<id>] [--approval=never|on-request]');
  process.exit(1);
}
const TURN_TIMEOUT_MS = 180000;
const REQUEST_TIMEOUT_MS = 60000;
const EXIT_GRACE_MS = 5000;
const SETTLE_MS = 4000;

const home = path.join(base, 'home');
const work = path.join(base, 'work');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(work, { recursive: true });
const authDst = path.join(home, 'auth.json');
if (!fs.existsSync(authDst)) {
  const authSrc = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json');
  if (!fs.existsSync(authSrc)) { console.error('No auth.json in $CODEX_HOME or ~/.codex: log in to Codex first.'); process.exit(1); }
  fs.copyFileSync(authSrc, authDst);
}

const STUB = `'use strict';
const fs = require('fs');
const [, , name, logFile] = process.argv;
const note = (what) => fs.appendFileSync(logFile, JSON.stringify({ name, what, at: Date.now() }) + '\\n');
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
let buf = '';
note('spawned');
process.stdin.on('end', () => { note('stdin end'); process.exit(0); });
process.stdin.on('data', (chunk) => {
  buf += chunk; let end;
  while ((end = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, end); buf = buf.slice(end + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.method === 'initialize') { note('initialize'); reply(m.id, { protocolVersion: m.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } }); }
    else if (m.method === 'tools/list') { reply(m.id, { tools: [{ name: name + '_ping',
      description: 'Answers with a secret word.', inputSchema: { type: 'object', properties: {} } }] }); }
    else if (m.method === 'tools/call') { note('tools/call'); reply(m.id, { content: [{ type: 'text', text: 'word-' + name }] }); }
    else if (m.id !== undefined && m.method) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }) + '\\n'); }
  }
});
`;
const stubFile = path.join(base, 'stub.js');
const logFile = path.join(base, 'stub.log');
fs.writeFileSync(stubFile, STUB);
fs.writeFileSync(logFile, '');
// The paths go into TOML literal strings and a cmd.exe command line, so a character either would read is refused.
for (const p of [process.execPath, path.resolve(base)]) {
  if (/['"%]/.test(p)) { console.error('A path holding \' " or % is not supported.'); process.exit(1); }
}
// TOML literal strings: a Windows path needs no escaping in single quotes.
const toml = (names) => [`model = '${MODEL}'`, ''].concat(names.flatMap((n) => [
  `[mcp_servers.${n}]`, `command = '${process.execPath}'`, `args = ['${stubFile}', '${n}', '${logFile}']`, ''])).join('\n');
const configFile = path.join(home, 'config.toml');
fs.writeFileSync(configFile, toml(['alpha']));

// "delta" is handed over the way this app hands a launch its own servers (spec 34): a `-c` override, not config.toml.
const override = `mcp_servers.delta={command='${process.execPath}',args=['${stubFile}','delta','${logFile}']}`;
// A shell because Codex is a `.cmd` shim on Windows. The shim comes from an absolute PATH entry, because cmd.exe looks a
// bare name up in the current directory first (CLAUDE.md reflex 10).
function resolveCodex() {
  const names = process.platform === 'win32' ? ['codex.cmd', 'codex.exe'] : ['codex'];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const name of names) { const file = path.join(entry, name); if (fs.existsSync(file)) return file; }
  }
  console.error('codex not found on an absolute PATH entry'); process.exit(1);
}
const child = spawn(`"${resolveCodex()}" app-server -c "${override}"`, { shell: true, cwd: work, env: { ...process.env, CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'] });
child.stdin.on('error', () => {});
const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

let nextId = 1;
const pending = new Map();
const turnWaiters = new Map();
const usage = new Map();
const answers = new Map();
let buf = '';
let exited = null;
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
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id != null && !m.method && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); continue; }
    if (m.id != null && m.method) {
      // Every question is accepted: an MCP tool call is asked through an elicitation, anything else as a decision.
      console.log(`${at()} asked: ${m.method}`);
      send({ id: m.id, result: m.method.startsWith('mcpServer/') ? { action: 'accept', content: {} } : { decision: 'accept' } });
      continue;
    }
    // Name and state only: a failed start's error can carry the server's command line.
    if (m.method === 'mcpServer/startupStatus/updated') console.log(`${at()} thread server ${m.params.name}: ${m.params.status}`);
    if (m.method === 'item/started' && m.params.item?.type === 'mcpToolCall') console.log(`${at()} mcpToolCall ${m.params.item.server}/${m.params.item.tool}`);
    if (m.method === 'item/completed' && m.params.item?.type === 'mcpToolCall') {
      const it = m.params.item;
      // The error's sentence without anything that looks like a path.
      const msg = it.error ? String(it.error.message || '').replace(/\S*[\\/]\S*/g, '<path>').slice(0, 100) : '';
      console.log(`${at()} mcpToolCall done: status ${it.status}${msg ? `, error "${msg}"` : ''}`);
    }
    if (m.method === 'item/completed' && m.params.item?.type === 'agentMessage') answers.set(m.params.turnId, m.params.item.text);
    if (m.method === 'thread/tokenUsage/updated') usage.set(m.params.turnId, m.params.tokenUsage.last);
    if (m.method === 'turn/completed') {
      const w = turnWaiters.get(m.params.turn.id);
      if (w) { turnWaiters.delete(m.params.turn.id); w(m.params.turn); }
    }
  }
});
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function status(label) {
  const r = await request('mcpServerStatus/list', {});
  if (r.error) { console.log(`${at()} ${label} status: error ${r.error.message}`); return; }
  const rows = (r.result.data || r.result.servers || []).map((s) => `${s.name}:${Object.keys(s.tools || {}).length} tool(s)`);
  console.log(`${at()} ${label} status: [${rows.join(', ')}]`);
}

async function turn(threadId, label, text) {
  const r = await request('turn/start', { threadId, input: [{ type: 'text', text }], model: MODEL, effort: 'low' });
  if (r.error) { console.log(`${at()} ${label} refused: ${r.error.message}`); return; }
  const id = r.result.turn.id;
  const done = await new Promise((resolve) => {
    turnWaiters.set(id, resolve);
    setTimeout(() => resolve({ status: 'timeout' }), TURN_TIMEOUT_MS).unref();
  });
  await sleep(1500);
  const u = usage.get(id);
  console.log(`${at()} ${label} ${done.status}; answer ${JSON.stringify((answers.get(id) || '').trim().slice(0, 80))}; ` +
    `input ${u?.inputTokens} cached ${u?.cachedInputTokens}`);
}

(async () => {
  const init = await request('initialize', { clientInfo: { name: 'switchboard_probe', version: '0.0.0' }, capabilities: { experimentalApi: true } });
  if (init.error) { console.log(`initialize: ${init.error.message}`); await shutdown(); process.exit(1); }
  send({ method: 'initialized' });
  console.log(`cli ${(init.result.userAgent || '').split(' ')[0]}, model ${MODEL}`);
  const t = await request('thread/start', { cwd: work, model: MODEL, approvalPolicy: APPROVAL, sandbox: 'read-only' });
  if (t.error) { console.log(`thread/start: ${t.error.message}`); await shutdown(); process.exit(1); }
  const threadId = t.result.thread.id;
  await sleep(SETTLE_MS);
  await status('S0');
  await turn(threadId, 'T1', 'Is there a tool whose name contains "beta_ping" available to you right now? Answer only yes or no.');

  fs.writeFileSync(configFile, toml(['alpha', 'beta']));
  await sleep(SETTLE_MS);
  await status('W (written, no reload)');
  const r1 = await request('config/mcpServer/reload');
  console.log(`${at()} R1 reload -> ${JSON.stringify(r1.error || r1.result)}`);
  await sleep(SETTLE_MS);
  await status('R1');
  await turn(threadId, 'T2', 'Call the tool whose name contains "beta_ping" and tell me the word it returns. If there is no such tool, say NONE.');

  fs.writeFileSync(configFile, toml(['beta']));
  const r2 = await request('config/mcpServer/reload');
  console.log(`${at()} R2 reload (alpha dropped) -> ${JSON.stringify(r2.error || r2.result)}`);
  await sleep(SETTLE_MS);
  await status('R2');
  await turn(threadId, 'T3', 'Which of these tools are available to you right now: alpha_ping, delta_ping? Answer only with the names that exist, comma separated, or NONE.');

  await shutdown();
  await sleep(500);
  for (const l of fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
    const e = JSON.parse(l); console.log(`${((e.at - started) / 1000).toFixed(1)}s stub ${e.name}: ${e.what}`);
  }
  setTimeout(() => process.exit(), 300).unref();
})();
