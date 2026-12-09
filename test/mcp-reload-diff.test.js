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
