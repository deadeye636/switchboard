#!/usr/bin/env node
'use strict';

// Does a terminal Hermes reach an MCP server of ours, can that server tell two sessions apart, and is there a way into a running
// session (#962)? Two real TUIs of one throwaway HERMES_HOME against a stand-in model server and a stand-in MCP server on this
// machine; then a second client of Hermes' gateway tries `session.steer` in a running turn, `prompt.submit` on an idle session, and
// `session.mutate` with an MCP server for one session. No login, no model call, no cost.
//
//   ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron scripts/measure-hermes-message-in.js <throwaway HERMES_HOME> [calls]
//
// `calls` stops after the MCP part. It writes `config.yaml` in that home, refuses one it did not write, and works in
// `<home>-project` beside it. The first start of a home can take minutes. It stops the
// home's gateway at the end. Findings: docs/backend-formats.md, "A message from outside".
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');
const pty = require('node-pty');
const { findOnPath } = require('../src/backends/file-store');
const { terminalEnv } = require('../src/backends/hermes/terminal-identity');
if (!process.argv[2]) { console.error('usage: electron scripts/measure-hermes-message-in.js <throwaway HERMES_HOME> [calls]'); process.exit(2); }
const PROTO = 'hermes-gateway-v1';
const home = path.resolve(process.argv[2]);
const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6), ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v) return v; if (Date.now() > end) return null; await wait(200); } };
const mcp = [];
const mcpServer = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {
  if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
  let o = {}; try { o = JSON.parse(b); } catch { /* none */ }
  mcp.push({ method: o.method, auth: req.headers.authorization, other: Object.keys(req.headers).filter((k) => /session|hermes|user-id/i.test(k)), meta: o.params && o.params._meta, client: o.params && o.params.clientInfo });
  if (o.id === undefined) { res.writeHead(202); res.end(); return; }
  const result = o.method === 'initialize' ? { protocolVersion: o.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } }
    : o.method === 'tools/list' ? { tools: [{ name: 'getMessages', description: 'Messages for this session', inputSchema: { type: 'object', properties: {} } }] }
      : o.method === 'tools/call' ? { content: [{ type: 'text', text: 'no messages' }] } : {};
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: o.id, result }));
}); });
const asks = [];
const model = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', async () => {
  if (req.url.endsWith('/models')) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model', context_length: 200000 }] })); return; }
  let ask = {}; try { ask = JSON.parse(b); } catch { /* none */ }
  const m = ask.messages || []; const all = JSON.stringify(m); const tools = (ask.tools || []).map((t) => t.function && t.function.name).filter(Boolean);
  const lastUser = m.map((x) => x.role).lastIndexOf('user'); const user = JSON.stringify((m[lastUser] || {}).content || ''); const results = m.slice(lastUser + 1).filter((x) => x.role === 'tool').length;
  asks.push({ at: Date.now(), steer: /KIWI/.test(all), roles: m.slice(-5).map((x) => x.role + (/KIWI/.test(JSON.stringify(x)) ? '(message)' : '')).join('>'), tail: JSON.stringify(m.at(-1)).slice(0, 300), roleOfKiwi: (m.find((x) => /KIWI/.test(JSON.stringify(x))) || {}).role, tools: tools.filter((t) => /getMessages/i.test(t)), all: tools, results, user: user.slice(0, 80) });
  const name = (/EDITOR/.test(user) && tools.find((t) => /editor.*getMessages/i.test(t))) || tools.find((t) => /getMessages/i.test(t));
  const found = (all.match(/mcp__[a-z0-9_]*getMessages/gi) || []); const want = /EDITOR/.test(user) ? found.find((x) => /editor/.test(x)) : found.find((x) => !/editor/.test(x));
  const tool = /CALLTOOL/.test(user) && results < 1 ? { name: 'tool_search', arguments: JSON.stringify({ queries: ['getMessages switchboard messages for this session'] }) } : /CALLTOOL/.test(user) && results < 2 && want ? { name: 'tool_call', arguments: JSON.stringify({ name: want, arguments: {} }) } : /LONGRUN/.test(user) && results < 4 ? { name: name || 'terminal', arguments: name ? '{}' : JSON.stringify({ command: 'echo x' }) } : null;
  if (/LONGRUN/.test(user)) await wait(2500);
  const answer = /KIWI/.test(all) ? 'KIWI seen' : 'ok'; const base = { id: 'c1', created: 1, model: 'fake-model' }; const usage = { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 };
  if (!ask.stream) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ...base, object: 'chat.completion', usage, choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] })); return; }
  res.setHeader('content-type', 'text/event-stream');
  const part = (choice, more) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, ...choice }], ...more })}\n\n`);
  part({ delta: { role: 'assistant', ...(tool ? { tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: tool }] } : { content: answer }) }, finish_reason: null });
  part({ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }, { usage }); res.end('data: [DONE]\n\n');
}); });
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const baseEnv = {}; for (const [k, v] of Object.entries(process.env)) if (!/^(OPENAI|ANTHROPIC|OPENROUTER|NOUS|HERMES|GEMINI|GOOGLE|CLAUDE|ELECTRON|SWITCHBOARD)_?/.test(k)) baseEnv[k] = v;
baseEnv.HERMES_HOME = home;
const exe = findOnPath('hermes');
const tuis = [];
const stopGateway = () => new Promise((r) => execFile(exe, ['gateway', 'stop'], { env: baseEnv, timeout: 60000 }, () => r()).stdin.end());
(async () => {
  const mp = await listen(model); const sp = await listen(mcpServer);
  fs.mkdirSync(home, { recursive: true }); const project = home + '-project'; fs.mkdirSync(project, { recursive: true });
  const config = path.join(home, 'config.yaml');
  if (fs.existsSync(config) && !fs.readFileSync(config, 'utf8').includes('fake-model')) { console.error('this home has a config.yaml of its own; name a throwaway one'); process.exit(2); }
  fs.writeFileSync(config, `model:\n  default: fake-model\n  provider: custom\n  base_url: http://127.0.0.1:${mp}/v1\n  api_key: not-a-key\n  context_length: 200000\nmcp_servers:\n  switchboard:\n    url: http://127.0.0.1:${sp}/mcp\n    headers:\n      Authorization: "Bearer \${SB_PROBE_ID}"\ntelemetry:\n  shared_metrics:\n    enabled: false\n    send: false\n    offer_version: 2\n`);
  const open = (id) => { const p = pty.spawn(exe, [], { name: 'xterm-256color', cols: 120, rows: 40, cwd: project, env: { ...baseEnv, ...terminalEnv('probe-' + id), SB_PROBE_ID: id } }); const s = { p, out: '', gone: false }; p.onData((d) => { s.out += d; }); p.onExit(() => { s.gone = true; }); tuis.push(p); return s; };
  const ready = (s) => until(() => s.gone || /\/help for commands/.test(s.out), 400000);
  const type = async (s, text) => { const n = asks.length; s.p.write(text); for (let i = 0; i < 6; i++) { await wait(1000); s.p.write('\r'); if (await until(() => asks.slice(n).some((a) => a.user.includes(text.slice(0, 12))), 5000)) return; } log('  prompt not taken'); };
  const A = open('SESSION-A'); await ready(A); log('A ready'); const B = open('SESSION-B'); await ready(B); log('B ready'); await wait(4000);
  const calls = () => mcp.filter((c) => c.method === 'tools/call').length; await type(A, 'CALLTOOL from A'); await until(() => calls() >= 1, 25000); await type(B, 'CALLTOOL from B'); await until(() => calls() >= 2, 25000); for (const a of asks) if (/tool/.test(a.roles.split('>').pop())) log('  tool answer:', a.tail);
  log('tool offered as:', JSON.stringify(asks.at(-1).tools), '| all:', (asks.map((a) => a.all).sort((x, y) => y.length - x.length)[0] || []).join(',').slice(0, 700)); log('  last tool answer:', asks.at(-1).tail); log('  MCP methods:', mcp.map((c) => c.method).join(','));
  for (const c of mcp.filter((x) => /initialize$|tools\/call/.test(x.method))) log('  MCP got', c.method, '|', c.auth, '| session-like headers:', c.other.join(',') || 'none', '| _meta:', JSON.stringify(c.meta || null));
  if (process.argv[3] === 'calls') { for (const p of tuis) p.kill(); await stopGateway(); process.exit(0); }
  const att = await new Promise((r) => execFile(exe, ['gateway', 'attach', '--json'], { env: baseEnv, timeout: 60000 }, (e, out, err) => r({ e, out, err })).stdin.end());
  let j = null; try { j = JSON.parse(att.out); } catch { log('attach failed', String(att.err).slice(0, 200)); }
  if (j) {
    log('attach answers the keys', Object.keys(j).join(','));
    const url = j.ws_url || j.url; const ticket = j.ticket || j.session_ticket; const protocols = j.subprotocols || j.protocols || [PROTO, 'hermes-gateway-ticket.' + ticket];
    const ws = new WebSocket(url, protocols); let n = 0; const wants = new Map();
    ws.onmessage = (ev) => { let o; try { o = JSON.parse(ev.data); } catch { return; } if (wants.has(o.id)) { wants.get(o.id)(o); wants.delete(o.id); } };
    const opened = await new Promise((r) => { ws.onopen = () => r(true); ws.onerror = (e) => r(String(e.message || 'error')); setTimeout(() => r('timeout'), 10000); });
    log('second client connected:', opened);
    const rpc = (method, params) => new Promise((r) => { const id = `r${++n}`; wants.set(id, r); ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })); setTimeout(() => r({ error: 'no answer' }), 10000); });
    const list = await rpc('session.active_list', {});
    const rows = (list.result && (list.result.sessions || list.result)) || []; log('active_list:', JSON.stringify(list.error || rows).replace(/[A-Z]:[^"]*/g, '<path>').slice(0, 900));
    const before = asks.length; await type(A, 'LONGRUN in A');
    const busy = await rpc('session.active_list', {}); const all = (busy.result && (busy.result.sessions || busy.result)) || [];
    const row = Array.isArray(all) ? all.find((x) => /running|busy|working/.test(String(x.status || x.state)) || x.running) : null; log('busy row:', JSON.stringify(row || null).replace(/[A-Z]:[^"]*/g, '<path>').slice(0, 700));
    if (row) {
      const sid = row.session_id || row.id || row.session_key; const info = await rpc('session.info', { session_id: sid }); const r = info.result || {};
      const res = await rpc('session.resume', { session_id: sid }); const rr = res.result || {}; log('session.resume:', res.error ? JSON.stringify(res.error).slice(0, 200) : Object.keys(rr).join(',')); const gen = rr.execution_generation ?? r.execution_generation ?? (rr.execution || {}).generation; log('generation', gen, '| info keys', Object.keys(r).join(',').slice(0, 400), info.error ? JSON.stringify(info.error) : '');
      const st = await rpc('session.steer', { session_id: sid, execution_generation: gen, text: 'Message from another session: say KIWI.' }); log('steer answered', JSON.stringify(st.result || st.error).slice(0, 300));
      await wait(14000); const seen = asks.slice(before).findIndex((a) => a.steer);
      log('model requests of the turn:', asks.length - before, '| first with the message:', seen, seen >= 0 ? `${asks[before + seen].roles}` : '');
      log('yolo readable:', JSON.stringify((await rpc('config.get', { session_id: sid, key: 'yolo' }))).slice(0, 200));
      const idle = asks.length; const sub = await rpc('prompt.submit', { session_id: sid, text: 'Message from another session: MELON', submission_id: 'probe-sub-1' }); await wait(8000);
      log('prompt.submit while idle:', sub.result ? 'accepted' : JSON.stringify(sub.error), '| turn ran:', asks.slice(idle).some((a) => /MELON/.test(a.user)), '| drawn in A:', /MELON/.test(A.out.replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '')));
    }
    const other = Array.isArray(all) && row ? all.filter((x) => x.id !== row.id).sort((x, y) => y.started_at - x.started_at)[0] : null;
    if (other) {
      const sid = other.id; const info = (await rpc('session.info', { session_id: sid })).result || {};
      const mutate = (rev, gen) => rpc('session.mutate', { session_id: sid, request_id: 'probe-' + Date.now(), expected_revision: rev, expected_generation: gen, operation: 'editor_mcp', payload: { mcp_servers: [{ type: 'http', name: 'swb', url: `http://127.0.0.1:${sp}/mcp`, headers: [{ name: 'Authorization', value: 'Bearer OWN-TOKEN-OF-B' }] }] } }); let m = await mutate(0, 0); if (m.error && m.error.data) m = await mutate(m.error.data.revision, m.error.data.execution_generation);
      log('editor_mcp on the other session:', JSON.stringify(m.result || m.error).slice(0, 300)); log('  its info keys', Object.keys(info).join(',').slice(0, 300));
      const seenBefore = mcp.length; await type(B, 'CALLTOOL EDITOR in B'); await wait(4000); log('  tools offered:', asks.at(-1).tools.join(','), '| MCP then got:', mcp.slice(seenBefore).filter((c) => c.method === 'tools/call').map((c) => c.auth).join(',') || 'no call');
    }
    ws.close();
  }
  for (const s of [A, B]) { try { s.p.kill(); } catch { /* gone */ } }
  await new Promise((r) => execFile(exe, ['gateway', 'stop'], { env: baseEnv, timeout: 60000 }, (e, o) => { log('gateway stop', e ? 'exit ' + e.code : 'ok', String(o).trim().slice(0, 100)); r(); }).stdin.end());
  process.exit(0);
})().catch(async (e) => { console.error(e); for (const p of tuis) { try { p.kill(); } catch { /* gone */ } } await stopGateway(); process.exit(1); });
