#!/usr/bin/env node
'use strict';

// What Claude Code's own rewind does over the stream-json pipe (#924): the control requests `rewind_files` (with and without
// `dry_run`) and `rewind_conversation`, with file checkpointing on and off, in the same process and after a resume.
//
//   node scripts/measure-claude-rewind.js <scratch folder> [case,case...]      cases: main, off, talk, at, edge
//
// REAL TURNS on Haiku with the login the CLI has (`CLAUDE_CONFIG_DIR` is passed on), about twenty short ones. Hooks and MCP
// servers are off. The sessions stay in Claude's store under the scratch folder's name; every tool the model asks for is
// allowed, so give it an empty folder. Results: docs/backend-formats.md, "Going back to a turn".

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');

const root = process.argv[2];
if (!root) { console.error('usage: node scripts/measure-claude-rewind.js <scratch folder> [case,case...]'); process.exit(2); }
const only = process.argv[3] ? process.argv[3].split(',') : ['main', 'off', 'talk', 'at', 'edge'];
const EXE = process.platform === 'win32' ? 'claude.exe' : 'claude';
const TURN_MS = 60000;

function open({ cwd, session, resume, checkpoints, extra = [] }) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (k === 'CLAUDE_CONFIG_DIR' || !/^CLAUDE|^ANTHROPIC/.test(k)) env[k] = v;
  if (checkpoints) env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = 'true';
  const child = spawn(EXE, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
    '--permission-prompt-tool', 'stdio', '--permission-mode', 'acceptEdits', '--model', 'haiku', '--strict-mcp-config',
    '--settings', '{"disableAllHooks":true}', resume ? `--resume=${resume === true ? session : resume}` : `--session-id=${session}`, ...extra],
  { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiting = new Map();
  const others = [];
  let onResult = null;
  let buffer = '';
  let stderr = '';
  const write = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  child.stdin.on('error', () => {});
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buffer += d;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.type === 'control_response') { const w = waiting.get(m.response.request_id); if (w) w(m.response); continue; }
      if (m.type === 'control_request' && m.request.subtype === 'can_use_tool') {
        write({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { behavior: 'allow', updatedInput: m.request.input } } });
        continue;
      }
      if (m.type === 'result' && onResult) { onResult(m); continue; }
      if (!['assistant', 'user', 'stream_event', 'rate_limit_event'].includes(m.type) && !(m.type === 'system' && m.subtype === 'init')) others.push(JSON.stringify(m).slice(0, 300));
    }
  });
  const late = (ms, what) => new Promise((r) => setTimeout(() => r({ timeout: what }), ms).unref());
  return {
    async turn(text) {
      const uuid = randomUUID();
      const done = new Promise((r) => { onResult = r; });
      write({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } });
      const res = await Promise.race([done, late(TURN_MS, 'turn')]);
      return { uuid, said: String(res.result || res.timeout || res.subtype).slice(0, 400) };
    },
    ask(request) {
      const id = randomUUID();
      const answer = new Promise((r) => waiting.set(id, r));
      write({ type: 'control_request', request_id: id, request });
      return Promise.race([answer, late(15000, request.subtype)]).then((r) => { const { request_id, ...rest } = r; return rest; });
    },
    others,
    async end() {
      const gone = new Promise((r) => child.on('exit', r));
      child.stdin.end();
      await Promise.race([gone, late(8000)]);
      if (child.exitCode === null) child.kill();
      if (stderr.trim()) console.log('stderr:', stderr.trim().slice(0, 400));
    },
  };
}

const files = (cwd) => Object.fromEntries(fs.readdirSync(cwd).sort().map((f) => [f, fs.readFileSync(path.join(cwd, f), 'utf8')]));
const say = (name, what, value) => console.log(`[${name}] ${what}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);

function transcriptOf(session) {
  const base = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  for (const d of fs.readdirSync(base)) {
    const file = path.join(base, d, `${session}.jsonl`);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
  return [];
}
const shape = (lines) => { const n = {}; for (const l of lines) { const k = l.type + (l.subtype ? `/${l.subtype}` : ''); n[k] = (n[k] || 0) + 1; } return n; };

const WRITE = 'Use the Write tool to create a.txt with exactly the content: one';
const EDIT = 'Use the Edit tool to change the word one to two in a.txt, then use the Write tool to create b.txt with exactly the content: new';
const BASH = 'Use the Bash tool to run exactly: echo shell > c.txt';
const RECALL = 'Without using any tool: list every request I made in this conversation before this one, one short line each.';

async function main(cwd) {
  const name = 'main';
  const session = randomUUID();
  let s = open({ cwd, session, checkpoints: true });
  const t1 = await s.turn(WRITE);
  const t2 = await s.turn(EDIT);
  const t3 = await s.turn(BASH);
  say(name, 'after three turns', files(cwd));
  fs.appendFileSync(path.join(cwd, 'a.txt'), '\nby hand');
  fs.writeFileSync(path.join(cwd, 'mine.txt'), 'by hand');
  say(name, 'dry run to turn 2', await s.ask({ subtype: 'rewind_files', user_message_id: t2.uuid, dry_run: true }));
  say(name, 'files after the dry run', files(cwd));
  say(name, 'rewind to turn 2', await s.ask({ subtype: 'rewind_files', user_message_id: t2.uuid }));
  say(name, 'files', files(cwd));
  say(name, 'forward again, dry run to turn 3', await s.ask({ subtype: 'rewind_files', user_message_id: t3.uuid, dry_run: true }));
  say(name, 'forward to turn 3', await s.ask({ subtype: 'rewind_files', user_message_id: t3.uuid }));
  say(name, 'files', files(cwd));
  say(name, 'an unknown message', await s.ask({ subtype: 'rewind_files', user_message_id: randomUUID(), dry_run: true }));
  const before = transcriptOf(session);
  say(name, 'transcript before', shape(before));
  say(name, 'rewind the conversation to turn 2', await s.ask({ subtype: 'rewind_conversation', target_message_uuid: t2.uuid }));
  say(name, 'other lines', s.others.slice(-4));
  say(name, 'new transcript lines', transcriptOf(session).slice(before.length).map((l) => JSON.stringify(l).slice(0, 400)));
  const t4 = await s.turn(RECALL);
  say(name, 'what it remembers', t4.said);
  const line = transcriptOf(session).find((l) => l.uuid === t4.uuid);
  say(name, 'the next prompt hangs on', { parentUuid: line && line.parentUuid, before: before.find((l) => l.uuid === t2.uuid).parentUuid });
  await s.end();

  s = open({ cwd, session, resume: true, checkpoints: true });
  say(name, 'after a resume, no prompt sent: dry run to turn 1', await s.ask({ subtype: 'rewind_files', user_message_id: t1.uuid, dry_run: true }));
  say(name, 'to turn 2, which the conversation no longer has', await s.ask({ subtype: 'rewind_files', user_message_id: t2.uuid, dry_run: true }));
  say(name, 'rewind to turn 1', await s.ask({ subtype: 'rewind_files', user_message_id: t1.uuid }));
  say(name, 'files', files(cwd));
  await s.end();
}

async function off(cwd) {
  const name = 'off';
  const session = randomUUID();
  let s = open({ cwd, session, checkpoints: false });
  const t1 = await s.turn(WRITE);
  say(name, 'checkpointing off: dry run', await s.ask({ subtype: 'rewind_files', user_message_id: t1.uuid, dry_run: true }));
  await s.end();
  s = open({ cwd, session, resume: true, checkpoints: true });
  say(name, 'resumed with it on: dry run to the turn made without', await s.ask({ subtype: 'rewind_files', user_message_id: t1.uuid, dry_run: true }));
  const slow = s.turn('Use the Bash tool to run exactly: sleep 8');
  await new Promise((r) => setTimeout(r, 6000));
  say(name, 'while a turn runs: files', await s.ask({ subtype: 'rewind_files', user_message_id: t1.uuid, dry_run: true }));
  say(name, 'while a turn runs: conversation', await s.ask({ subtype: 'rewind_conversation', target_message_uuid: t1.uuid }));
  await slow;
  await s.end();
}

// Which message the conversation can be cut at, and whether a second cut goes further back.
async function talk(cwd) {
  const name = 'talk';
  const session = randomUUID();
  let s = open({ cwd, session, checkpoints: true });
  const words = ['apple', 'pear', 'plum', 'fig'];
  const turns = [];
  for (const w of words) turns.push(await s.turn(`Remember the word ${w}. Reply with only: ok`));
  const cut = (i) => s.ask({ subtype: 'rewind_conversation', target_message_uuid: turns[i].uuid });
  const ask = async (what) => say(name, what, (await s.turn('Without using any tool: which words did I ask you to remember? Only the words.')).said);
  say(name, 'cut at the second of four', await cut(1));
  say(name, 'cut at the last', await cut(3));
  say(name, 'then at the one before', await cut(2));
  await ask('it remembers');
  await s.end();
  s = open({ cwd, session, resume: true, checkpoints: true });
  await ask('after a resume it remembers');
  await s.end();
  say(name, 'transcript', shape(transcriptOf(session)));
}

// The documented way back: a resume, or a fork, that ends at an assistant message.
async function at(cwd) {
  const name = 'at';
  const session = randomUUID();
  let s = open({ cwd, session, checkpoints: true });
  const t1 = await s.turn(WRITE);
  const t2 = await s.turn(EDIT);
  await s.end();
  const before = transcriptOf(session);
  const last = before.slice(0, before.findIndex((l) => l.uuid === t2.uuid)).filter((l) => l.type === 'assistant').at(-1).uuid;
  const fork = randomUUID();
  s = open({ cwd, session: fork, resume: session, checkpoints: true, extra: ['--fork-session', `--session-id=${fork}`, `--resume-session-at=${last}`] });
  say(name, 'fork cut before turn 2, files to turn 2', await s.ask({ subtype: 'rewind_files', user_message_id: t2.uuid, dry_run: true }));
  say(name, 'the fork remembers', (await s.turn(RECALL)).said);
  say(name, 'fork, files to turn 1', await s.ask({ subtype: 'rewind_files', user_message_id: t1.uuid, dry_run: true }));
  await s.end();
  say(name, 'the original kept its lines', transcriptOf(session).length === before.length);
}

// A hard link among the tracked files, a file set read-only, and a fork that ends at a line of the user's.
async function edge(cwd) {
  const name = 'edge';
  const session = randomUUID();
  let s = open({ cwd, session, checkpoints: true });
  const t1 = await s.turn(WRITE);
  const t2 = await s.turn(EDIT);
  fs.linkSync(path.join(cwd, 'a.txt'), path.join(cwd, 'linked.txt'));
  say(name, 'a hard link: dry run', await s.ask({ subtype: 'rewind_files', user_message_id: t2.uuid, dry_run: true }));
  say(name, 'a hard link: rewind', await s.ask({ subtype: 'rewind_files', user_message_id: t2.uuid }));
  say(name, 'files', files(cwd));
  await s.end();
  const fork = randomUUID();
  s = open({ cwd, session: fork, resume: session, checkpoints: true, extra: ['--fork-session', `--session-id=${fork}`, `--resume-session-at=${t1.uuid}`] });
  say(name, 'a fork that ends at a prompt remembers', (await s.turn(RECALL)).said);
  // A fork that has no turn of its own yet cannot be forked: it has no transcript.
  await s.end();
  const empty = randomUUID();
  s = open({ cwd, session: empty, resume: session, checkpoints: true, extra: ['--fork-session', `--session-id=${empty}`] });
  await s.ask({ subtype: 'rewind_files', user_message_id: t1.uuid, dry_run: true });
  const second = randomUUID();
  const s2 = open({ cwd, session: second, resume: empty, checkpoints: true, extra: ['--fork-session', `--session-id=${second}`] });
  say(name, 'a fork of a fork without a turn', (await s2.turn(RECALL)).said);
  await s2.end();
  await s.end();
}

const CASES = { main, off, talk, at, edge };
Promise.all(only.map(async (name) => {
  const cwd = path.join(path.resolve(root), `${name}-${Date.now()}`);
  fs.mkdirSync(cwd, { recursive: true });
  try { await CASES[name](cwd); } catch (e) { say(name, 'FAILED', e.stack.slice(0, 500)); }
})).then(() => process.exit(0));
