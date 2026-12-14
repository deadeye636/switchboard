'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { diffRows, rowsForRunningSession, acceptedRows } = require('../src/app/mcp-inject');

const http = (name, url = 'https://x.test/mcp', headers = {}) => ({ name, transport: 'http', url, headers });
const stdio = (name, command = 'node', args = [], env = {}) => ({ name, transport: 'stdio', command, args, env });

test('diffRows: added, dropped, changed by name', () => {
  const prev = [http('a'), stdio('b'), http('c')];
  const next = [http('a'), stdio('b', 'node', ['x']), http('d')];
  assert.deepEqual(diffRows(prev, next), { added: ['d'], dropped: ['c'], changed: ['b'] });
});

test('diffRows: key order and nesting order do not count as a change', () => {
  const prev = [{ name: 'a', transport: 'http', url: 'u', headers: { A: '1', B: '2' } }];
  const next = [{ headers: { B: '2', A: '1' }, url: 'u', transport: 'http', name: 'a' }];
  assert.deepEqual(diffRows(prev, next), { added: [], dropped: [], changed: [] });
});

test('diffRows: a header or env value change is a change, and no value appears in the answer', () => {
  const r = diffRows([http('a', 'u', { Authorization: 'Bearer old-secret' })], [http('a', 'u', { Authorization: 'Bearer new-secret' })]);
  assert.deepEqual(r, { added: [], dropped: [], changed: ['a'] });
  assert.ok(!JSON.stringify(r).includes('secret'));
});

test('diffRows: null, undefined and malformed rows count as empty', () => {
  assert.deepEqual(diffRows(null, [http('a')]), { added: ['a'], dropped: [], changed: [] });
  assert.deepEqual(diffRows([http('a')], undefined), { added: [], dropped: ['a'], changed: [] });
  assert.deepEqual(diffRows([null, { name: 'x' }], [{}]), { added: [], dropped: [], changed: [] });
});

test('acceptedRows: same rule as the launch (transport, cwd, empty target)', () => {
  const backend = { id: 'b', acceptsMcpTransports: ['http'], externalMcpTakes: { transports: [], cwd: false } };
  const ext = http('h');
  const empty = { name: 'e', transport: 'http', url: '' };
  const s = stdio('s');
  const got = acceptedRows({ backend, rows: [ext, empty, s], externalRows: new Set([ext, empty, s]) });
  assert.deepEqual(got.map((r) => r.name), ['h']);
});

test('rowsForRunningSession: the project list, filtered by backend and by what the backend takes', () => {
  const list = [
    { name: 'web', transport: 'http', url: 'https://x.test/${TOKEN}' },
    { name: 'local', transport: 'stdio', command: 'node', args: ['s.js'], cwd: '/p' },
    { name: 'other', transport: 'http', url: 'https://o.test', backends: ['someone-else'] },
    { name: 'off', transport: 'http', url: 'https://f.test', enabled: false },
  ];
  const getSetting = (k) => (k === 'project:/p' ? { externalMcpServers: list } : {});
  const backend = { id: 'b', acceptsMcpTransports: ['http', 'stdio'], externalMcpTakes: { cwd: false } };
  const lines = [];
  const out = rowsForRunningSession({ backend, getSetting, projectPath: '/p', getEnv: () => ({ TOKEN: 't' }), log: { warn: (m) => lines.push(m) } });
  assert.deepEqual(out.rows.map((r) => r.name), ['web']);
  assert.equal(out.rows[0].url, 'https://x.test/t');
  assert.deepEqual(out.externalNames, ['web']);
  assert.ok(lines.some((m) => m.includes('"local"')));
});

test('rowsForRunningSession: a list that cannot be read is unreadable, not empty', () => {
  const getSetting = () => { throw new Error('settings path leaked'); };
  const lines = [];
  const out = rowsForRunningSession({ backend: { id: 'b', acceptsMcpTransports: ['http'] }, getSetting, projectPath: '/p', log: { warn: (m) => lines.push(m) } });
  assert.deepEqual(out, { rows: null, externalNames: [], unreadable: true });
  assert.ok(lines.length === 1 && !lines[0].includes('leaked'));
});

// Plan 910 T10: a backend that takes a row through ANOTHER channel than the injection (Pi's stdio rows, in its resources extension) still
// holds that row, so a reload sees it: in the baseline the launch hands over and in the rows a reload should hold.
test('a row the backend takes through another channel is part of the reload rows, and of the launch baseline, but not of what is injected', async () => {
  const { composeMcpInjection, otherChannelRows, externalServersSource } = require('../src/app/mcp-inject');
  const list = [
    { name: 'web', transport: 'http', url: 'https://x.test/mcp' },
    { name: 'local', transport: 'stdio', command: 'node', args: ['s.js'] },
    { name: 'placed', transport: 'stdio', command: 'node', args: ['s.js'], cwd: '/p' },
  ];
  const getSetting = (k) => (k === 'project:/p' ? { externalMcpServers: list } : {});
  const built = [];
  const backend = {
    id: 'b', providesMcpInjection: true, acceptsMcpTransports: ['http'], externalMcpTakes: { transports: ['stdio', 'http'], cwd: false },
    buildMcpInjection: ({ servers }) => { built.push(servers.map((s) => s.name)); return { args: ['-e', 'f'], env: null, cleanup: null }; },
  };
  const running = rowsForRunningSession({ backend, getSetting, projectPath: '/p' });
  assert.deepEqual(running.rows.map((r) => r.name), ['web', 'local'], 'the stdio row is held; the one with a cwd is declined, as at launch');
  assert.deepEqual(running.externalNames, ['web'], 'the prune guard still counts only what the injection takes');
  const source = externalServersSource({ backend, getSetting, projectPath: '/p' });
  const injection = await composeMcpInjection({ backend, ctx: {}, sources: [source], dir: 'd', tag: 't', cwd: '/p' });
  assert.deepEqual(built, [['web']], 'the emitter is given the http row only');
  assert.deepEqual(injection.externalRows.map((r) => r.name), ['web', 'local']);
  assert.deepEqual(injection.externalNames, ['web']);
  assert.deepEqual(otherChannelRows({ backend: { acceptsMcpTransports: ['http'] }, rows: list, externalRows: new Set(list) }), [], 'a backend that declares no other channel has none');
});

test('a project with only stdio rows for such a backend still hands the launch a baseline, with nothing injected', async () => {
  const { composeMcpInjection, externalServersSource } = require('../src/app/mcp-inject');
  const getSetting = (k) => (k === 'project:/p' ? { externalMcpServers: [{ name: 'local', transport: 'stdio', command: 'node', args: [] }] } : {});
  const backend = { id: 'b', providesMcpInjection: true, acceptsMcpTransports: ['http'], externalMcpTakes: { transports: ['stdio'], cwd: false }, buildMcpInjection: () => { throw new Error('not asked'); } };
  const injection = await composeMcpInjection({ backend, ctx: {}, sources: [externalServersSource({ backend, getSetting, projectPath: '/p' })], dir: 'd', tag: 't', cwd: '/p' });
  assert.deepEqual(injection.args, []);
  assert.deepEqual(injection.externalRows.map((r) => r.name), ['local']);
  assert.doesNotThrow(() => injection.release());
});
