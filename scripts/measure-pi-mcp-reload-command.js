// Drives the app's REAL pi-native MCP reload end to end against a real Pi, without a model or an account (#910, plan T10, spec 50).
// The files are written with the app's generators (the runtime extension, the resources extension with its stdio section, the http
// injection); the reload line is built by the backend's own `mcpReloadCommand`, the reports are read by the backend's own decoder
// and the answer by its instance (`createInstance`): what runs here is what a session runs. A fake provider (a per-run extension)
// makes a turn possible, so a reload while a turn streams is driven as well. Stub stdio and http MCP servers, no real server.
//   L0   the dialog's list (`serversCommand` + `serverList`) at the start: stdio "alpha", http "web" (one header, from launch)
//   R1   a reload: alpha dropped, beta (stdio) and web2 (http, no header) added, hdr (http, a header) added -> the answer, the list
//   R2   a reload with nothing changed                            -> the answer
//   R3   a reload while a turn streams                             -> the answer (a refusal), the turn untouched
// Prints figures, stub names and tool names; no paths and no header value.
// Usage: node scripts/measure-pi-mcp-reload-command.js --dir=<dir>   (<dir> of its own; delete it afterwards; no account file is copied)
'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const readline = require('readline');
const resources = require('../src/backends/pi/resources-extension');
const mcpSection = require('../src/backends/pi/mcp-section');
const mcpInject = require('../src/backends/pi/mcp-inject');
const runtimeExtension = require('../src/backends/pi-native/runtime-extension');
const protocol = require('../src/backends/pi-native/rpc-protocol');

const dirArg = (process.argv.slice(2).find((a) => a.startsWith('--dir=')) || '').slice(6);
const base = dirArg ? path.resolve(dirArg) : '';
if (!base) { console.error('Usage: node scripts/measure-pi-mcp-reload-command.js --dir=<dir>'); process.exit(1); }
if (/["%]/.test(base)) { console.error('A path holding " or % is not supported.'); process.exit(1); }
const SETTLE_MS = 4000;
const agentDir = path.join(base, 'agent');
const work = path.join(base, 'work');
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(work, { recursive: true });

const STUB = `'use strict';
const name = process.argv[2];
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
let buf = '';
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buf += chunk; let end;
  while ((end = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, end); buf = buf.slice(end + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.method === 'initialize') reply(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } });
    else if (m.method === 'tools/list') reply(m.id, { tools: [{ name: name + '_ping', description: 'Answers.', inputSchema: { type: 'object', properties: {} } }] });
    else if (m.method === 'tools/call') reply(m.id, { content: [{ type: 'text', text: 'word-' + name }] });
  }
});
`;
const stubFile = path.join(base, 'stub.js');
fs.writeFileSync(stubFile, STUB);

const HEADER = 'X-Sb-Probe';
const httpServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let m = null;
    try { m = JSON.parse(body); } catch { /* not JSON */ }
    const name = req.url.replace(/^\//, '') || 'web';
    if (req.method !== 'POST' || !m) { res.writeHead(405); res.end(); return; }
    const json = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result })); };
    if (m.id === undefined) { res.writeHead(202); res.end(); return; }
    if (m.method === 'initialize') return json({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } });
    if (m.method === 'tools/list') return json({ tools: [{ name: name + '_ping', description: 'Answers.', inputSchema: { type: 'object', properties: {} } }] });
    if (m.method === 'tools/call') return json({ content: [{ type: 'text', text: 'word-' + name }] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }));
  });
});

const SB_EXT = `import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
function streamFake(model: any, _context: any, options: any): any {
  const stream = createAssistantMessageEventStream();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const msg: any = { role: "assistant", content: [{ type: "text", text: "" }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: Date.now() };
  (async () => {
    stream.push({ type: "start", partial: { ...msg } });
    stream.push({ type: "text_start", contentIndex: 0, partial: { ...msg } });
    for (let i = 1; i <= 8; i++) {
      await new Promise((r) => setTimeout(r, 600));
      if (options && options.signal && options.signal.aborted) { stream.push({ type: "error", reason: "aborted", error: { ...msg, stopReason: "aborted", errorMessage: "aborted" } }); stream.end(); return; }
      msg.content[0].text += "tick" + i + " ";
      stream.push({ type: "text_delta", contentIndex: 0, delta: "tick" + i + " ", partial: { ...msg } });
    }
    stream.push({ type: "text_end", contentIndex: 0, content: msg.content[0].text, partial: { ...msg } });
    stream.push({ type: "done", reason: "stop", message: { ...msg } });
    stream.end();
  })();
  return stream;
}
export default function (pi: any) {
  pi.registerProvider("sbfake", {
    baseUrl: "http://127.0.0.1:1", apiKey: "x", api: "sb-fake-api",
    models: [{ id: "fake-1", name: "Fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000 }],
    streamSimple: streamFake,
  });
}
`;
const sbFile = path.join(base, 'sb.ts');
fs.writeFileSync(sbFile, SB_EXT);

function resolvePi() {
  const names = process.platform === 'win32' ? ['pi.cmd', 'pi.exe'] : ['pi'];
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    if (!entry || !path.isAbsolute(entry)) continue;
    for (const name of names) { const file = path.join(entry, name); if (fs.existsSync(file)) return file; }
  }
  console.error('pi not found on an absolute PATH entry'); process.exit(1);
}
const q = (s) => `"${s}"`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stdioRow = (name) => ({ name, transport: 'stdio', command: process.execPath, args: [stubFile, name], env: {} });

async function main() {
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const urlOf = (name) => `http://127.0.0.1:${httpServer.address().port}/${name}`;
  const launchHttp = [{ name: 'web', transport: 'http', url: urlOf('web'), headers: { [HEADER]: 'v-probe' } }];
  const appExt = resources.writeResourcesExtension({ dir: base, tag: 'm1', mcp: true });
  const inject = mcpInject.buildMcpInjection({ dir: base, tag: 'h1', servers: launchHttp });
  const runtime = runtimeExtension.writeRuntimeExtension({ dir: base, tag: 'r1', options: { approvalGate: false } });
  if (!appExt || !inject || !runtime) { console.error('the app generators declined'); process.exit(1); }
  const env = { ...process.env, ...mcpSection.envFor([stdioRow('alpha')]), ...inject.env };
  const child = spawn(`${q(resolvePi())} --mode rpc --no-session --agent-dir ${q(agentDir)} --provider sbfake --model fake-1 -e ${q(sbFile)} -e ${q(appExt.file)} -e ${q(inject.args[1])} ${runtime.args.join(' ').replace(/(--extension) (.*)/, `$1 ${q(runtime.args[1])}`)}`,
    { shell: true, cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  const instance = protocol.createInstance();
  const decoder = instance.createDecoder({ cwd: work });
  const pending = new Map();
  let nextId = 1;
  let settled = null;
  const ops = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'response') { const hit = pending.get(m.id); if (hit) { pending.delete(m.id); hit(m); } return; }
    if (m.type === 'agent_settled' && settled) { const s = settled; settled = null; s(); }
    for (const op of decoder.decode(m) || []) ops.push(op);
  });
  const fail = (why) => { console.error(why); try { child.kill(); } catch { /* gone */ } process.exit(1); };
  child.on('exit', (code) => fail(`Pi ended early (exit ${code})`));
  const request = (build) => new Promise((resolve) => {
    const id = `r${nextId++}`;
    const timer = setTimeout(() => fail(`no answer to ${id}`), 30000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify(build(id)) + '\n');
  });
  const list = async (label) => {
    const res = await request(protocol.serversCommand);
    const view = instance.serverList(res);
    console.log(`${label}: ${view ? view.rows.map((r) => `${r.name}[${r.state}, ${r.tools} tool(s)]`).join(' ') || 'no servers' : 'no list'}`);
  };
  const reload = async (label, rows, previous) => {
    const res = await request((id) => protocol.mcpReloadCommand(id, { rows, previous }));
    console.log(`${label}: response ${res.success ? res.data && res.data.disposition : 'refused'}; answer ${JSON.stringify(instance.mcpReloadResult(res))}`);
    await sleep(SETTLE_MS);
  };

  await sleep(SETTLE_MS);
  await list('L0');
  const prev = [...launchHttp, stdioRow('alpha')];
  await reload('R1', [launchHttp[0], stdioRow('beta'), { name: 'web2', transport: 'http', url: urlOf('web2'), headers: {} }, { name: 'hdr', transport: 'http', url: urlOf('hdr'), headers: { [HEADER]: 'x' } }], prev);
  await list('L1');
  const now = [launchHttp[0], stdioRow('beta'), { name: 'web2', transport: 'http', url: urlOf('web2'), headers: {} }];
  await reload('R2', now, now);
  await list('L2');
  const turnDone = new Promise((resolve) => { settled = resolve; setTimeout(resolve, 40000).unref(); });
  const turn = await request((id) => ({ id, type: 'prompt', message: 'say something' }));
  console.log(`R3 turn: ${turn.data && turn.data.disposition}`);
  await sleep(1500);
  await reload('R3 during the turn', now, now);
  await turnDone;
  console.log(`R3 the turn settled; notices seen: ${ops.filter((o) => o.op === 'notice').length}`);

  child.removeAllListeners('exit');
  child.stdin.end();
  await sleep(3000);
  if (child.exitCode === null) {
    if (process.platform === 'win32') {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      await new Promise((resolve) => { const k = execFile(taskkill, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => resolve()); k.stdin?.end(); });
    } else child.kill();
  }
  httpServer.close();
  process.exit(0);
}
main();
