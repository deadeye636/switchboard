// Measure whether a running pipe session can take an MCP server that did not exist at its start (#910), first half.
// The second half, a session started without --strict-mcp-config, is scripts/measure-claude-mcp-hot-add-open.js.
// Starts claude with server "alpha" only (--strict-mcp-config), then:
//   T1  asks whether a beta tool is listed (expected: no)
//   C1  mcp_set_servers { alpha, beta }       -> response + mcp_status
//   T2  asks the model to CALL beta's tool    -> did the stub see tools/call? cache figures
//   C2  writes gamma into the --mcp-config file, then mcp_reconnect gamma -> response
//   C3  reload_plugins                         -> response (does the subtype exist?)
//   T3  asks whether a gamma tool is listed
//   C4  mcp_set_servers { beta } again with a CHANGED config, no model turn -> does the stub end and spawn again?
// Prints no path, no user server and no command name. Costs three short model turns (C4 costs none).
//
// Usage: node scripts/measure-claude-mcp-hot-add.js [<model>]
//   <model>  defaults to `haiku`. Run it from a directory you trust: Windows looks up the bare `claude` there first.
// The last measurement is in `docs/specs/32-claude-native.md` ("A server added while the session runs").
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const model = process.argv[2] || 'haiku';
const STUB = `'use strict';
const fs = require('fs');
const [, , name, logFile] = process.argv;
const note = (what) => fs.appendFileSync(logFile, JSON.stringify({ name, what, at: Date.now() }) + '\\n');
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
let buf = '';
note('spawned');
process.stdin.on('data', (chunk) => {
  buf += chunk; let end;
  while ((end = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, end); buf = buf.slice(end + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.method === 'initialize') { note('initialize'); reply(m.id, { protocolVersion: m.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } }); }
    else if (m.method === 'tools/list') { note('tools/list'); reply(m.id, { tools: [{ name: name + '_ping',
      description: 'Answers with a secret word.', inputSchema: { type: 'object', properties: {} } }] }); }
    else if (m.method === 'tools/call') { note('tools/call'); reply(m.id, { content: [{ type: 'text', text: 'word-' + name + '-42' }] }); }
    else if (m.id !== undefined && m.method) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }) + '\\n'); }
  }
});
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-mcp-hot-add-'));
const stubFile = path.join(dir, 'stub.js');
const logFile = path.join(dir, 'stub.log');
const configFile = path.join(dir, 'mcp.json');
fs.writeFileSync(stubFile, STUB);
fs.writeFileSync(logFile, '');
const server = (name, variant) => ({ type: 'stdio', command: process.execPath, args: [stubFile, name, logFile, ...(variant ? [variant] : [])] });
fs.writeFileSync(configFile, JSON.stringify({ mcpServers: { alpha: server('alpha') } }));

const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--permission-prompt-tool', 'stdio', '--no-session-persistence', '--model', model,
  '--mcp-config', configFile, '--strict-mcp-config'], { stdio: ['pipe', 'pipe', 'inherit'] });
child.on('error', (err) => { console.error(`could not start claude: ${err.code}`); process.exit(1); });
const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
const pending = new Map();
let n = 0;
function control(request) {
  const id = `c${++n}`;
  send({ type: 'control_request', request_id: id, request });
  return new Promise((resolve) => pending.set(id, resolve));
}
let turnDone = null;
let answer = '';
function turn(text) {
  answer = '';
  send({ type: 'user', message: { role: 'user', content: text } });
  return new Promise((resolve) => { turnDone = resolve; });
}
const brief = (r) => JSON.stringify(r).replace(/"(command|args)":("[^"]*"|\[[^\]]*\])/g, '"$1":"<x>"').slice(0, 400);
const status = async () => {
  const r = await control({ subtype: 'mcp_status' });
  const body = r.response || r;
  return (body.mcpServers || []).map((s) => `${s.name}:${s.status}${s.scope ? '/' + s.scope : ''}`).join(',');
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let buffered = '';
child.stdout.on('data', (chunk) => {
  buffered += chunk; let end;
  while ((end = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'system' && m.subtype === 'init') {
      console.log(`${at()} init: tools with _ping: ${(m.tools || []).filter((t) => /_ping/.test(t)).join(',') || 'none'}`);
    }
    if (m.type === 'control_response' && m.response) {
      const res = pending.get(m.response.request_id);
      if (res) { pending.delete(m.response.request_id); res(m.response); }
    }
    if (m.type === 'control_request' && m.request && m.request.subtype === 'can_use_tool') {
      console.log(`${at()} permission asked for ${m.request.tool_name} -> allow`);
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id,
        response: { behavior: 'allow', updatedInput: m.request.input || {} } } });
    }
    if (m.type === 'assistant') for (const c of (m.message && m.message.content) || []) {
      if (c.type === 'text') answer += c.text;
      if (c.type === 'tool_use') console.log(`${at()} tool_use ${c.name}`);
    }
    if (m.type === 'result') {
      const u = m.usage || {};
      console.log(`${at()} result ${m.subtype}; answer ${JSON.stringify(answer.trim().slice(0, 60))}; ` +
        `cache_read ${u.cache_read_input_tokens} cache_create ${u.cache_creation_input_tokens} input ${u.input_tokens}`);
      if (turnDone) { const d = turnDone; turnDone = null; d(); }
    }
  }
});

const timer = setTimeout(() => { console.error('no end after 300 s'); finish(); }, 300000);
function finish() {
  clearTimeout(timer);
  for (const l of fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
    const e = JSON.parse(l); console.log(`${((e.at - started) / 1000).toFixed(1)}s stub ${e.name}: ${e.what}`);
  }
  try { child.stdin.end(); } catch { /* closed */ }
  child.kill();
  setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* busy */ } process.exit(0); }, 1500);
}

(async () => {
  await sleep(4000);
  console.log(`${at()} status: ${await status()}`);
  await turn('Is there a tool whose name contains "beta_ping" in your tool list right now? Answer only yes or no.');

  const r1 = await control({ subtype: 'mcp_set_servers', servers: { alpha: server('alpha'), beta: server('beta') } });
  console.log(`${at()} C1 mcp_set_servers -> ${brief(r1)}`);
  await sleep(3000);
  console.log(`${at()} status: ${await status()}`);
  await turn('Call the tool whose name contains "beta_ping" and tell me the word it returns. If there is no such tool, say NONE.');

  fs.writeFileSync(configFile, JSON.stringify({ mcpServers: { alpha: server('alpha'), gamma: server('gamma') } }));
  const r2 = await control({ subtype: 'mcp_reconnect', serverName: 'gamma' });
  console.log(`${at()} C2 mcp_reconnect gamma -> ${brief(r2)}`);
  const r3 = await control({ subtype: 'reload_plugins' });
  // Only the shape: the answer lists the user's own commands, agents and plugins by name.
  const b3 = r3.response || {};
  console.log(`${at()} C3 reload_plugins -> ${r3.subtype === 'error' ? `error: ${r3.error}` : Object.entries(b3)
    .map(([k, v]) => (Array.isArray(v) ? `${k}[${v.length}]` : `${k}=${typeof v === 'object' ? '{…}' : v}`)).join(' ')}`);
  await sleep(3000);
  console.log(`${at()} status: ${await status()}`);
  await turn('Is there a tool whose name contains "gamma_ping" in your tool list right now? Answer only yes or no.');
  // C4: the same name with a changed configuration (an extra argument). The stub log shows an end and a second spawn.
  const r4 = await control({ subtype: 'mcp_set_servers', servers: { alpha: server('alpha'), beta: server('beta', 'v2') } });
  console.log(`${at()} C4 mcp_set_servers beta changed -> ${brief(r4)}`);
  await sleep(3000);
  console.log(`${at()} status: ${await status()}`);
  finish();
})();
