// Measure how the APP's own per-spawn extension files carry MCP servers in a pi-native session, and what a reload does to
// them (#910, plan T9, spec 50 O3 / O7 / O8). No model and no account: the run gets an agent directory of its own with no
// `auth.json`, and a per-run extension registers a fake provider whose reply streams slowly, so "a reload while a turn
// streams" is measured too. The files are written with the generators the app uses, not by hand:
//   `writeResourcesExtension({ mcp: true })` + `envFor(...)`   (src/backends/pi/resources-extension.js, mcp-section.js): the
//        stdio rows. The text carries NO row (inferred: the generator takes none); the list rides in one environment variable that the file reads once and deletes.
//   `buildMcpInjection(...)`                                   (src/backends/pi/mcp-inject.js, #808): the http rows. The text
//        carries the URL and the NAME of one environment variable per header; the value is read once, deleted, and kept on a
//        registry symbol.
// The per-run extension (`sb.ts`) registers `/sb-tools` (the tool list Pi holds), `/sb-reload` (`ctx.reload()`, the log
// notes whether it returned or threw), `/sb-set-servers <json>` (replaces the list the resources section keeps on its
// registry symbol, the one in-process way to change it without the environment) and `/sb-state` (which header variables are
// still in the environment, and which header names the http section still holds). Phases:
//   A0       tools at start (the stdio server "alpha" from the environment, the http server "web" from the injection)
//   A1       `/sb-reload`, nothing changed                       -> tools, stub log (does the list survive, are servers restarted?)
//   A2       the resources extension rewritten with the generator -> does the text change when a row is added? (it cannot carry one)
//   A3       `/sb-set-servers` adds "beta", `/sb-reload`          -> tools
//   A4       `/sb-set-servers` drops "alpha", `/sb-reload`        -> tools
//   B0, B1   the http server's requests carried the header or not, before and after the reload (the stub compares the value
//            and prints only yes/no); `/sb-state` says whether the environment variable is gone
//   B2       the http extension rewritten with the generator (one more server, no header), `/sb-reload` -> tools, which requests carry the header
//   C        a turn on the fake provider; 1.5 s in, `/sb-reload` is sent                -> disposition, did it wait / refuse /
//            break the turn, the event log in order
// Prints figures, its own stubs' names and tool names; no paths and no header value.
//
// Usage: node scripts/measure-pi-mcp-app-rows.js --dir=<dir>
//   --dir  A directory of its own; Pi's agent directory is <dir>/agent (no account file is copied), Pi runs in <dir>/work.
//          Delete <dir> afterwards.
// The last measurement is in `docs/specs/30-pi-native.md` ("A server added while the session runs").
'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const readline = require('readline');
const resources = require('../src/backends/pi/resources-extension');
const mcpSection = require('../src/backends/pi/mcp-section');
const mcpInject = require('../src/backends/pi/mcp-inject');

const dirArg = (process.argv.slice(2).find((a) => a.startsWith('--dir=')) || '').slice(6);
const base = dirArg ? path.resolve(dirArg) : '';
if (!base) { console.error('Usage: node scripts/measure-pi-mcp-app-rows.js --dir=<dir>'); process.exit(1); }
if (/["%]/.test(path.resolve(base))) { console.error('A path holding " or % is not supported.'); process.exit(1); }
const SETTLE_MS = 4000;
const agentDir = path.join(base, 'agent');
const work = path.join(base, 'work');
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(work, { recursive: true });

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
const eventsFile = path.join(base, 'events.log');
const toolsFile = path.join(base, 'tools.json');
const stateFile = path.join(base, 'state.json');
fs.writeFileSync(stubFile, STUB);
fs.writeFileSync(logFile, '');
fs.writeFileSync(eventsFile, '');

const HEADER = 'X-Sb-Probe';
const HEADER_VALUE = `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const httpLog = [];
const started = Date.now();
const rel = (t) => `${((t - started) / 1000).toFixed(1)}s`;
const at = () => rel(Date.now());
// A streamable-http MCP server that answers JSON. It records, per request, the JSON-RPC method and whether the header
// carried the expected value, and never the value itself.
const httpServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let m = null;
    try { m = JSON.parse(body); } catch { /* not JSON */ }
    const withHeader = req.headers[HEADER.toLowerCase()] === HEADER_VALUE;
    httpLog.push({ at: Date.now(), method: m && m.method ? m.method : req.method, withHeader, route: req.url });
    if (req.method !== 'POST' || !m) { res.writeHead(405); res.end(); return; }
    const json = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result })); };
    if (m.id === undefined) { res.writeHead(202); res.end(); return; }
    if (m.method === 'initialize') return json({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'web', version: '1.0.0' } });
    if (m.method === 'tools/list') return json({ tools: [{ name: 'web_ping', description: 'Answers with a word.', inputSchema: { type: 'object', properties: {} } }] });
    if (m.method === 'tools/call') return json({ content: [{ type: 'text', text: 'word-web' }] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } }));
  });
});

// The per-run extension: commands, an event log and a fake provider whose reply takes about six seconds.
const SB_EXT = `import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
const note = (what: string) => require("fs").appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ what, at: Date.now() }) + "\\n");
const TICKS = 10;
function streamFake(model: any, _context: any, options: any): any {
  const stream = createAssistantMessageEventStream();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const msg: any = { role: "assistant", content: [{ type: "text", text: "" }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: Date.now() };
  (async () => {
    note("fake stream start");
    stream.push({ type: "start", partial: { ...msg } });
    stream.push({ type: "text_start", contentIndex: 0, partial: { ...msg } });
    for (let i = 1; i <= TICKS; i++) {
      await new Promise((r) => setTimeout(r, 600));
      if (options && options.signal && options.signal.aborted) {
        note("fake stream aborted");
        stream.push({ type: "error", reason: "aborted", error: { ...msg, stopReason: "aborted", errorMessage: "aborted" } });
        stream.end();
        return;
      }
      const delta = "tick" + i + " ";
      msg.content[0].text += delta;
      stream.push({ type: "text_delta", contentIndex: 0, delta, partial: { ...msg } });
    }
    stream.push({ type: "text_end", contentIndex: 0, content: msg.content[0].text, partial: { ...msg } });
    note("fake stream end");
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
  pi.on("session_start", (e: any) => note("session_start " + e.reason));
  pi.on("session_shutdown", (e: any) => note("session_shutdown " + e.reason));
  pi.on("agent_start", () => note("agent_start"));
  pi.on("agent_end", () => note("agent_end"));
  pi.registerCommand("sb-reload", { description: "Reload", handler: async (_a: string, ctx: any) => {
    note("reload requested");
    try { await ctx.reload(); note("reload returned"); } catch (err: any) { note("reload threw: " + String((err && err.message) || err).slice(0, 120)); }
  } });
  pi.registerCommand("sb-tools", { description: "Write the tool names", handler: async () => {
    const all = (pi.getAllTools() || []).map((t: any) => t.name);
    require("fs").writeFileSync(${JSON.stringify(toolsFile)}, JSON.stringify({ all, active: pi.getActiveTools() }));
  } });
  pi.registerCommand("sb-set-servers", { description: "Replace the resources section's server list", handler: async (args: string) => {
    const state = (globalThis as any)[Symbol.for("switchboard.pi.mcp")];
    state.servers = JSON.parse(args);
    note("servers set: " + state.servers.map((s: any) => s.name).join(","));
  } });
  pi.registerCommand("sb-state", { description: "Write what is left of the header variables", handler: async () => {
    const keys = Object.keys(process.env).filter((k) => k.indexOf("SWITCHBOARD_PI_MCP") === 0);
    const held = (globalThis as any)[Symbol.for("switchboard.pi.mcp-client")];
    require("fs").writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ envLeft: keys.length, headerNamesHeld: held ? Object.keys(held.headers.web || {}) : null }));
  } });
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
const stdioRow = (name) => ({ name, command: process.execPath, args: [stubFile, name, logFile] });

async function main() {
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${httpServer.address().port}/mcp`;
  const appExt = resources.writeResourcesExtension({ dir: base, tag: 'm1', mcp: true });
  const inject = mcpInject.buildMcpInjection({ dir: base, tag: 'h1', servers: [{ name: 'web', transport: 'http', url, headers: { [HEADER]: HEADER_VALUE } }] });
  if (!appExt || !inject) { console.error('the app generators declined'); process.exit(1); }
  const textBefore = fs.readFileSync(appExt.file, 'utf8');
  console.log(`generated: resources extension holds a server row: ${/alpha/.test(textBefore) ? 'yes' : 'no'}; http injection env vars: ${Object.keys(inject.env || {}).length}`);
  const env = { ...process.env, ...mcpSection.envFor([stdioRow('alpha')]), ...inject.env };

  const child = spawn(`${q(resolvePi())} --mode rpc --no-session --agent-dir ${q(agentDir)} --provider sbfake --model fake-1 -e ${q(sbFile)} -e ${q(appExt.file)} -e ${q(inject.args[1])}`,
    { shell: true, cwd: work, env, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  let nextId = 1;
  const pending = new Map();
  let settled = null;
  let answer = '';
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'response' && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.type === 'message_end' && m.message && m.message.role === 'assistant') {
      if (m.message.stopReason === 'error') answer += `[error: ${String(m.message.errorMessage).slice(0, 120)}]`;
      for (const c of m.message.content || []) if (c.type === 'text') answer += c.text;
    }
    if (m.type === 'agent_settled' && settled) { const s = settled; settled = null; s(); }
  });
  // An answer that never comes, or a Pi that ends early (an extension that failed to load), ends the run with a message.
  const fail = (why) => { console.error(`${at()} ${why}`); try { child.kill(); } catch { /* gone */ } process.exit(1); };
  child.on('exit', (code) => fail(`Pi ended early (exit ${code}); an extension may have failed to load`));
  const command = (o) => new Promise((resolve) => {
    const id = `r${nextId++}`;
    const timer = setTimeout(() => fail(`no answer to ${o.type}`), 30000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ ...o, id }) + '\n');
  });
  const sendCommand = async (message) => {
    const r = await command({ type: 'prompt', message });
    return r.success ? r.data && r.data.disposition : `refused: ${String(r.error).slice(0, 120)}`;
  };
  const tools = async (label) => {
    try { fs.unlinkSync(toolsFile); } catch { /* none yet */ }
    const d = await sendCommand('/sb-tools');
    await sleep(500);
    let t = { all: [], active: [] };
    try { t = JSON.parse(fs.readFileSync(toolsFile, 'utf8')); } catch { /* not written */ }
    const ours = (list) => list.filter((n) => /(alpha|beta|web|web2)_ping|sb_marker/.test(n)).join(',') || 'none';
    console.log(`${at()} ${label} (${d}) all [${ours(t.all)}] active [${ours(t.active)}]`);
  };
  const reload = async (label) => {
    const d = await sendCommand('/sb-reload');
    await sleep(SETTLE_MS);
    console.log(`${at()} ${label}: /sb-reload ${d}`);
  };
  const setServers = async (names) => {
    const d = await sendCommand(`/sb-set-servers ${JSON.stringify(names.map(stdioRow))}`);
    console.log(`${at()} set servers [${names.join(',')}] (${d})`);
  };
  const headerFigures = (from, to, route = '/mcp') => {
    const rows = httpLog.filter((e) => e.at >= from && e.at < to && e.route === route);
    const n = (pred) => rows.filter(pred).length;
    return `${rows.length} http request(s), ${n((e) => e.withHeader)} with the header, ${n((e) => !e.withHeader)} without [${[...new Set(rows.map((e) => e.method))].join(',')}]`;
  };

  await sleep(SETTLE_MS);
  await tools('A0');
  const t1 = Date.now();
  await reload('A1');
  await tools('A1');
  const rewritten = resources.writeResourcesExtension({ dir: base, tag: 'm1', mcp: true });
  console.log(`${at()} A2 text after rewriting with the generator is ${fs.readFileSync(rewritten.file, 'utf8') === textBefore ? 'identical' : 'different'} (rows are not in it)`);
  await setServers(['alpha', 'beta']);
  await reload('A3');
  await tools('A3');
  await setServers(['beta']);
  await reload('A4');
  await tools('A4');
  const t3 = Date.now();
  console.log(`B0 http before the first reload: ${headerFigures(started, t1)}`);
  console.log(`B1 http after the reloads: ${headerFigures(t1, t3 + 1)}`);
  try { fs.unlinkSync(stateFile); } catch { /* none yet */ }
  await sendCommand('/sb-state');
  await sleep(500);
  try { console.log(`${at()} B state: ${fs.readFileSync(stateFile, 'utf8')}`); } catch { console.log(`${at()} B state: not written`); }
  // B2: the http extension rewritten with the generator, one more server without a header, then a reload.
  const t4 = Date.now();
  const again = mcpInject.buildMcpInjection({ dir: base, tag: 'h1', servers: [
    { name: 'web', transport: 'http', url, headers: { [HEADER]: HEADER_VALUE } }, { name: 'web2', transport: 'http', url: url + '2' }] });
  console.log(`${at()} B2 injection rewritten (env vars it would add: ${Object.keys(again.env || {}).length}; the running process gets none)`);
  await reload('B2');
  await tools('B2');
  console.log(`B2 web (header server) after the rewrite: ${headerFigures(t4, Date.now() + 1)}`);
  console.log(`B2 web2 (no header): ${headerFigures(t4, Date.now() + 1, '/mcp2')}`);

  // C: a reload while a turn streams.
  answer = '';
  const turnDone = new Promise((resolve) => { settled = resolve; setTimeout(resolve, 40000).unref(); });
  const turn = await sendCommand('say something');
  console.log(`${at()} C turn disposition ${turn}`);
  await sleep(1500);
  const sentAt = at();
  const d = await sendCommand('/sb-reload');
  console.log(`${sentAt} C /sb-reload sent during the turn: ${d}`);
  await turnDone;
  await sleep(SETTLE_MS);
  console.log(`${at()} C turn settled; answer ${JSON.stringify(answer.trim().slice(0, 80))}`);
  await tools('C after');

  child.removeAllListeners('exit');
  child.stdin.end();
  await sleep(3000);
  if (child.exitCode === null) {
    if (process.platform === 'win32') {
      // A full path: Windows looks a bare program up in the current directory before PATH.
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      await new Promise((resolve) => { const k = execFile(taskkill, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => resolve()); k.stdin?.end(); });
    } else child.kill();
  }
  for (const l of fs.readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean)) { const e = JSON.parse(l); console.log(`${rel(e.at)} event ${e.what}`); }
  for (const l of fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) { const e = JSON.parse(l); console.log(`${rel(e.at)} stub ${e.name}: ${e.what}`); }
  httpServer.close();
  process.exit(0);
}
main();
