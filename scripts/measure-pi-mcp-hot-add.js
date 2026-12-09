// Measure whether a running Pi RPC session takes an MCP server added after its start (#910). Pi reads its servers from
// `<agent-dir>/mcp.json`; the run gets an agent directory of its own whose mcp.json names a throwaway stdio server
// "alpha", and a per-run extension that registers `/sb-reload`, which calls `ctx.reload()` (Pi's RPC mode has no reload
// command), and `/sb-tools`, which writes the tool names Pi lists (`pi.getAllTools()`, `pi.getActiveTools()`), so the
// tool list is read without a model turn. Then:
//   S0  the tools at start
//   W   mcp.json gains "beta", nothing sent                       -> tools (does it come by itself?)
//   P1  the prompt `/reload`                                     -> disposition (is Pi's own command reachable over RPC?), tools
//   P2  the prompt `/sb-reload`                                  -> disposition, tools
//   T2  with --turns only: asks the model to CALL beta_ping       -> did the stub see tools/call? cache figures
//   P3  mcp.json drops "alpha", the extension file is rewritten (its marker tool v1 -> v2), `/sb-reload`
//       -> tools (does a removal reach it? is a changed `-e` file read again?)
// The stub log says which servers were started and ended when. Prints figures, its own stubs' names, tool names and the
// model's short answers; no paths. `/reload` goes to the model as text (one short turn); --turns adds one more.
//
// Usage: node scripts/measure-pi-mcp-hot-add.js --dir=<dir> [--turns] [--provider=<id>] [--model=<id>]
//   --dir       A directory of its own: the agent directory is <dir>/agent (the account's `auth.json` is copied there
//               from ~/.pi/agent when missing, so delete <dir> afterwards), Pi runs in <dir>/work.
//   --provider  Default `anthropic`; --model default `claude-haiku-4-5`, the smallest the other Pi scripts use.
// The last measurement is in `docs/specs/30-pi-native.md` ("A server added while the session runs"). The app's own extension
// files, an http header across a reload and a reload during a turn: `scripts/measure-pi-mcp-app-rows.js`.
'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const args = process.argv.slice(2);
const opt = (name, dflt = null) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const base = opt('dir');
const PROVIDER = opt('provider', 'anthropic');
const MODEL = opt('model', 'claude-haiku-4-5');
const TURNS = args.includes('--turns');
if (!base || !/^[\w.-]+$/.test(PROVIDER) || !/^[\w.-]+$/.test(MODEL)) {
  console.error('Usage: node scripts/measure-pi-mcp-hot-add.js --dir=<dir> [--turns] [--provider=<id>] [--model=<id>]');
  process.exit(1);
}
const TURN_TIMEOUT_MS = 120000;
const SETTLE_MS = 4000;

const agentDir = path.join(base, 'agent');
const work = path.join(base, 'work');
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(work, { recursive: true });
const authDst = path.join(agentDir, 'auth.json');
if (!fs.existsSync(authDst)) {
  const authSrc = path.join(os.homedir(), '.pi', 'agent', 'auth.json');
  if (!fs.existsSync(authSrc)) { console.error('No auth.json in ~/.pi/agent: log in to Pi first.'); process.exit(1); }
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
const mcpFile = path.join(agentDir, 'mcp.json');
const writeServers = (names) => fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) =>
  [n, { command: process.execPath, args: [stubFile, n, logFile] }])) }, null, 2));
writeServers(['alpha']);
const extFile = path.join(base, 'sb-reload.ts');
const toolsFile = path.join(base, 'tools.json');
// The extension also registers a tool named after its version, so a rewritten file shows whether a reload reads it again
// (the app hands Pi its own servers through per-spawn `-e` files, spec 31 and #808).
const writeExtension = (version) => fs.writeFileSync(extFile, `export default function (pi: any) {
  pi.registerCommand('sb-reload', { description: 'Reload resources', handler: async (_args: string, ctx: any) => { await ctx.reload(); } });
  pi.registerCommand('sb-tools', { description: 'Write the tool names', handler: async () => {
    const all = (pi.getAllTools() || []).map((t: any) => t.name);
    require('fs').writeFileSync(${JSON.stringify(toolsFile)}, JSON.stringify({ all, active: pi.getActiveTools() }));
  } });
  pi.registerTool({ name: 'sb_marker_${version}', label: 'marker', description: 'A marker.', parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }) });
}
`);
writeExtension('v1');

// The paths go into a cmd.exe command line in double quotes, so a character it would read is refused.
for (const p of [path.resolve(base)]) if (/["%]/.test(p)) { console.error('A path holding " or % is not supported.'); process.exit(1); }
// A shell because Pi is a `.cmd` shim on Windows. The shim comes from an absolute PATH entry, because cmd.exe looks a bare
// name up in the current directory first (CLAUDE.md reflex 10).
function resolvePi() {
  const names = process.platform === 'win32' ? ['pi.cmd', 'pi.exe'] : ['pi'];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const name of names) { const file = path.join(entry, name); if (fs.existsSync(file)) return file; }
  }
  console.error('pi not found on an absolute PATH entry'); process.exit(1);
}
const q = (s) => `"${s}"`;
const child = spawn(`${q(resolvePi())} --mode rpc --no-session --agent-dir ${q(agentDir)} --provider ${PROVIDER} --model ${MODEL} -e ${q(extFile)}`,
  { shell: true, cwd: work, stdio: ['pipe', 'pipe', 'ignore'] });
child.stdin.on('error', () => {});
const started = Date.now();
const at = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
let nextId = 1;
const pending = new Map();
let settled = null;
let answer = '';
let usage = null;
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'response' && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.type === 'tool_execution_start') console.log(`${at()} tool ${m.toolName}`);
  if (m.type === 'message_end' && m.message && m.message.role === 'assistant') {
    usage = m.message.usage || usage;
    if (m.message.stopReason === 'error') answer += `[error: ${String(m.message.errorMessage).slice(0, 120)}]`;
    for (const c of m.message.content || []) if (c.type === 'text') answer += c.text;
  }
  if (m.type === 'agent_settled' && settled) { const s = settled; settled = null; s(); }
});
const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
const command = (o) => { const id = `r${nextId++}`; send({ ...o, id }); return new Promise((resolve) => pending.set(id, resolve)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The tools Pi lists, asked through the extension and not the model, so no turn and no account is needed.
async function tools(label) {
  try { fs.unlinkSync(toolsFile); } catch { /* none yet */ }
  const r = await command({ type: 'prompt', message: '/sb-tools' });
  await sleep(500);
  let t = { all: [], active: [] };
  try { t = JSON.parse(fs.readFileSync(toolsFile, 'utf8')); } catch { /* not written */ }
  const ours = (list) => list.filter((n) => /(alpha|beta|gamma)_ping|sb_marker/.test(n)).join(',') || 'none';
  console.log(`${at()} ${label} (${r.success ? r.data.disposition : 'refused'}) all [${ours(t.all)}] active [${ours(t.active)}]`);
}

async function prompt(label, message) {
  answer = ''; usage = null;
  const waitSettled = new Promise((resolve) => { settled = resolve; setTimeout(resolve, TURN_TIMEOUT_MS).unref(); });
  const r = await command({ type: 'prompt', message });
  const disposition = r.success ? r.data && r.data.disposition : `refused: ${String(r.error).slice(0, 120)}`;
  if (disposition === 'started' || disposition === 'queued') await waitSettled; else settled = null;
  const u = usage || {};
  console.log(`${at()} ${label} disposition ${disposition}; answer ${JSON.stringify(answer.trim().slice(0, 80))}; ` +
    `input ${u.input} read ${u.cacheRead} write ${u.cacheWrite}`);
}

(async () => {
  await sleep(SETTLE_MS);
  await tools('S0');
  writeServers(['alpha', 'beta']);
  await sleep(SETTLE_MS);
  await tools('W (written, no reload)');
  await prompt('P1 /reload', '/reload');
  await sleep(SETTLE_MS);
  await tools('P1');
  await prompt('P2 /sb-reload', '/sb-reload');
  await sleep(SETTLE_MS);
  await tools('P2');
  if (TURNS) await prompt('T2', 'Call the tool named beta_ping (possibly prefixed with its server) and tell me the word it returns. If there is none, say NONE.');
  writeServers(['beta']);
  writeExtension('v2');
  await prompt('P3 /sb-reload (alpha dropped)', '/sb-reload');
  await sleep(SETTLE_MS);
  await tools('P3');
  child.stdin.end();
  await sleep(3000);
  if (child.exitCode === null) {
    if (process.platform === 'win32') {
      // A full path: Windows looks a bare program up in the current directory before PATH.
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      await new Promise((resolve) => { const k = execFile(taskkill, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => resolve()); k.stdin?.end(); });
    } else child.kill();
  }
  for (const l of fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
    const e = JSON.parse(l); console.log(`${((e.at - started) / 1000).toFixed(1)}s stub ${e.name}: ${e.what}`);
  }
  process.exit(0);
})();
