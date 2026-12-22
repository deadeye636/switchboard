'use strict';
// src/backends/codex-native/items.js: a Codex item as conversation entries (#734, spec 49 T8). The shapes are the ones
// `scripts/measure-codex-app-server.js items` printed, with invented values.
const test = require('node:test');
const assert = require('node:assert/strict');

const { entriesOf, callOf, resultOf, entryKey, assistantTextOf } = require('../src/backends/codex-native/items');
const { createInstance } = require('../src/backends/codex-native/rpc-protocol');
const { NEEDED } = require('../scripts/extract-codex-app-server-schema');

const TIMES = { startedAtMs: Date.UTC(2026, 0, 1, 10), completedAtMs: Date.UTC(2026, 0, 1, 11) };
const START = '2026-01-01T10:00:00.000Z';
const END = '2026-01-01T11:00:00.000Z';
const command = (extra) => ({
  type: 'commandExecution', id: 'c1', command: '"C:\\x\\pwsh.exe" -Command \'echo hi\'', cwd: 'x', source: 'agent',
  commandActions: [{ type: 'unknown', command: 'echo hi' }], status: 'completed', aggregatedOutput: 'hi\r\n', exitCode: 0, ...extra,
});
const patch = (changes, status = 'completed') => ({ type: 'fileChange', id: 'f1', changes, status });
const ITEMS = [
  { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'do it', text_elements: [] }] },
  { type: 'reasoning', id: 'r1', summary: ['first', 'second'], content: ['raw'] },
  command(),
  patch([{ path: 'a.txt', kind: { type: 'add' }, diff: 'one\ntwo\n' }]),
  { type: 'mcpToolCall', id: 'm1', server: 'srv', tool: 'look', arguments: { q: 1 }, status: 'completed', result: { content: [{ type: 'text', text: 'found' }] } },
  { type: 'webSearch', id: 'w1', query: 'q' },
  { type: 'subAgentActivity', id: 's1', kind: 'started', agentThreadId: 't2', agentPath: '/root/helper', model: 'gpt-6-luna', reasoningEffort: 'low' },
  { type: 'imageGeneration', id: 'g1', status: 'completed', revisedPrompt: 'a red dot', result: 'iVBORw0KGgoAAAA', savedPath: '/pictures/dot.png' },
  { type: 'plan', id: 'p1', text: 'the plan' },
  { type: 'contextCompaction', id: 'x1' },
  { type: 'agentMessage', id: 'a1', text: 'done', phase: 'final_answer' },
];
const of = (item) => entriesOf(item, TIMES);
const inputOf = (item) => callOf(item).message.content.map((b) => [b.name, b.input]);
const resultText = (item) => resultOf(item).message.content[0];

test('every kind of item the backend counts on is drawn', () => {
  for (const type of NEEDED.values.ThreadItem) {
    const item = type === 'fileChange' ? ITEMS[3] : ITEMS.find((i) => i.type === type);
    assert.ok(item, `${type} has an example here`);
    assert.ok(of(item).length, `${type} is drawn`);
  }
});

test('an item listed afterwards is drawn as it was live', () => {
  const { createDecoder, responseOf, bootstrap } = createInstance({ init: {}, link: { write: () => true, request: async (b) => { b('open'); return { success: true, data: {} }; } } });
  return bootstrap().then(() => {
    responseOf({ id: 'open', result: { thread: { id: 't' } } });
    const d = createDecoder();
    const live = [];
    const hear = (method, item) => {
      for (const op of d.decode({ method, params: { threadId: 't', turnId: 'n', item, ...TIMES } })) if (op.op === 'append') live.push(op.entry);
    };
    for (const item of ITEMS) {
      hear('item/started', { ...item, status: item.status && 'inProgress', aggregatedOutput: null, exitCode: null, result: null });
      hear('item/completed', item);
    }
    assert.deepEqual(live, ITEMS.flatMap(of));
  });
});

test('an entry has the item\'s time and a key of its own', () => {
  const [call, result] = of(command());
  assert.deepEqual([call.timestamp, result.timestamp], [START, END]);
  const keys = ITEMS.flatMap(of).map(entryKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every(Boolean));
  assert.equal(entriesOf({ ...command(), ...TIMES })[1].timestamp, END, 'a newer Codex writes the times into the item');
  assert.ok(!('timestamp' in entriesOf(command())[0]), 'no time is invented');
});

test('what was said: only the agent\'s text is its text', () => {
  assert.deepEqual(ITEMS.flatMap(of).map(assistantTextOf).filter(Boolean), ['the plan', 'done']);
  assert.equal(assistantTextOf(null), null);
  assert.equal(assistantTextOf({ ...of(ITEMS.at(-1))[0], _failed: true }), null);
});

test('the user\'s line with a picture, a skill and a mention', () => {
  const [entry] = of({ type: 'userMessage', id: 'u', content: [
    { type: 'text', text: 'look' }, { type: 'image', url: 'data:image/png;base64,QUJD' }, { type: 'image', url: 'https://example.org/x.png' },
    { type: 'localImage', path: '/somewhere/x.png' }, { type: 'skill', name: 'fix', path: '/s' }, { type: 'mention', name: 'a.js', path: '/a.js' }, { type: 'odd' }] });
  assert.equal(entry.prompt, true);
  assert.deepEqual(entry.message.content.map((b) => b.text || b.source), ['look', { media_type: 'image/png', data: 'QUJD' }, '[Image]', '[Image]', '$fix', '@a.js']);
  assert.deepEqual(of({ type: 'userMessage', id: 'u', content: [] }), []);
});

test('a picture Codex lists as a reference is a placeholder, and the rest of the prompt stays (#928)', () => {
  const imageRef = { turnId: 't', itemId: 'u', index: 1, width: 1, height: 1, sourceKey: null };
  const [entry] = of({ type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'look' }, { type: 'image', imageRef, detail: null }] });
  assert.deepEqual(entry.message.content, [{ type: 'text', text: 'look' }, { type: 'text', text: '[Image]' }]);
});

test('an agent Codex started is a line when it starts and one when it ends (#932)', () => {
  const line = (extra) => { const [e, more] = of({ type: 'subAgentActivity', id: 's', agentPath: '/root/helper', model: null, reasoningEffort: null, ...extra }); assert.equal(more, undefined); return [e.type, e.label, e.detail]; };
  assert.deepEqual(line({ kind: 'started', model: 'gpt-6-luna', reasoningEffort: 'low' }), ['transcript-meta', 'Agent helper started', 'gpt-6-luna, low']);
  assert.deepEqual(line({ kind: 'completed' }), ['transcript-meta', 'Agent helper finished', '']);
  assert.equal(line({ kind: 'interrupted', agentPath: '/root/helper/inner' })[1], 'Agent helper/inner was interrupted');
  assert.equal(line({ kind: 'interacted' })[1], 'Agent helper got a message');
  assert.equal(line({ kind: 'somethingNew' })[1], 'Agent helper somethingNew', 'a kind of a newer Codex is said, not dropped');
  assert.equal(callOf({ type: 'subAgentActivity', id: 's', kind: 'started' }), null, 'it is no call that runs');
});

test('a generated picture: its file as a card, the picture, or what went wrong (#932)', () => {
  const picture = (extra) => { const [call, result] = of({ type: 'imageGeneration', id: 'g', status: 'completed', ...extra }); return { call: call.message.content[0], ...result.message.content[0] }; };
  const png = 'iVBORw0KGgoAAAA';
  const whole = picture({ revisedPrompt: 'a red dot', result: png, savedPath: 'C:\\pictures\\dot.png' });
  assert.deepEqual([whole.call.name, whole.call.input], ['ImageGeneration', { prompt: 'a red dot' }]);
  assert.deepEqual(whole.content, [{ type: 'document', path: 'C:\\pictures\\dot.png', kind: 'image', name: 'dot.png', pages: 1 }, { type: 'image', source: { media_type: 'image/png', data: png } }]);
  assert.equal(whole.is_error, false);
  assert.deepEqual(picture({ fileId: 'f', savedPath: '/p/dot.webp' }).content.map((b) => b.type), ['document']);
  assert.deepEqual(picture({ result: `data:image/jpeg;base64,/9j/4AAQ` }).content, [{ type: 'image', source: { media_type: 'image/jpeg', data: '/9j/4AAQ' } }]);
  // No file this app can show, no bytes it knows, a reference: a placeholder, never nothing.
  for (const extra of [{ fileId: 'f' }, { result: '' }, { result: 'AAAA', savedPath: '/p/run.exe' }, { imageRef: { index: 0 } }]) assert.deepEqual(picture(extra).content, [{ type: 'text', text: '[Image]' }]);
  // Still being made, in whatever word the service has for it: nothing yet, or the finished one would be skipped as known.
  for (const status of ['in_progress', 'generating', 'inProgress', '']) assert.deepEqual(of({ type: 'imageGeneration', id: 'g', status, result: '' }), [], status);
  assert.equal(picture({ status: 'generating', savedPath: '/p/dot.png' }).content[0].type, 'document', 'an outcome counts, whatever the word');
  const limit = picture({ status: 'failed', result: '', failure: { type: 'usageLimitExceeded', limitId: 'x' } });
  assert.deepEqual([limit.content[0].text, limit.is_error], ['No picture was generated: the usage limit is reached.', true]);
  assert.equal(picture({ status: 'failed', result: '' }).content[0].text, 'No picture was generated.');
});

test('a web call says whether it searched, opened a page or looked in one (#932)', () => {
  const web = (query, action) => { const { name, input } = of({ type: 'webSearch', id: 'w', query, action })[0].message.content[0]; return [name, input]; };
  assert.deepEqual(web('codex', { type: 'search', query: 'codex', queries: ['codex'] }), ['WebSearch', { query: 'codex' }]);
  assert.deepEqual(web('https://example.org/x', { type: 'openPage', url: 'https://example.org/x' }), ['WebFetch', { url: 'https://example.org/x' }]);
  assert.deepEqual(web("'abc' in https://example.org/x", { type: 'findInPage', url: 'https://example.org/x', pattern: 'abc' }), ['WebFetch', { url: 'https://example.org/x', pattern: 'abc' }]);
  assert.deepEqual(web('q', { type: 'openPage', url: null }), ['WebSearch', { query: 'q' }]);
  assert.deepEqual(web('q', null), ['WebSearch', { query: 'q' }]);
});

test('a command: what was asked for, its output, and an exit that is not 0', () => {
  assert.deepEqual(inputOf(command()), [['Bash', { command: 'echo hi' }]]);
  assert.deepEqual(inputOf(command({ commandActions: [{ type: 'read', command: 'cat a' }, { type: 'unknown', command: 'wc' }] })), [['Bash', { command: 'echo hi' }]],
    'several parts do not add up to the line, so it is the line without its shell');
  const line = (text) => inputOf(command({ command: text, commandActions: [{ type: 'read', command: 'cat f' }] }))[0][1].command;
  assert.equal(line("/bin/bash -lc 'cd other && cat f'"), 'cd other && cat f', 'a reading of the line may leave part of it out');
  assert.equal(line("python -c 'print(1)'"), "python -c 'print(1)'", 'only a shell is left out');
  assert.equal(line('/bin/bash -lc "it\'s"'), '/bin/bash -lc "it\'s"', 'a line that is not read stays as it is');
  assert.equal(resultText(command()).content, 'hi');
  assert.equal(resultText(command()).is_error, false);
  const failed = resultText(command({ status: 'failed', exitCode: 3 }));
  assert.deepEqual([failed.content, failed.is_error], ['hi\n[exit 3]', true]);
  assert.equal(resultText(command({ status: 'failed', exitCode: 3, aggregatedOutput: null })).content, '[exit 3]');
  const declined = resultText(command({ status: 'declined', aggregatedOutput: null, exitCode: null }));
  assert.deepEqual([declined.content, declined.is_error], ['Declined.', true]);
});

test('a patch: one block per file, each with a result', () => {
  const item = patch([
    { path: 'a', kind: { type: 'add' }, diff: 'one\n' },
    { path: 'b', kind: { type: 'update', move_path: null }, diff: '@@ -1,2 +1,2 @@\n one\n-two\n+three\n@@ -9 +9,2 @@\n-x\n+y\n+z\n\\ No newline at end of file\n' },
    { path: 'sub/c', kind: { type: 'update', move_path: 'sub/d' }, diff: '@@ -1 +1 @@\n-one\n+zero\n\n\nMoved to: sub/d' },
    { path: 'g', kind: { type: 'update', move_path: 'h' }, diff: '\n\nMoved to: h' },
    { path: 'e', kind: { type: 'delete' }, diff: 'gone\n' },
  ]);
  assert.deepEqual(inputOf(item), [
    ['Write', { file_path: 'a', content: 'one\n' }],
    ['Edit', { file_path: 'b', old_string: 'one\ntwo\n…\nx', new_string: 'one\nthree\n…\ny\nz' }],
    ['Edit', { file_path: 'sub/d (was c)', old_string: 'one', new_string: 'zero' }],
    ['Edit', { file_path: 'h (was g)' }],
    ['Delete', { file_path: 'e' }],
  ]);
  assert.deepEqual(callOf(item).message.content.map((b) => b.id), ['f1', 'f1#1', 'f1#2', 'f1#3', 'f1#4']);
  assert.deepEqual(resultOf(item).message.content.map((b) => b.tool_use_id), ['f1', 'f1#1', 'f1#2', 'f1#3', 'f1#4']);
  assert.equal(resultText(patch([{ path: 'a', kind: { type: 'add' }, diff: '' }], 'failed')).is_error, true);
  assert.equal(resultText(patch([{ path: 'a', kind: { type: 'add' }, diff: '' }], 'declined')).content, 'Declined.');
  assert.deepEqual(of(patch([])), []);
});

test('a tool of a server: its arguments whatever they are, its result, its error', () => {
  const call = (extra) => ({ type: 'mcpToolCall', id: 'm', server: 's', tool: 't', arguments: {}, status: 'completed', ...extra });
  assert.deepEqual(inputOf(call({ arguments: [1] })), [['mcp__s__t', { arguments: [1] }]]);
  assert.deepEqual(inputOf(call({ arguments: null })), [['mcp__s__t', {}]]);
  assert.deepEqual(resultText(call({ result: { content: [{ type: 'text', text: 'x' }, { type: 'image', data: 'QQ', mimeType: 'image/png' }, { type: 'odd' }] } })).content,
    [{ type: 'text', text: 'x' }, { type: 'image', source: { media_type: 'image/png', data: 'QQ' } }]);
  assert.equal(resultText(call({ result: { content: [], structuredContent: { a: 1 } } })).content, '{\n  "a": 1\n}');
  const failed = resultText(call({ status: 'failed', error: { message: 'no' } }));
  assert.deepEqual([failed.content, failed.is_error], ['no', true]);
  // Measured: a declined call ends with Codex' own sentence, which is left alone.
  assert.equal(resultText(call({ status: 'failed', error: { message: 'user rejected MCP tool call' } })).content, 'user rejected MCP tool call');
});

test('a tool of a server under approval mode never: Codex\' sentence stays and the app says why (#911)', () => {
  const never = { type: 'mcpToolCall', id: 'm', server: 's', tool: 't', arguments: {}, status: 'failed', error: { message: 'MCP tool call requires approval, but approval policy is never' } };
  const r = resultText(never);
  assert.equal(r.is_error, true);
  assert.match(r.content, /^MCP tool call requires approval, but approval policy is never\n/);
  assert.match(r.content, /Approval is "never"[^]*app's own servers included[^]*Approval set to "on-request"/);
});

test('a call that is still running is a call without a result', () => {
  assert.deepEqual(of(command({ status: 'inProgress', aggregatedOutput: null, exitCode: null })), [callOf(command(), TIMES)]);
});

test('an item the view has nothing for, and one that is not one, are drawn as nothing', () => {
  for (const item of [null, {}, { type: 'sleep', id: 's', durationMs: 1 }, { type: 'neverSeen', id: 'n' }, { type: 'agentMessage', id: 'a', text: '' },
    { type: 'reasoning', id: 'r', summary: [], content: [] }]) assert.deepEqual(entriesOf(item), []);
});
