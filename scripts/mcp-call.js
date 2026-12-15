#!/usr/bin/env node
// scripts/mcp-call.js — call ONE tool of the app's own MCP server as a registered session, with no model (dev only).
//
// For driving the app's MCP tools in a click test without a model turn, e.g. the cross-project access ask of spec 51:
// the call arrives at the app exactly as a CLI's would, carrying that session's own credentials.
//
//   node scripts/mcp-call.js <mcp-config.json> <tool> ['<json args>']
//
//   <mcp-config.json>  the per-spawn MCP config the app wrote for a Claude launch: `claude-mcp-*.json` in the app's
//                      binding directory (`clear-bindings`, under its user-data directory), present while that session
//                      runs. It holds `mcpServers.switchboard.{url,headers}`; the headers carry the session's token.
//   <tool>             the tool name, as the server lists it
//   ['<json args>']    the tool's arguments as one JSON object (default `{}`)
//
// Does `initialize` + `notifications/initialized` + `tools/call` and prints one line: `{ ms, isError, text }`.
// Exit code 0 when the tool answered, 1 on any error (an `isError` tool answer included), 2 on bad usage.
// Safety: only a loopback url (`http://127.0.0.1:<port>` or `http://localhost:<port>`) is called, and no header value is
// ever printed or logged. No dependency: Node 22 ships a global fetch.
'use strict';

const fs = require('fs');

const USAGE = "usage: node scripts/mcp-call.js <mcp-config.json> <tool> ['<json args>']";
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}(\/|$)/;

class UsageError extends Error {}
class SafeError extends Error {}   // an error whose message is safe to print

function fail(message, code) {
  console.error(message);
  process.exit(code);
}

/** The `switchboard` server entry of a config file; throws a message that never contains a header value. */
function readServer(cfgPath) {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); }
  catch (err) { throw new SafeError(`cannot read the MCP config: ${err && err.code ? err.code : 'not valid JSON'}`); }
  const srv = cfg && cfg.mcpServers && cfg.mcpServers.switchboard;
  if (!srv || typeof srv.url !== 'string') throw new SafeError('the config has no mcpServers.switchboard.url');
  if (!LOOPBACK.test(srv.url)) throw new SafeError('refusing a url that is not http://127.0.0.1:<port> or http://localhost:<port>');
  return srv;
}

async function main() {
  const [cfgPath, tool, argsJson] = process.argv.slice(2);
  if (!cfgPath || !tool) throw new UsageError(USAGE);
  let args;
  try { args = JSON.parse(argsJson || '{}'); } catch { throw new UsageError(`the arguments are not valid JSON\n${USAGE}`); }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new UsageError(`the arguments must be a JSON object\n${USAGE}`);

  const srv = readServer(cfgPath);
  const base = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(srv.headers || {}) };
  let sid = null;
  const post = async (body) => {
    const headers = { ...base };
    if (sid) headers['mcp-session-id'] = sid;
    // redirect: 'error' keeps the credentials from following a redirect off the loopback address
    const r = await fetch(srv.url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error' });
    if (!sid && r.headers.get('mcp-session-id')) sid = r.headers.get('mcp-session-id');
    const text = await r.text();
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    try { return JSON.parse(line ? line.slice(5) : text); } catch { return { status: r.status, raw: text.slice(0, 300) }; }
  };

  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mcp-call', version: '0' } } });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const t0 = Date.now();
  const res = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
  const ms = Date.now() - t0;
  if (!res.result) {
    console.log(JSON.stringify({ ms, isError: true, text: JSON.stringify(res.error || res).slice(0, 500) }));
    process.exitCode = 1;
    return;
  }
  const isError = !!res.result.isError;
  console.log(JSON.stringify({ ms, isError, text: (res.result.content || []).map((c) => c.text).join('\n') }));
  if (isError) process.exitCode = 1;
}

main().catch((err) => {
  if (err instanceof UsageError) fail(err.message, 2);
  // A fetch failure carries only its error code (its message can echo the request); our own errors are worded safe.
  const code = err && err.cause && err.cause.code;
  fail(`mcp-call failed: ${code || (err instanceof SafeError ? err.message : 'request failed')}`, 1);
});
