// Measure whether a running pipe session takes an MCP server added after its start (#910), second half: a session
// started the way the app starts one, in a project folder whose .mcp.json names "alpha", with a per-session
// --mcp-config file naming "delta" (the app passes its own servers that way) and, with `strict`, also
// --strict-mcp-config (the app's MCP prune). Without `strict` the user's own servers load too; only their count and
// scopes are printed, never names. The first half, a bare --strict-mcp-config session, is
// scripts/measure-claude-mcp-hot-add.js. It costs one short model turn.
//   S0  status at start
//   C1  .mcp.json gains "gamma", then reload_plugins          -> response keys, status
//   C2  mcp_set_servers { beta } (beta only)                    -> response, status (do alpha / delta / user servers stay?)
//   T1  asks which of alpha_ping, beta_ping, gamma_ping, delta_ping exist
//   C3  mcp_set_servers {}                                      -> response, status (does beta go, do delta and the others stay?)
// Usage: node scripts/measure-claude-mcp-hot-add-open.js <projectDir> [<model>] [strict]
//   <projectDir>  a throwaway folder; the script writes .mcp.json, mcp-config.json, stub.js and stub.log into it and
//                 leaves them.
//   <model>       defaults to `haiku`.
//   claude comes from an absolute PATH entry, never from <projectDir> or the current directory.
// The last measurement is in `docs/specs/32-claude-native.md` ("A server added while the session runs").
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const projectDir = process.argv[2];
// `strict` may stand in either position after <projectDir>, so `<dir> strict` does not run as model "strict".
const rest = process.argv.slice(3);
const strict = rest.includes('strict');
const model = rest.find((a) => a !== 'strict') || 'haiku';
if (!projectDir) { console.error('usage: <projectDir> [<model>] [strict]'); process.exit(2); }
fs.mkdirSync(projectDir, { recursive: true });
const STUB = `'use strict';
const fs = require('fs');
const [, , name, logFile] = process.argv;
const note = (what) => fs.appendFileSync(logFile, JSON.stringify({ name, what, at: Date.now() }) + '\\n');
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
let buf = '';
note('spawned');
process.on('exit', () => note('exit'));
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
const stubFile = path.join(projectDir, 'stub.js');
const logFile = path.join(projectDir, 'stub.log');
const mcpJson = path.join(projectDir, '.mcp.json');
fs.writeFileSync(stubFile, STUB);
fs.writeFileSync(logFile, '');
const server = (name) => ({ type: 'stdio', command: process.execPath, args: [stubFile, name, logFile] });
fs.writeFileSync(mcpJson, JSON.stringify({ mcpServers: { alpha: server('alpha') } }, null, 2));
const mcpConfig = path.join(projectDir, 'mcp-config.json');
fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { delta: server('delta') } }, null, 2));

// The session runs with <projectDir> as cwd, and Windows looks a bare name up there before PATH (CLAUDE.md
// reflex 10), so claude is resolved from absolute PATH entries first.
function resolveClaude() {
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const name of names) {
      const file = path.join(entry, name);
      if (fs.existsSync(file)) return file;
    }
  }
  console.error('claude not found on an absolute PATH entry'); process.exit(1);
}

const child = spawn(resolveClaude(), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--permission-prompt-tool', 'stdio', '--no-session-persistence', '--model', model,
  '--mcp-config', mcpConfig, ...(strict ? ['--strict-mcp-config'] : [])],
  { cwd: projectDir, stdio: ['pipe', 'pipe', 'inherit'] });
child.on('error', (err) => { console.error(`could not start claude: ${err.code}`); process.exit(1); });
console.log(`mode: ${strict ? 'strict' : 'open'}`);
const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
const pending = new Map();
let n = 0;
const control = (request) => { const id = `c${++n}`; send({ type: 'control_request', request_id: id, request });
  return new Promise((resolve) => pending.set(id, resolve)); };
let turnDone = null; let answer = '';
const turn = (text) => { answer = ''; send({ type: 'user', message: { role: 'user', content: text } });
  return new Promise((resolve) => { turnDone = resolve; }); };
const OURS = new Set(['alpha', 'beta', 'gamma', 'delta']);
// `added` / `removed` of mcp_set_servers: our names, and only a count of any other, so a CLI that ever touched the
// user's servers would not print their names.
const changes = (r) => {
  if (r.subtype === 'error') return `error: ${r.error}`;
  const b = r.response || {};
  const part = (k) => { const v = b[k] || []; const ours = v.filter((x) => OURS.has(x));
    return `${k}[${ours.join(',')}${v.length > ours.length ? ` +${v.length - ours.length} other` : ''}]`; };
  return `${part('added')} ${part('removed')} errors{${Object.keys(b.errors || {}).length}}`;
};
const status = async () => {
  const r = await control({ subtype: 'mcp_status' });
  const list = ((r.response || r).mcpServers) || [];
  const ours = list.filter((s) => OURS.has(s.name)).map((s) => `${s.name}:${s.status}/${s.scope}`);
  const others = {};
  for (const s of list) if (!OURS.has(s.name)) { const k = `${s.scope}:${s.status}`; others[k] = (others[k] || 0) + 1; }
  return `ours [${ours.join(',') || 'none'}] others ${JSON.stringify(others)}`;
};
const shape = (r) => { const b = r.response || {}; if (r.subtype === 'error') return `error: ${r.error}`;
  return Object.entries(b).map(([k, v]) => Array.isArray(v) ? `${k}[${v.length}]` : (v && typeof v === 'object'
    ? `${k}{${Object.keys(v).length}}` : `${k}=${v}`)).join(' '); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let buffered = '';
child.stdout.on('data', (chunk) => {
  buffered += chunk; let end;
  while ((end = buffered.indexOf('\n')) >= 0) {
    const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'system' && m.subtype === 'init') {
      console.log(`${at()} init: ours ${(m.tools || []).filter((t) => /(alpha|beta|gamma|delta)_ping/.test(t)).join(',') || 'none'}; mcp tools total ${(m.tools || []).filter((t) => t.startsWith('mcp__')).length}`);
    }
    if (m.type === 'control_response' && m.response) {
      const res = pending.get(m.response.request_id); if (res) { pending.delete(m.response.request_id); res(m.response); }
    }
    if (m.type === 'control_request' && m.request && m.request.subtype === 'can_use_tool') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id,
        response: { behavior: 'allow', updatedInput: m.request.input || {} } } });
    }
    if (m.type === 'assistant') for (const c of (m.message && m.message.content) || []) if (c.type === 'text') answer += c.text;
    if (m.type === 'result') {
      const u = m.usage || {};
      console.log(`${at()} result; answer ${JSON.stringify(answer.trim().slice(0, 80))}; cache_read ${u.cache_read_input_tokens} cache_create ${u.cache_creation_input_tokens}`);
      if (turnDone) { const d = turnDone; turnDone = null; d(); }
    }
  }
});
const timer = setTimeout(() => { console.error('no end after 300 s'); finish(); }, 300000);
function finish() {
  clearTimeout(timer);
  try { child.stdin.end(); } catch { /* closed */ }
  child.kill();
  setTimeout(() => {
    for (const l of fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
      const e = JSON.parse(l); console.log(`${((e.at - started) / 1000).toFixed(1)}s stub ${e.name}: ${e.what}`);
    }
    process.exit(0);
  }, 1500);
}

(async () => {
  await sleep(12000);
  console.log(`${at()} S0 ${await status()}`);
  fs.writeFileSync(mcpJson, JSON.stringify({ mcpServers: { alpha: server('alpha'), gamma: server('gamma') } }, null, 2));
  const r1 = await control({ subtype: 'reload_plugins' });
  console.log(`${at()} C1 reload_plugins -> ${shape(r1)}`);
  await sleep(4000);
  console.log(`${at()} C1 ${await status()}`);
  const r2 = await control({ subtype: 'mcp_set_servers', servers: { beta: server('beta') } });
  console.log(`${at()} C2 mcp_set_servers {beta} -> ${changes(r2)}`);
  await sleep(4000);
  console.log(`${at()} C2 ${await status()}`);
  await turn('Which of these tools are in your tool list right now (search for them if needed): alpha_ping, beta_ping, gamma_ping, delta_ping? Answer only with the names that exist, comma separated, or NONE.');
  const r3 = await control({ subtype: 'mcp_set_servers', servers: {} });
  console.log(`${at()} C3 mcp_set_servers {} -> ${changes(r3)}`);
  await sleep(3000);
  console.log(`${at()} C3 ${await status()}`);
  finish();
})();
