'use strict';
// Spec 50 T6: claude-native's half of the live MCP reload: the control request built from neutral rows (one mapping with
// the launch's --mcp-config file), the answer's wording, and the error filter.
const test = require('node:test');
const assert = require('node:assert/strict');

const protocol = require('../src/backends/claude-native/rpc-protocol');
const { safeError } = require('../src/backends/rpc-shared');
const { buildMcpInjection, releaseMcpInjection } = require('../src/backends/claude/mcp-inject');
const native = require('../src/backends/claude-native');
const fs = require('fs');
const os = require('os');
const path = require('path');

const http = { name: 'web', transport: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer sk-test-123' } };
const stdio = { name: 'local', transport: 'stdio', command: 'node', args: ['srv.js'], env: { KEY: 'v' } };

test('the descriptor answers the plan\'s vocabulary and carries both hooks', () => {
  assert.deepEqual(native.mcpReload(), { manual: true, auto: 'apply', when: 'any', removes: 'dynamic-only' });
  assert.equal(native.capabilities.mcpReload.state, 'limited');
  assert.equal(native.rpc.mcpReloadCommand, protocol.mcpReloadCommand);
  assert.equal(native.rpc.mcpReloadResult, protocol.mcpReloadResult);
});

test('rows become mcp_set_servers in the same shape the launch file carries', () => {
  const line = protocol.mcpReloadCommand('7', { rows: [http, stdio] });
  assert.equal(line.type, 'control_request');
  assert.equal(line.request_id, '7');
  assert.equal(line.request.subtype, 'mcp_set_servers');
  assert.deepEqual(line.request.servers, {
    web: { type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer sk-test-123' } },
    local: { type: 'stdio', command: 'node', args: ['srv.js'], env: { KEY: 'v' } },
  });
  // The same mapping as the file the launch writes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-reload-'));
  const inj = buildMcpInjection({ dir, tag: 't', servers: [http, stdio] });
  try {
    assert.deepEqual(JSON.parse(fs.readFileSync(inj.cleanup.file, 'utf8')).mcpServers, line.request.servers);
  } finally { releaseMcpInjection(inj.cleanup); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('no rows sends an empty set, which removes what the app added; a row Claude cannot take is left out', () => {
  assert.deepEqual(protocol.mcpReloadCommand('1', { rows: [] }).request, { subtype: 'mcp_set_servers', servers: {} });
  const cwdRow = { ...stdio, name: 'c', cwd: '/x' };
  assert.deepEqual(protocol.mcpReloadCommand('1', { rows: [cwdRow] }).request.servers, {});
});

test('rows null is a re-read of Claude\'s own configuration, and the builder is pure', () => {
  assert.equal(protocol.mcpReloadCommand('1', { rows: null }).request.subtype, 'reload_plugins');
  assert.equal(protocol.mcpReloadCommand('1').request.subtype, 'reload_plugins');
  const args = { rows: [http] };
  const a = JSON.stringify(protocol.mcpReloadCommand('probe', args));
  protocol.mcpReloadCommand('2', args);
  assert.equal(JSON.stringify(args), JSON.stringify({ rows: [http] }));
  assert.equal(JSON.stringify(protocol.mcpReloadCommand('probe', args)), a);
});

test('the answer names what was added and removed', () => {
  const out = protocol.mcpReloadResult({ success: true, data: { added: ['web'], removed: ['old'], errors: {} } });
  assert.deepEqual(out, { ok: true, error: '', added: ['web'], removed: ['old'], failed: [] });
  assert.deepEqual(protocol.mcpReloadResult({ success: true, data: {} }), { ok: true, error: '', added: [], removed: [], failed: [] });
});

test('an error is one filtered line, whether the CLI refused or named a server', () => {
  const refused = protocol.mcpReloadResult({ success: false, error: 'failed at https://user:pw@host.invalid/p?token=abc#f\nBearer sk-1' });
  assert.equal(refused.ok, false);
  assert.ok(!/pw|abc|sk-1|\n/.test(refused.error), refused.error);
  const named = protocol.mcpReloadResult({ success: true, data: { added: ['x'], removed: [], errors: { web: 'connect https://h.invalid/x?key=SECRET refused' } } });
  // The others were applied: a success that names the failed server, with the text filtered.
  assert.equal(named.ok, true);
  assert.deepEqual(named.added, ['x']);
  assert.deepEqual(named.failed, [{ name: 'web', error: 'connect https://h.invalid/x refused' }]);
  assert.equal(protocol.mcpReloadResult(null).ok, false);
});

test('safeError lives in rpc-shared and is not defined again in the backend', () => {
  assert.equal(safeError('Basic abc, then more'), 'Basic …, then more');
  assert.ok(!/const safeError\s*=/.test(fs.readFileSync(path.join(__dirname, '../src/backends/claude-native/rpc-protocol.js'), 'utf8')));
});
