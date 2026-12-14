'use strict';
// The live MCP reload of pi-native (#910, spec 50, plan T10), in its three parts: the pure builder and the instance that reads the
// report back (the protocol half), the two internal commands of the runtime extension (generated TypeScript: compiled with esbuild
// and RUN in a vm against a fake `pi`), and the two server extensions that read what the commands set (the http extension's `skip`,
// the runtime extension's `extra`). `scripts/measure-pi-mcp-reload-command.js` drives the same code against a real Pi.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const protocol = require('../src/backends/pi-native/rpc-protocol');
const runtimeExtension = require('../src/backends/pi-native/runtime-extension');
const sessionCommands = require('../src/backends/pi-native/session-commands');
const mcpSection = require('../src/backends/pi/mcp-section');
const mcpInject = require('../src/backends/pi/mcp-inject');
const piNative = require('../src/backends/pi-native');

const plain = (v) => JSON.parse(JSON.stringify(v));
const stdio = (name, extra = {}) => ({ name, transport: 'stdio', command: 'node', args: ['stub.js', name], env: { K: 'v' }, ...extra });
const web = (name, headers = {}, url = `http://127.0.0.1:1/${name}`) => ({ name, transport: 'http', url, headers });
// The argument of the command a builder wrote.
function argOf(line) {
  const m = /^\/switchboard-mcp-reload (.*)$/s.exec(line.message);
  assert.ok(m, 'a prompt that runs the internal reload command');
  return JSON.parse(m[1]);
}

// --- the builder ---

test('the reload line is pure: the probe and the real call build the same argument but for the token', () => {
  const rows = [stdio('a'), web('w')];
  const probe = argOf(protocol.mcpReloadCommand('probe', { rows, previous: [] }));
  const real = argOf(protocol.mcpReloadCommand('r7', { rows, previous: [] }));
  assert.equal(probe.token, 'probe');
  assert.equal(real.token, 'r7');
  assert.deepEqual({ ...real, token: '' }, { ...probe, token: '' });
  assert.equal(protocol.mcpReloadCommand('r7', { rows, previous: [] }).type, 'prompt');
});

test('rows: null is a reload of Pi\'s own configuration: nothing is handed over', () => {
  assert.deepEqual(argOf(protocol.mcpReloadCommand('r1', { rows: null, previous: null })), { token: 'r1' });
});

test('stdio rows are replaced by name and what left the list is dropped', () => {
  const arg = argOf(protocol.mcpReloadCommand('r1', { rows: [stdio('b'), stdio('c')], previous: [stdio('a'), stdio('b')] }));
  assert.deepEqual(arg.stdio.set.map((d) => d.name), ['b', 'c']);
  assert.deepEqual(arg.stdio.drop, ['a']);
  assert.deepEqual(Object.keys(arg.stdio.set[0]).sort(), ['args', 'command', 'env', 'name'], 'the section\'s own shape of a server');
});

test('an http row without a header goes live; a header row that is new or changed is named for a restart; an unchanged one is left alone', () => {
  const previous = [web('keep', { A: '1' }), web('change', { A: '1' }), web('gone', { A: '1' })];
  const rows = [web('keep', { A: '1' }), web('change', { A: '2' }), web('fresh', { B: '1' }), web('plain'), web('bad name')];
  const arg = argOf(protocol.mcpReloadCommand('r1', { rows, previous }));
  assert.deepEqual(arg.http.set.map((r) => r.name), ['plain']);
  assert.deepEqual(arg.http.set[0], { name: 'plain', url: 'http://127.0.0.1:1/plain' });
  assert.deepEqual(arg.restart.map((r) => r.name).sort(), ['change', 'fresh'], 'a header row waits for a restart');
  assert.deepEqual(arg.failed.map((r) => r.name), ['bad name'], 'a name Pi cannot take is a failure, a restart would not help');
  assert.equal(arg.live, true, 'the plain row goes live, so Pi reloads');
  assert.ok(arg.http.skip.includes('gone') && arg.http.skip.includes('plain'), 'a dropped row and a replaced one are skipped in the launch\'s file');
  assert.ok(!arg.http.skip.includes('keep') && !arg.http.skip.includes('change'), 'a header row that stays is the file\'s');
  assert.ok(!JSON.stringify(arg).includes('"A":"2"'), 'a header value never rides on the line');
});

// --- the instance: report in, answer out ---

function report(over) {
  return 'switchboard-mcp:' + JSON.stringify({ token: 'r1', ...over });
}
const notify = (message) => ({ type: 'extension_ui_request', method: 'notify', message, notifyType: 'info' });

test('a report is read by the decoder, draws nothing, and answers the response of the same request id', () => {
  const instance = protocol.createInstance();
  const decoder = instance.createDecoder({ cwd: '.' });
  assert.deepEqual(decoder.decode(notify(report({ ok: true, failed: [{ name: 'h', error: 'its header cannot reach a running Pi session' }] }))), []);
  const out = instance.mcpReloadResult({ type: 'response', id: 'r1', success: true, data: { disposition: 'handled' } });
  assert.equal(out.ok, true);
  assert.deepEqual(out.failed, [{ name: 'h', error: 'its header cannot reach a running Pi session' }]);
  assert.equal(instance.mcpReloadResult({ type: 'response', id: 'r1', success: true }).ok, false, 'a report is read once');
});

test('the last report of a request decides: a refusal after the success report wins', () => {
  const instance = protocol.createInstance();
  const decoder = instance.createDecoder({});
  decoder.decode(notify(report({ ok: true, failed: [] })));
  decoder.decode(notify(report({ ok: false, error: 'Wait for the current response to finish before reloading.' })));
  const out = instance.mcpReloadResult({ type: 'response', id: 'r1', success: true });
  assert.equal(out.ok, false);
  assert.match(out.error, /Wait for the current response/);
});

test('no report, or a refused request, is a failure in words, and an error goes through the credential filter', () => {
  const instance = protocol.createInstance();
  assert.match(instance.mcpReloadResult({ type: 'response', id: 'r9', success: true }).error, /did not report/);
  assert.equal(instance.mcpReloadResult(null).ok, false);
  const decoder = instance.createDecoder({});
  decoder.decode(notify(report({ ok: false, error: 'failed: Bearer abc123secret was refused' })));
  assert.ok(!/abc123secret/.test(instance.mcpReloadResult({ type: 'response', id: 'r1', success: true }).error));
});

test('a report of one session is not another session\'s: each instance keeps its own', () => {
  const a = protocol.createInstance();
  const b = protocol.createInstance();
  a.createDecoder({}).decode(notify(report({ ok: true })));
  assert.equal(b.mcpReloadResult({ type: 'response', id: 'r1', success: true }).ok, false);
  assert.equal(a.mcpReloadResult({ type: 'response', id: 'r1', success: true }).ok, true);
});

test('the dialog: rows from the list report, a stdio server still connecting is settling', () => {
  const instance = protocol.createInstance();
  const decoder = instance.createDecoder({});
  const servers = [
    { name: 'up', kind: 'stdio', tools: ['ping'], count: 1, connecting: true },
    { name: 'wait', kind: 'stdio', tools: [], count: 0, connecting: true },
    { name: 'w', kind: 'http', tools: [], count: 0, connecting: false },
  ];
  decoder.decode(notify(report({ servers })));
  const list = instance.serverList({ type: 'response', id: 'r1', success: true });
  assert.equal(list.title, 'MCP servers');
  const by = Object.fromEntries(list.rows.map((r) => [r.name, r]));
  assert.deepEqual([by.up.state, by.up.tone, by.up.settling, by.up.tools], ['ready', 'ok', false, 1]);
  assert.deepEqual([by.wait.state, by.wait.settling], ['starting', true]);
  assert.deepEqual([by.w.state, by.w.settling, by.w.group], ['no tools', false, 'HTTP servers']);
  assert.deepEqual(by.up.toolList, [{ name: 'ping', readOnly: false, destructive: false }]);
  assert.equal(instance.serverList({ type: 'response', id: 'nobody', success: true }), null);
});

test('the list line carries the request id as its token, and a bare /mcp is the app\'s', () => {
  const line = protocol.serversCommand('r5');
  assert.equal(line.type, 'prompt');
  assert.match(line.message, /^\/switchboard-mcp-list /);
  assert.equal(JSON.parse(line.message.replace(/^\S+ /, '')).token, 'r5');
  assert.deepEqual(protocol.appCommandOp('/mcp'), { op: 'servers' });
  assert.deepEqual(protocol.appCommandOp('  /mcp  '), { op: 'servers' });
  assert.equal(protocol.appCommandOp('/mcp list'), null);
  assert.equal(protocol.appCommandOp('hello'), null);
});

test('both internal commands are kept out of the app\'s command list, and the app\'s /mcp is offered instead', () => {
  const list = protocol.commandsFromResponse({ data: { commands: [
    { name: 'switchboard-mcp-reload', source: 'extension' }, { name: 'switchboard-mcp-list', source: 'extension' }, { name: 'reload', source: 'extension' },
  ] } });
  assert.deepEqual(list.map((c) => c.name), ['reload', 'mcp']);
  const without = protocol.commandsFromResponse({ data: { commands: [{ name: 'reload', source: 'extension' }] } });
  assert.deepEqual(without.map((c) => c.name), ['reload'], 'no /mcp where the dialog has nothing to ask');
});

test('the descriptor answers the reload and declares the pair, the instance and the list', () => {
  assert.deepEqual(piNative.mcpReload(), { manual: true, auto: 'apply', when: 'idle', removes: 'all' });
  for (const key of ['createInstance', 'appCommandOp', 'serversCommand', 'serverList', 'mcpReloadCommand', 'mcpReloadResult']) {
    assert.equal(typeof piNative.rpc[key], 'function', key);
  }
  assert.equal(piNative.capabilities.mcpReload.state, 'limited');
});

// --- the commands, run ---

function boot({ idle = true, reload, section = true, client = false, tools = [] } = {}) {
  const sandbox = { module: { exports: {} }, JSON, AbortSignal, Symbol, Object, Array, Set, String, Error, Map };
  vm.createContext(sandbox);
  sandbox.exports = sandbox.module.exports;
  const sectionState = { servers: [{ name: 'taken', command: 'x', args: [], env: {}, shared: true }, { name: 'old', command: 'x', args: [], env: {} }], clients: new Map([['old', {}]]) };
  if (section) sandbox[Symbol.for(mcpSection.STATE_KEY)] = sectionState;
  if (client) sandbox[Symbol.for(mcpInject.STATE_KEY)] = { headers: {}, names: ['launch', 'dropped'] };
  const code = require('esbuild').transformSync(runtimeExtension.extensionSource({ gate: false }), { loader: 'ts', format: 'cjs', target: 'node20' }).code;
  vm.runInContext(code, sandbox);
  const commands = {};
  const registered = [];
  const pi = {
    on() {}, appendEntry() {}, registerCommand: (name, def) => { commands[name] = def; },
    registerMcpServer: (name, cfg) => registered.push({ name, cfg }), getAllTools: () => tools.map((name) => ({ name })),
  };
  sandbox.module.exports.default(pi);
  const events = [];
  const ctx = { ui: { notify: (text) => events.push(['say', text]) }, isIdle: () => idle, reload: reload || (async () => { events.push(['reload']); }) };
  return { commands, ctx, events, sandbox, sectionState, registered, pi, code };
}
const reports = (events) => events.filter((e) => e[0] === 'say' && e[1].startsWith('switchboard-mcp:')).map((e) => JSON.parse(e[1].slice('switchboard-mcp:'.length)));

test('the two commands are registered at load, with the gate on and off', () => {
  for (const gate of [true, false]) {
    const commands = {};
    const sandbox = { module: { exports: {} }, JSON, AbortSignal, Symbol, Object, Array, Set, String, Error };
    vm.createContext(sandbox);
    sandbox.exports = sandbox.module.exports;
    vm.runInContext(require('esbuild').transformSync(runtimeExtension.extensionSource({ gate }), { loader: 'ts', format: 'cjs', target: 'node20' }).code, sandbox);
    sandbox.module.exports.default({ on() {}, appendEntry() {}, registerCommand: (n, d) => { commands[n] = d; } });
    assert.ok(commands[sessionCommands.MCP_RELOAD_COMMAND] && commands[sessionCommands.MCP_LIST_COMMAND], `gate ${gate}`);
  }
});

test('the reload command sets the section\'s list (a server taken from another CLI stays), reports, then reloads', async () => {
  const b = boot();
  const arg = { token: 'r1', stdio: { set: [stdio('beta')], drop: ['old'] }, http: { set: [], skip: [] }, restart: [{ name: 'h', error: 'needs a restart' }], failed: [] };
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify(arg), b.ctx);
  assert.deepEqual(plain(b.sectionState.servers.map((d) => d.name)), ['taken', 'beta']);
  const kinds = b.events.map((e) => (e[0] === 'say' ? 'report' : e[0]));
  assert.deepEqual(kinds, ['report', 'reload'], 'the report goes out BEFORE the reload, which replaces the instance');
  assert.deepEqual(plain(reports(b.events)[0]), { token: 'r1', ok: true, failed: [], restart: [{ name: 'h', error: 'needs a restart' }], declined: [], kept: [] });
});

test('a busy session is refused before anything is set, with Pi\'s own words', async () => {
  const b = boot({ idle: false });
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify({ token: 'r1', stdio: { set: [stdio('beta')], drop: [] }, http: { set: [], skip: [] } }), b.ctx);
  assert.deepEqual(plain(b.sectionState.servers.map((d) => d.name)), ['taken', 'old']);
  const [r] = reports(b.events);
  assert.equal(r.ok, false);
  assert.match(r.error, /Wait for the current response to finish before reloading/);
  assert.ok(!b.events.some((e) => e[0] === 'reload'));
});

test('a reload Pi refuses puts back what was set and says the refusal', async () => {
  const b = boot({ reload: async () => { throw new Error('Wait for the current response to finish before reloading.'); } });
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify({ token: 'r1', stdio: { set: [stdio('beta')], drop: ['old'] }, http: { set: [{ name: 'w', url: 'http://x/' }], skip: ['w'] } }), b.ctx);
  assert.deepEqual(plain(b.sectionState.servers.map((d) => d.name)), ['taken', 'old']);
  const client = vm.runInContext('globalThis[Symbol.for(' + JSON.stringify(mcpInject.STATE_KEY) + ')]', b.sandbox);
  assert.ok(client && client.extra === undefined && client.skip === undefined, 'the registry holds what it held before');
  assert.deepEqual(plain(reports(b.events).map((r) => r.ok)), [true, false]);
  assert.match(reports(b.events)[1].error, /Wait for the current response/);
});

test('a stdio server added to a session that started with none is named for a restart', async () => {
  const b = boot({ section: false });
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify({ token: 'r1', stdio: { set: [stdio('beta')], drop: [] } }), b.ctx);
  const [r] = reports(b.events);
  assert.equal(r.ok, true);
  assert.deepEqual(r.restart.map((f) => f.name), ['beta']);
  assert.deepEqual(plain(r.failed), []);
});

test('a change made only of rows that wait for a restart does not reload Pi', async () => {
  const previous = [web('h', { A: '1' })];
  const arg = argOf(protocol.mcpReloadCommand('r1', { rows: [web('h', { A: '2' })], previous }));
  assert.equal(arg.live, false);
  const b = boot();
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify(arg), b.ctx);
  assert.ok(!b.events.some((e) => e[0] === 'reload'), 'no reload that would restart every server for nothing');
  const [r] = reports(b.events);
  assert.equal(r.ok, true);
  assert.equal(r.reloaded, false);
  assert.deepEqual(plain(r.restart.map((f) => f.name)), ['h']);
  const nothingWaits = argOf(protocol.mcpReloadCommand('r2', { rows: previous, previous }));
  assert.equal(nothingWaits.live, true, 'a reload with nothing waiting still restarts the servers');
  const manual = argOf(protocol.mcpReloadCommand('r3', { rows: [web('h', { A: '2' })], previous, manual: true }));
  assert.equal(manual.live, true, 'a reload the user asked for always runs, a header row waiting or not');
});

test('rows: null reloads and sets nothing', async () => {
  const b = boot();
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify({ token: 'r1' }), b.ctx);
  assert.deepEqual(plain(b.sectionState.servers.map((d) => d.name)), ['taken', 'old']);
  assert.ok(b.events.some((e) => e[0] === 'reload'));
});

test('a command that is not ours or has no token does nothing', async () => {
  const b = boot();
  await b.commands['switchboard-mcp-reload'].handler('not json', b.ctx);
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify({ stdio: { set: [], drop: [] } }), b.ctx);
  assert.deepEqual(b.events, []);
});

test('an http row the reload added is registered by the runtime extension of every instance, without a header', async () => {
  const b = boot({ client: false });
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify({ token: 'r1', http: { set: [{ name: 'w2', url: 'http://127.0.0.1:1/w2' }], skip: ['w2'] } }), b.ctx);
  // Pi evaluates the file again and calls the default export: a second instance reads the list the command left.
  const again = [];
  b.sandbox.module.exports.default({ on() {}, appendEntry() {}, registerCommand() {}, registerMcpServer: (name, cfg) => again.push({ name, cfg }) });
  assert.deepEqual(plain(again), [{ name: 'w2', cfg: { url: 'http://127.0.0.1:1/w2', headers: {}, exposure: 'direct' } }]);
});

test('the list command: stdio and http servers with the Pi tools named after them; Pi\'s own are not claimed', async () => {
  const b = boot({ client: true, tools: ['mcp__taken__ping', 'mcp__taken__pong', 'mcp__launch__x', 'mcp__someone-else__y', 'bash'] });
  b.sandbox[Symbol.for(mcpInject.STATE_KEY)].skip = ['dropped'];
  b.sandbox[Symbol.for(mcpInject.STATE_KEY)].extra = [{ name: 'added', url: 'http://x/' }];
  await b.commands['switchboard-mcp-list'].handler(JSON.stringify({ token: 'r2' }), b.ctx);
  const [r] = reports(b.events);
  assert.equal(r.token, 'r2');
  const by = Object.fromEntries(r.servers.map((s) => [s.name, s]));
  assert.deepEqual(Object.keys(by).sort(), ['added', 'launch', 'old', 'taken']);
  assert.deepEqual(plain(by.taken.tools), ['ping', 'pong']);
  assert.equal(by.taken.kind, 'stdio');
  assert.equal(by.old.connecting, true);
  assert.equal(by.launch.kind, 'http');
  assert.equal(by.launch.count, 1);
  assert.equal(by.added.count, 0);
});

test('the http extension skips the launch registration of what a reload dropped or replaced, and publishes its names', () => {
  const code = require('esbuild').transformSync(mcpInject.extensionSource({ keep: { url: 'http://x/k', headers: {} }, gone: { url: 'http://x/g', headers: {} }, swap: { url: 'http://x/s', headers: {} } }), { loader: 'ts', format: 'cjs', target: 'node20' }).code;
  const sandbox = { module: { exports: {} }, JSON, process: { env: {} }, Symbol, Object, Array, Set, String };
  vm.createContext(sandbox);
  sandbox.exports = sandbox.module.exports;
  sandbox[Symbol.for(mcpInject.STATE_KEY)] = { headers: {}, skip: ['gone', 'swap'] };
  vm.runInContext(code, sandbox);
  const seen = [];
  sandbox.module.exports.default({ on() {}, registerMcpServer: (name) => seen.push(name) });
  assert.deepEqual(plain(seen), ['keep']);
  assert.deepEqual(plain(sandbox[Symbol.for(mcpInject.STATE_KEY)].names), ['keep', 'gone', 'swap']);
});

test('one constant names the section\'s registry symbol, in the generated section and in the command', () => {
  assert.ok(mcpSection.mcpSection().includes(JSON.stringify(mcpSection.STATE_KEY)));
  assert.ok(sessionCommands.commandsSource().includes(JSON.stringify(mcpSection.STATE_KEY)));
  assert.ok(sessionCommands.commandsSource().includes(JSON.stringify(mcpInject.STATE_KEY)));
});

// --- a server taken over from another CLI (#917) ---

test('a project row named like a server taken from another CLI is declined: the other CLI\'s server is neither replaced nor dropped', async () => {
  const b = boot();
  const arg = { token: 'r1', stdio: { set: [stdio('taken'), stdio('beta')], drop: ['taken'] }, http: { set: [], skip: [] } };
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify(arg), b.ctx);
  const servers = plain(b.sectionState.servers);
  assert.deepEqual(servers.map((d) => d.name), ['taken', 'old', 'beta']);
  assert.deepEqual(servers[0], { name: 'taken', command: 'x', args: [], env: {}, shared: true }, 'the other CLI\'s definition, untouched');
  const [r] = reports(b.events);
  assert.deepEqual(plain(r.declined), [{ name: 'taken', error: 'the name is taken by a server from another CLI' }]);
  assert.ok(b.events.some((e) => e[0] === 'reload'), 'beta is new, so Pi reloads');
});

test('a stdio-only change whose every row is declined does not reload Pi', async () => {
  const b = boot();
  const arg = { token: 'r1', stdio: { set: [stdio('taken'), { name: 'old', command: 'x', args: [], env: {} }], drop: [] }, http: { set: [], skip: [] }, stdioOnly: true };
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify(arg), b.ctx);
  assert.ok(!b.events.some((e) => e[0] === 'reload'), 'nothing of the session changed');
  const [r] = reports(b.events);
  assert.equal(r.reloaded, false);
  assert.deepEqual(plain(r.declined.map((f) => f.name)), ['taken']);
  assert.deepEqual(plain(b.sectionState.servers.map((d) => d.name)), ['taken', 'old']);
});

test('the builder marks a change made only of stdio rows, never a manual one', () => {
  const only = argOf(protocol.mcpReloadCommand('r1', { rows: [stdio('a')], previous: [] }));
  assert.equal(only.stdioOnly, true);
  const manual = argOf(protocol.mcpReloadCommand('r2', { rows: [stdio('a')], previous: [], manual: true }));
  assert.equal(manual.stdioOnly, false);
  const withHttp = argOf(protocol.mcpReloadCommand('r3', { rows: [stdio('a'), web('w')], previous: [] }));
  assert.equal(withHttp.stdioOnly, false);
});

test('the instance passes declined rows on to the core', () => {
  const inst = protocol.createInstance();
  const decoder = inst.createDecoder({ cwd: '.' });
  decoder.decode(notify(report({ ok: true, failed: [], restart: [], declined: [{ name: 'taken', error: 'the name is taken by a server from another CLI' }] })));
  const out = inst.mcpReloadResult({ type: 'response', id: 'r1', success: true, data: { disposition: 'handled' } });
  assert.deepEqual(plain(out.declined), [{ name: 'taken', error: 'the name is taken by a server from another CLI' }]);
});

test('a dropped project row named like a server taken from another CLI comes back as kept, and that server stays (#917)', async () => {
  const b = boot();
  const arg = { token: 'r1', stdio: { set: [stdio('beta')], drop: ['taken', 'old'] }, http: { set: [], skip: [] } };
  await b.commands['switchboard-mcp-reload'].handler(JSON.stringify(arg), b.ctx);
  assert.deepEqual(plain(b.sectionState.servers.map((d) => d.name)), ['taken', 'beta']);
  const [r] = reports(b.events);
  assert.deepEqual(plain(r.kept), ['taken']);
  assert.deepEqual(plain(r.declined), []);
});
