'use strict';
// #507 T2: Claude's `readTurnDigest` — its transcript as neutral messages, from one bounded tail read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fileStore = require('../src/backends/file-store');
const backends = require('../src/backends');
const claude = require('../src/backends/claude');
const { buildTurnView } = require('../src/session/turn-view');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-digest-'));
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

let n = 0;
function write(lines) {
  const file = path.join(dir, `t${n++}.jsonl`);
  fs.writeFileSync(file, lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return file;
}
const user = (content, extra) => ({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content }, ...extra });
const assistant = (content, extra) => ({ type: 'assistant', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content }, ...extra });

test('a small transcript is answered whole, not partial, as neutral messages', async () => {
  const file = write([
    user('fix the bug'),
    assistant([{ type: 'thinking', thinking: 'SECRET-REASONING' }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Read', input: {} }]),
    user([{ type: 'tool_result', tool_use_id: 't1', content: 'SECRET-TOOL-OUTPUT' }]),
    assistant([{ type: 'text', text: 'Done.' }]),
  ]);
  const res = await claude.readTurnDigest({ filePath: file }, {});
  assert.equal(res.partial, false);
  assert.deepEqual(res.messages.map(m => [m.role, m.text]), [['user', 'fix the bug'], ['assistant', 'Looking.'], ['assistant', 'Done.']]);
  assert.deepEqual(res.messages[1].tools, ['Read']);
  assert.equal(res.messages[0].at, '2026-01-01T00:00:00Z');
  const all = JSON.stringify(res);
  assert.ok(!all.includes('SECRET-REASONING') && !all.includes('SECRET-TOOL-OUTPUT'), 'thinking and tool results never reach text');
});

test('sidechain, meta and task-notification lines are not the conversation', async () => {
  const file = write([
    user('kept'),
    user('sidechain words', { isSidechain: true }),
    user('meta words', { isMeta: true }),
    user('<task-notification><task-id>x</task-id></task-notification>'),
    assistant([{ type: 'text', text: 'reply' }]),
  ]);
  const res = await claude.readTurnDigest({ filePath: file }, {});
  assert.deepEqual(res.messages.map(m => m.text), ['kept', 'reply']);
});

test('a transcript larger than the window is partial, reads at most the cap, and starts on a whole line', async () => {
  const filler = 'x'.repeat(2000);
  const lines = [];
  for (let i = 0; i < 400; i++) lines.push(user(`q${i} ${filler}`), assistant([{ type: 'text', text: `a${i}` }]));
  const file = write(lines);
  assert.ok(fs.statSync(file).size > fileStore.MAX_TAIL_BYTES);
  const asked = [];
  const real = fileStore.readFileTailAsync;
  fileStore.readFileTailAsync = (f, bytes) => { asked.push(bytes); return real(f, bytes); };
  let res;
  try { res = await claude.readTurnDigest({ filePath: file }, {}); } finally { fileStore.readFileTailAsync = real; }
  assert.deepEqual(asked, [fileStore.MAX_TAIL_BYTES], 'one read, at the cap');
  assert.equal(res.partial, true);
  assert.ok(res.messages.length > 0);
  assert.equal(res.messages[res.messages.length - 1].text, 'a399');
  // The cut first line is dropped, so the oldest message is a whole one.
  assert.match(res.messages[0].text, /^(q\d+ x{2000}|a\d+)$/);
});

test('maxMessages keeps the newest and says older ones were left out', async () => {
  const file = write([user('one'), assistant([{ type: 'text', text: 'two' }]), user('three')]);
  const res = await claude.readTurnDigest({ filePath: file }, { maxMessages: 2 });
  assert.deepEqual(res.messages.map(m => m.text), ['two', 'three']);
  assert.equal(res.partial, true);
});

test('a missing file, no row and an aborted signal answer null', async () => {
  assert.equal(await claude.readTurnDigest({ filePath: path.join(dir, 'gone.jsonl') }, {}), null);
  assert.equal(await claude.readTurnDigest(null, {}), null);
  const ac = new AbortController();
  ac.abort();
  assert.equal(await claude.readTurnDigest({ filePath: write([user('x')]) }, { signal: ac.signal }), null);
});

test('a template on Claude and claude-native forward the hook', () => {
  assert.equal(backends.get('claude-native').readTurnDigest, claude.readTurnDigest);
});

// #951: a turn opens where the user wrote something, by the row's own rule.
test('a summary, a command\'s output and an interruption keep their text and open no turn', async () => {
  const file = write([
    user('first'),
    assistant([{ type: 'text', text: 'one' }]),
    user('This session is being continued', { isCompactSummary: true }),
    user('<local-command-stdout>done</local-command-stdout>'),
    user([{ type: 'text', text: '[Request interrupted by user]' }]),   // as the CLI writes it: no field names it
    user([{ type: 'text', text: '[Request interrupted by user for tool use]' }], { interruptedMessageId: 'm1' }),
    user('<bash-input>ls</bash-input>'),
    user('<bash-stdout>a.txt</bash-stdout><bash-stderr></bash-stderr>'),
    user([{ type: 'image', source: {} }]),
    user('second'),
  ]);
  const { messages } = await claude.readTurnDigest({ filePath: file }, {});
  const { turns } = buildTurnView(messages);
  assert.deepEqual(turns.map((t) => t.n), [1, 2, 3], 'the prompt, the `!` line the user typed, and the next prompt');
  assert.deepEqual(turns.map((t) => t.user), ['first', 'ls', 'second']);
  assert.match(turns[0].assistant, /being continued/, 'the text is not lost');
  assert.ok(!JSON.stringify(turns).includes('a.txt'), 'what a `!` command printed is tool output (#951)');
  const row = require('../src/backends/claude/session-reader').readSessionFile(file, 'f', '/work/<project>');
  assert.equal(row.userMessageCount, 4, 'the row counts the same three, and the picture, which has no text to open a turn with');
  assert.ok(!JSON.stringify(buildTurnView(messages, { roles: 'user' })).includes('interrupted'), 'not handed out as the user\'s words');
});

test('a `!` command is stored without its tags, and any other text about them stays as it is (#960)', async () => {
  const kept = ['<bash-input>cut', '<bash-input id="1">ls</bash-input>', '<bash-input></bash-input>', '<bash-input> </bash-input>', 'what does <bash-input>ls</bash-input> mean?',
    '<bash-input>ls</bash-input> is a tag', '<bash-input>a</bash-input> and <bash-input>b</bash-input>', 'ls</bash-input>'];
  const file = write([user('<bash-input>git log --oneline\n  | head</bash-input>\n'), ...kept.map((t) => user(t))]);
  const { messages } = await claude.readTurnDigest({ filePath: file }, {});
  assert.deepEqual(messages.map((m) => m.text), ['git log --oneline\n  | head', ...kept]);
  const row = require('../src/backends/claude/session-reader').readSessionFile(file, 'f', '/work/<project>');
  assert.deepEqual([row.userMessageCount, row.searchTurns.turns.length], [9, 9], 'the same turns as with the tags');
});

test('a prompt that carries shell lines: the commands and the words are kept, the caveat and the output are not', async () => {
  const text = (t) => ({ type: 'text', text: t });
  const shell = [text('<local-command-caveat>CAVEAT</local-command-caveat>'), text('<bash-input>git status</bash-input>'), text('<bash-stdout>PRINTED</bash-stdout><bash-stderr>FAILED</bash-stderr>')];
  const file = write([user([...shell, text('and now?')]), user(shell)]);
  const { messages } = await claude.readTurnDigest({ filePath: file }, {});
  assert.deepEqual(messages.map((m) => m.text), ['git status\n\nand now?', 'git status']);
});

test('the search text from before #951 is kept without what a `!` command printed, also where a message was cut', () => {
  const old = (...messages) => messages.map((m) => `${m.slice(0, 500)}\n`).join('');
  const out = (n) => `<bash-stdout>${'OUT '.repeat(n)}</bash-stdout><bash-stderr>${'ERR '.repeat(3)}</bash-stderr>`;
  const kept = claude.keepOldSearchText(old('first', '<bash-input>ls</bash-input>', out(3), 'second', out(400), 'third', out(119), 'fourth', out(114)));
  assert.equal(kept, 'first\n<bash-input>ls</bash-input>\n\nsecond\n\nthird\n\nfourth\n\n');
  assert.equal(claude.keepOldSearchText(old('one', out(400), 'two', out(3), 'three')), 'one\n\ntwo\n\nthree\n', 'a cut block ends with its message, not with the next one like it');
  assert.equal(claude.keepOldSearchText('words'), 'words');
  assert.equal(claude.keepOldSearchText('x\n<bash-stdout>cut'), 'x\n');
});

test('in a subagent\'s transcript the parent\'s prompt opens the turn', async () => {
  const file = write([
    user('look into the tests', { isSidechain: true, agentId: 'a1' }),
    assistant([{ type: 'text', text: 'found it' }], { isSidechain: true, agentId: 'a1' }),
  ]);
  const digest = (row) => claude.readTurnDigest({ filePath: file, ...row }, {});
  assert.deepEqual(buildTurnView((await digest({ parentSessionId: 'p' })).messages).turns.map((t) => [t.n, t.user, t.assistant]), [[1, 'look into the tests', 'found it']]);
  assert.deepEqual((await digest({})).messages, [], 'a sidechain line in a main transcript is not its conversation');
});
