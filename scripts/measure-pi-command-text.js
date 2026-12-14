// Measure whether Pi writes the text of an extension command (sent as an RPC `prompt` that an extension handles) into the
// session transcript (#910, plan T10, spec 50 O11). No model and no account: an agent directory of its own and a fake
// provider. The session is NOT ephemeral (no --no-session): the command carries a marker, then one ordinary turn makes
// Pi flush the file, and the file is searched for the marker (and for the command name, as a control).
// Usage: node scripts/measure-pi-command-text.js --dir=<dir>   (<dir> of its own; delete it afterwards)
// The last measurement is in `docs/specs/30-pi-native.md` ("A server added while the session runs").
'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const dirArg = (process.argv.slice(2).find((a) => a.startsWith('--dir=')) || '').slice(6);
const base = dirArg ? path.resolve(dirArg) : '';
if (!base) { console.error('Usage: node scripts/measure-pi-command-text.js --dir=<dir>'); process.exit(1); }
if (/["%]/.test(base)) { console.error('A path holding " or % is not supported.'); process.exit(1); }
const agentDir = path.join(base, 'agent');
const work = path.join(base, 'work');
const sessions = path.join(base, 'sessions');
for (const d of [agentDir, work, sessions]) fs.mkdirSync(d, { recursive: true });
const MARKER = `marker-${Date.now().toString(36)}`;

const EXT = `import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
function streamFake(model: any): any {
  const stream = createAssistantMessageEventStream();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const msg: any = { role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id, usage, stopReason: "stop", timestamp: Date.now() };
  (async () => {
    stream.push({ type: "start", partial: { ...msg } });
    stream.push({ type: "text_start", contentIndex: 0, partial: { ...msg } });
    stream.push({ type: "text_end", contentIndex: 0, content: "ok", partial: { ...msg } });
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
  pi.registerCommand("sb-cmd", { description: "Handled command", handler: async () => {} });
}
`;
const extFile = path.join(base, 'sb.ts');
fs.writeFileSync(extFile, EXT);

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
function walk(dir) { return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])); }

async function main() {
  const child = spawn(`${q(resolvePi())} --mode rpc --session-dir ${q(sessions)} --agent-dir ${q(agentDir)} --provider sbfake --model fake-1 -e ${q(extFile)}`,
    { shell: true, cwd: work, env: process.env, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  let nextId = 1;
  const pending = new Map();
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    if (m.type === 'response' && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (message) => new Promise((resolve) => {
    const id = `r${nextId++}`;
    const timer = setTimeout(() => { console.error('no answer'); process.exit(1); }, 30000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ type: 'prompt', message, id }) + '\n');
  });
  await sleep(4000);
  const a = await send(`/sb-cmd ${MARKER}`);
  console.log(`command: success ${a.success}, disposition ${a.data && a.data.disposition}`);
  await sleep(1000);
  const b = await send('say ok');
  console.log(`turn: success ${b.success}, disposition ${b.data && b.data.disposition}`);
  await sleep(4000);
  child.stdin.end();
  await sleep(2000);
  if (child.exitCode === null) {
    if (process.platform === 'win32') {
      const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      await new Promise((resolve) => { const k = execFile(taskkill, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => resolve()); k.stdin?.end(); });
    } else child.kill();
  }
  const files = walk(sessions);
  console.log(`session files: ${files.length}`);
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    console.log(`file ${path.basename(f)} (${text.split('\n').filter(Boolean).length} lines): marker present ${text.includes(MARKER) ? 'YES' : 'no'}; "sb-cmd" present ${text.includes('sb-cmd') ? 'YES' : 'no'}; the ordinary turn present ${text.includes('say ok') ? 'yes' : 'no'}`);
  }
  process.exit(0);
}
main();
