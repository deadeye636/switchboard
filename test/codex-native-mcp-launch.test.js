'use strict';
// #911 T14: a Codex (GUI) launch carries the MCP injection. The real descriptor, the real composer and the real
// Codex emitter run behind `spawn.js`; only `node-pty` and the process start are replaced. What is pinned: the `-c`
// args follow `app-server`, the token travels only in the child's env, the argv log line names no value, the
// registration is released on exit and on a failed start, a row the emitter cannot take still lets the session start,
// and the discovery list marks the caller by the id it has after a re-key.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stub = (file, exports) => {
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
let fakePty;
const makeFakePty = () => {
  const exits = [];
  const p = {
    pid: 4242, onData: () => {}, onExit: (cb) => exits.push(cb), write() {}, resize() {}, kill() {}, pause() {}, resume() {},
    exit: (code = 0) => exits.forEach((cb) => cb({ exitCode: code })),
  };
  fakePty = p;
  return p;
};
stub(require.resolve('node-pty'), { spawn: () => makeFakePty() });

const spawn = require('../src/app/terminal/spawn');
const { composeMcpInjection, externalServersSource } = require('../src/app/mcp-inject');
const codexNative = require('../src/backends/codex-native');
const codex = require('../src/backends/codex');
// The project-trust question belongs to the spawn gate, not to this test: answer it, keep everything else real.
const backend = { ...codexNative, projectTrust: { get: () => true } };

const CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-codex-native-mcp-'));
test.after(() => fs.rmSync(CWD, { recursive: true, force: true }));

const TOKEN = 'tok-secret-123';
const STDIO_ARG = '--api-key=SECRET-ARG-456';
const BLOB = {
  externalMcpServers: [
    { name: 'docs', transport: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer ext-secret-789' } },
    { name: 'tool', transport: 'stdio', command: 'node', args: ['srv.js', STDIO_ARG] },
    { name: 'odd', transport: 'http', url: 'https://example.invalid/odd', headers: { Authorization: 'Basic abc' } },
  ],
};

function setup({ startAgentProcess } = {}) {
  const lines = [];
  const ctx = {
    activeSessions: new Map(),
    getMainWindow: () => ({ isDestroyed: () => false, webContents: { send() {} } }),
    getAppQuitting: () => false,
    liveStoreRef: new Map(), liveBusy: new Map(), cleanPtyEnv: {}, projectsDir: 'D:/nope', bindingDir: 'D:/nope',
    backends: { get: (id) => (id === backend.id ? backend : null), isLaunchable: () => true, backendCoreEnv: () => ({}) },
    sessionBackends: { get: () => null, record: () => {} },
    getSetting: (k) => (k === 'global' ? {} : k === 'project:' + CWD ? BLOB : {}),
    effectiveSettings: () => ({ shellProfile: 'auto' }),
    attentionHooksEnabled: () => false,
    classifyShellType: () => 'bash',
    resolveArgvExecutable: () => 'agent-bin',
    resolveTerminalShellProfileId: () => 'auto',
    resolveLauncherCwd: (_l, p) => p,
    composeLauncherCommand: () => '',
    resolveSpawnEnv: (e) => e,
    getCachedSession: () => null,
    cleanupSecretRefsForSession: () => {},
    ensureProjectAdded: () => {},
    registerMcpHttpSession: async (o) => { ctx.registered.push(o); return { url: 'http://127.0.0.1:1/mcp', token: TOKEN, release: () => { ctx.registrationReleased++; } }; },
    createDiscoveryReader: (scope) => { const r = { scope }; ctx.readers.push(r); return r; },
    registered: [], registrationReleased: 0, readers: [],
    windowForSession: () => null,
    startMcpServer: async () => null,
    shutdownMcpServer: () => {},
    agentSpawns: [],
    startAgentProcess: startAgentProcess || ((o) => { ctx.agentSpawns.push(o); return makeFakePty(); }),
    log: { info: (m) => lines.push(m), warn: (m) => lines.push(m), error() {}, silly() {}, debug: (m) => lines.push(m) },
    lines,
  };
  spawn.init(ctx);
  return ctx;
}

const open = (id, opts = {}) => spawn.openTerminal(id, CWD, true, { backendId: codexNative.id, discoveryTools: true, ...opts });

test('the -c args follow app-server and the secrets are only in the child env', async () => {
  const ctx = setup();
  const r = await open('cn-1');
  assert.equal(r.ok, true, JSON.stringify(r));
  const launched = ctx.agentSpawns.at(-1);
  assert.equal(launched.args[0], 'app-server');
  assert.ok(launched.args.includes('mcp_servers.switchboard.url="http://127.0.0.1:1/mcp"'));
  assert.ok(launched.args.includes('mcp_servers.switchboard.bearer_token_env_var="SWITCHBOARD_MCP_TOKEN"'));
  assert.ok(launched.args.includes('mcp_servers.tool.command="node"'));
  assert.equal(launched.env.SWITCHBOARD_MCP_TOKEN, TOKEN);
  assert.equal(launched.env.DOCS_MCP_TOKEN, 'ext-secret-789');
  const argv = JSON.stringify(launched.args);
  for (const secret of [TOKEN, 'ext-secret-789']) assert.ok(!argv.includes(secret), 'no token value on argv');
});

test('the argv log line names the servers and carries no injected value', async () => {
  const ctx = setup();
  await open('cn-2');
  const line = ctx.lines.find((l) => l.includes('[spawn] backend=codex-native'));
  assert.ok(line, 'the launch line is logged');
  assert.ok(line.includes('app-server'));
  assert.ok(line.includes('switchboard') && line.includes('tool'), 'the names are there');
  for (const secret of [TOKEN, 'ext-secret-789', 'SECRET-ARG-456', 'mcp_servers', '127.0.0.1']) {
    assert.ok(!ctx.lines.some((l) => l.includes(secret)), `no log line carries ${secret}`);
  }
});

test('a row the emitter cannot take is left out and the session still starts', async () => {
  const ctx = setup();
  const r = await open('cn-3');
  assert.equal(r.ok, true);
  const argv = ctx.agentSpawns.at(-1).args.join(' ');
  assert.ok(!argv.includes('mcp_servers.odd.'), 'a Basic header cannot be passed as a bearer variable');
  assert.ok(ctx.lines.some((l) => l.includes('skipped MCP server "odd"')), 'the decline is logged');
});

test('the registration is released on exit, once', async () => {
  const ctx = setup();
  await open('cn-4');
  assert.equal(ctx.registrationReleased, 0);
  fakePty.exit(0);
  assert.equal(ctx.registrationReleased, 1);
  fakePty.exit(0);
  assert.equal(ctx.registrationReleased, 1);
});

test('a child that ends at once (a refused version or a failed bootstrap) releases the registration', async () => {
  const ctx = setup({ startAgentProcess: () => { const p = makeFakePty(); const on = p.onExit; p.onExit = (cb) => { on(cb); setImmediate(() => p.exit(1)); }; return p; } });
  const r = await open('cn-5');
  assert.equal(r.ok, true);
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  assert.equal(ctx.registrationReleased, 1);
});

test('a process that cannot be started releases the registration', async () => {
  const ctx = setup({ startAgentProcess: () => { throw new Error('spawn failed'); } });
  const r = await open('cn-6');
  assert.equal(r.ok, false);
  assert.equal(ctx.registrationReleased, 1);
});

test('the discovery list marks the caller by the id it has after the re-key', async () => {
  const ctx = setup();
  await open('cn-7');
  const caller = ctx.readers[0].scope.callerSessionId;
  assert.equal(caller(), 'cn-7');
  ctx.activeSessions.get('cn-7').realSessionId = 'thread-abc';
  assert.equal(caller(), 'thread-abc');
});

test('a terminal Codex and codex-native are given the same server names for one project', async () => {
  const names = async (backend) => {
    const inj = await composeMcpInjection({
      backend, ctx: { log: { debug() {}, info() {}, warn() {} } }, cwd: CWD, options: {},
      sources: [externalServersSource({ backend, getSetting: (k) => (k === 'project:' + CWD ? BLOB : {}), projectPath: CWD, getEnv: () => ({}), log: {} })],
    });
    return inj && inj.names;
  };
  const a = await names(codex);
  assert.deepEqual(await names(codexNative), a);
  assert.deepEqual(a, ['docs', 'tool', 'odd']);
});
