'use strict';
// Claude's rewind behind the restore of files (#924, spec 55): the request, its answers, what the transcript says around a
// prompt, the fork that ends before it, and the whole path through src/app/agent-rpc.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { harness, stopped, until, agentRpc, tempDataDir, SESSION_CWD } = require('./helpers/agent-rpc-harness');
const claude = require('../src/backends/claude');
const native = require('../src/backends/claude-native');
const rewind = require('../src/backends/claude-native/rewind');
const { encodeProjectPath } = require('../src/session/encode-project-path');

test('the request asks for a dry run only when it is one', () => {
  assert.deepEqual(rewind.restoreFilesCommand(7, { point: 'u1', dryRun: true }), { type: 'control_request', request_id: '7', request: { subtype: 'rewind_files', user_message_id: 'u1', dry_run: true } });
  assert.deepEqual(rewind.restoreFilesCommand(8, { point: 'u1', dryRun: false }).request, { subtype: 'rewind_files', user_message_id: 'u1' });
});

test('the answers, as measured on 2.1.357, and no sentence of the CLI\'s own reaches the user', () => {
  const ok = (data) => rewind.restoreFilesResult({ success: true, data });
  assert.deepEqual(ok({ canRewind: true, filesChanged: ['/p/a.txt'], insertions: 1, deletions: 3 }), { ok: true, files: ['/p/a.txt'], insertions: 1, deletions: 3, skipped: 0 });
  assert.deepEqual(ok({ canRewind: true, skippedLinks: 2 }), { ok: true, files: [], insertions: 0, deletions: 0, skipped: 2 });
  assert.match(ok({ canRewind: false, error: 'No file checkpoint found for this message.' }).error, /no copy of the files for this prompt/);
  assert.match(ok({ canRewind: false, error: 'File rewinding is not enabled.' }).error, /Restart the session/);
  for (const res of [ok({ canRewind: false, error: 'EACCES: /home/somebody/x' }), rewind.restoreFilesResult({ success: false, error: 'no answer' }), rewind.restoreFilesResult(null)]) {
    assert.equal(res.error, 'Claude could not put the files back.');
  }
});

test('only a prompt of the user\'s is a point to go back to', () => {
  const user = (extra) => ({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'x' }, ...extra });
  assert.equal(rewind.restorePointOf(user({ prompt: true })), 'u1');
  for (const e of [user(), user({ prompt: true, uuid: '' }), { type: 'assistant', uuid: 'a', prompt: true }, null]) assert.equal(rewind.restorePointOf(e), null);
});

const at = (s) => `2026-12-25T10:00:0${s}.000Z`;
const LINES = [
  { type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'first' } },
  { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: at(1), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/p/a.txt', content: 'x' } }] } },
  { type: 'user', uuid: 'r1', parentUuid: 'a1', timestamp: at(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
  { type: 'assistant', uuid: 'a2', parentUuid: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  { type: 'attachment', uuid: 'x1', parentUuid: 'a2' },
  { type: 'user', uuid: 'u2', parentUuid: 'x1', message: { role: 'user', content: 'second' } },
  { type: 'assistant', uuid: 'a3', parentUuid: 'u2', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
];
const text = (lines) => lines.map((l) => JSON.stringify(l)).join('\n') + '\n{"half a line';

test('a fork before a prompt ends at the message in front of it, past the CLI\'s own lines', async () => {
  const second = await rewind.readAround(text(LINES), 'u2');
  assert.deepEqual(second, { found: true, forkAt: 'a2', forkBlocked: null, edits: [{ path: '/p/a.txt', at: Date.parse(at(2)) }] });
  const first = await rewind.readAround(text(LINES), 'u1');
  assert.deepEqual([first.found, first.forkAt], [true, null], 'nothing is kept before the first prompt');
  assert.equal((await rewind.readAround(text(LINES), 'r9')).found, false);
});

test('a prompt from before a compaction cannot be forked at, one after it can', async () => {
  const lines = [...LINES, { type: 'system', subtype: 'compact_boundary', uuid: 'c1' }, { type: 'user', uuid: 'u3', parentUuid: 'c1', message: { role: 'user', content: 'third' } }];
  assert.match((await rewind.readAround(text(lines), 'u2')).forkBlocked, /compacted after this prompt/);
  assert.equal((await rewind.readAround(text(lines), 'u3')).forkBlocked, null);
});

test('the launch keeps checkpoints, and a fork names the message it ends at', () => {
  const plain = native.buildLaunch({ sessionId: 's', cwd: '/p' });
  assert.equal(plain.env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING, 'true');
  assert.ok(!plain.args.some((a) => a.startsWith('--resume-session-at')));
  const fork = native.buildLaunch({ sessionId: 's2', forkFrom: 's', forkAt: 'a2', cwd: '/p' });
  assert.deepEqual(fork.args.filter((a) => /^--(resume|fork|session-id)/.test(a)), ['--resume=s', '--fork-session', '--session-id=s2', '--resume-session-at=a2']);
  assert.ok(!native.buildLaunch({ sessionId: 's', resume: true, forkAt: 'a2' }).args.some((a) => a.startsWith('--resume-session-at')), 'a resume is never cut');
});

function store(t) {
  const root = tempDataDir(t);
  const before = claude._roots();
  claude.setRoots([root]);
  t.after(() => claude.setRoots(before));
  const dir = path.join(root, encodeProjectPath(SESSION_CWD));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('a fork that has no file of its own yet shows its parent up to where it ends', async (t) => {
  const dir = store(t);
  fs.writeFileSync(path.join(dir, 'parent.jsonl'), LINES.map((l) => JSON.stringify(l)).join('\n'));
  const ask = (more) => native.rpc.entriesFromTranscript({ sessionId: 'child', cwd: SESSION_CWD, forkFrom: 'parent', ...more });
  assert.deepEqual((await ask({ forkAt: 'a2' })).map((e) => e.uuid), ['u1', 'a1', 'r1', 'a2']);
  assert.equal((await ask({})).length, 6);
  // Going back again before its first turn: it has no transcript to copy, so the copy starts from the parent.
  const around = (sessionId) => native.rpc.restoreContext({ sessionId, cwd: SESSION_CWD, forkFrom: 'parent', point: 'u2' });
  assert.deepEqual((({ found, forkAt, forkFrom }) => [found, forkAt, forkFrom])(await around('child')), [true, 'a2', 'parent']);
  assert.equal((await around('parent')).forkFrom, null);
});

test('over the pipe: prompts carry their point, a dry run answers, an unknown prompt and a running turn are refused', async (t) => {
  const dir = store(t);
  const h = harness({ rpc: native.rpc, fixture: path.join(__dirname, 'fixtures', 'fake-claude-stream.js'), env: { FAKE_TRANSCRIPT_DIR: dir, FAKE_SESSION: 'sess-1', FAKE_TURN_MS: '150' } });
  t.after(() => stopped(h));
  const idles = () => h.signals.filter((s) => s.kind === 'idle').length;
  await agentRpc.sendTurn('launch-id', { text: 'hello', mode: 'prompt' });
  await until(() => idles() === 1);
  const entries = h.sent.filter((m) => m.ch === 'agent-event' && m.op.op === 'append').map((m) => m.op.entry);
  assert.deepEqual(entries.map((e) => [e.type, e.restorePoint]), [['user', 'u1'], ['assistant', undefined]]);
  assert.deepEqual((await agentRpc.attach('sess-1')).entries.map((e) => e.restorePoint), ['u1', undefined], 'and on an attach');

  assert.deepEqual(await agentRpc.restoreFiles('sess-1', 'u1', { dryRun: true }), { ok: true, files: [path.join(dir, 'a.txt')], insertions: 1, deletions: 3, skipped: 0 });
  assert.match((await agentRpc.restoreFiles('sess-1', 'nope')).error, /no copy of the files/);
  const around = await agentRpc.restoreContext('sess-1', 'u1');
  assert.deepEqual([around.found, around.forkAt, around.cwd], [true, null, SESSION_CWD]);

  await agentRpc.sendTurn('sess-1', { text: 'again', mode: 'prompt' });
  assert.equal(agentRpc.filesAtRest('sess-1'), false);
  assert.match((await agentRpc.restoreFiles('sess-1', 'u1', { dryRun: false })).error, /current turn/);
  await until(() => idles() === 2);
  assert.equal(agentRpc.filesAtRest('sess-1'), true);
  assert.match((await agentRpc.restoreFiles('gone', 'u1')).error, /not running/);

  // A prompt sent while files are put back waits, and goes out afterwards.
  const release = agentRpc.holdForRestore('sess-1');
  assert.ok((await agentRpc.sendTurn('sess-1', { text: 'meanwhile', mode: 'prompt' })).held);
  assert.match((await agentRpc.sendTurn('sess-1', { text: '!echo x', mode: 'prompt' })).error, /being restored/);
  assert.equal(agentRpc.filesAtRest('sess-1'), true);
  release();
  await until(() => idles() === 3);
});
