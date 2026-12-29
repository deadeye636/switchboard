// #929 — Claude 2.1.349+ writes a line when it resumes a session that was killed during a tool call. Measured on
// 2.1.352 (docs/backend-formats.md, "Claude: resuming after a killed tool call"): a user line holding only a
// `tool_result` for the open call ("[Tool call interrupted: … outcome is unknown …]", `is_error`, `toolCallEnded:
// "end_unknown"`), then a `<synthetic>` assistant line ("No response requested."). The shape below is that
// transcript, cut to the fields the readers look at.
//
// It must never be the title or the first prompt, never count as a user turn, and never be drawn as the user's.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const reader = require('../src/backends/claude/session-reader');
const protocol = require('../src/backends/claude-native/rpc-protocol');
const view = require('../src/backends/claude/transcript-view');

const SID = '92900000-0000-4000-8000-000000000929';
const at = (s) => `2026-12-18T11:${String(s).padStart(2, '0')}:00.000Z`;
const LINES = [
  { type: 'user', uuid: 'u1', parentUuid: null, sessionId: SID, timestamp: at(1), promptSource: 'sdk', message: { role: 'user', content: 'Run sleep 30 with Bash, then reply DONE.' } },
  { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: SID, timestamp: at(2), message: { role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 30' } }] } },
  { type: 'user', uuid: 'r1', parentUuid: 'a1', sessionId: SID, timestamp: at(3), toolUseResult: '[Tool call interrupted: the session ended before this call\'s result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]', toolDenialKind: 'interrupted', toolCallEnded: 'end_unknown', sourceToolAssistantUUID: 'a1',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: '[Tool call interrupted: the session ended before this call\'s result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]' }] } },
  { type: 'assistant', uuid: 's1', parentUuid: 'r1', sessionId: SID, timestamp: at(4), message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
  { type: 'user', uuid: 'u2', parentUuid: 's1', sessionId: SID, timestamp: at(5), promptSource: 'sdk', message: { role: 'user', content: 'Reply with the single word OK.' } },
  { type: 'assistant', uuid: 'a2', parentUuid: 'u2', sessionId: SID, timestamp: at(6), message: { role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'OK' }] } },
];

test('the resume\'s interrupted-call line is not the title, not the first prompt and not a user turn', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-929-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(file, LINES.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const row = reader.readSessionFile(file, 'proj', dir);
  assert.equal(row.firstPrompt, 'Run sleep 30 with Bash, then reply DONE.');
  assert.equal(row.summary, 'Run sleep 30 with Bash, then reply DONE.');
  assert.equal(row.userMessageCount, 2, 'the two prompts, not the interrupted call\'s result');
  assert.equal(reader.isUsersPrompt(LINES[2]), false);
  assert.equal(reader.isToolResultOnly(LINES[2].message.content), true);
});

test('reopened in Claude (GUI), it is the interrupted call\'s result, never a line of the user\'s', () => {
  const entries = protocol.conversationEntries(LINES);
  const r1 = entries.find((e) => e.uuid === 'r1');
  assert.ok(r1, 'kept, so the call shows its unknown outcome');
  assert.ok(!r1.prompt, 'not drawn as the user\'s prompt');
  assert.equal(r1.message.content[0].type, 'tool_result');
  assert.deepEqual(entries.filter((e) => e.prompt).map((e) => e.uuid), ['u1', 'u2']);
});

// #987 — the second line of the resume. It is no reply of the model's, so the conversation view must not draw it.
test('reopened in Claude (GUI), "No response requested." is not drawn as an answer', () => {
  const entries = protocol.conversationEntries(LINES);
  assert.deepEqual(entries.map((e) => e.uuid), ['u1', 'a1', 'r1', 'u2', 'a2']);
});

test('should a CLI version stream the line, the live view leaves it out as well', () => {
  const decoder = protocol.createDecoder();
  const drawn = LINES.filter((l) => l.type === 'assistant').flatMap((l) => decoder.decode(l)).filter((o) => o.op === 'append').map((o) => o.entry.uuid);
  assert.deepEqual(drawn, ['a1', 'a2']);
});

test('only that line is left out: other CLI lines and a real answer with the same words stay', () => {
  const said = (uuid, model, content, more = {}) => ({ type: 'assistant', uuid, sessionId: SID, timestamp: at(7), ...more, message: { role: 'assistant', model, content } });
  const text = (t) => [{ type: 'text', text: t }];
  const lines = [
    said('real', 'claude-haiku-4-5', text('No response requested.')),
    said('command', '<synthetic>', text('Context Usage')),
    said('failed', '<synthetic>', text('API Error: overloaded'), { isApiErrorMessage: true }),
    said('longer', '<synthetic>', text('No response requested. Next.')),
    { type: 'system', subtype: 'local_command', uuid: 'local', timestamp: at(8), content: '<local-command-stdout>No response requested.</local-command-stdout>' },
  ];
  assert.deepEqual(protocol.conversationEntries(lines).map((e) => e.uuid), ['real', 'command', 'failed', 'longer', 'local']);
});

test('the history viewer shows the whole file, so it keeps the line', () => {
  const out = view.normalizeTranscriptEntries(LINES);
  assert.equal(out.length, LINES.length);
  assert.equal(out[3].message.content[0].text, 'No response requested.');
});
