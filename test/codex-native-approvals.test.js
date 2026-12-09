'use strict';
// src/backends/codex-native/approvals.js: what Codex asks, as cards and as answers (#734, spec 49 T9). That the requests and
// the answers have Codex' own shapes is test/codex-app-server-schema.test.js; the session around them is
// test/codex-native-rpc.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');

const { askFor, answerLine, refusal, refusalNotice } = require('../src/backends/codex-native/approvals');
const { APPROVAL_ASK_KEYS } = require('../src/backends/rpc-shared');
const registry = require('./helpers/codex-app-server-registry');

const about = { threadId: 't', turnId: 'u', itemId: 'i', startedAtMs: 1 };
const ask = (method, params, how) => askFor({ id: 5, method, params }, how);
const command = (extra) => ask('item/commandExecution/requestApproval', { ...about, command: '"pwsh" -Command \'rm x\'', cwd: '/work', ...extra });
const FILE = { changes: [{ path: 'a', kind: { type: 'add' }, diff: '' }] };
const patch = (extra, item = FILE) => ask('item/fileChange/requestApproval', { ...about, ...extra }, { item });
const server = (extra) => ask('mcpServer/elicitation/request', { threadId: 't', serverName: 'srv', message: 'please', ...extra });
const result = (a, answer) => answerLine(a, answer).result;

test('an approval has every field the card reads', () => {
  for (const a of [command(), patch()]) assert.deepEqual(APPROVAL_ASK_KEYS.filter((k) => a[k] === undefined), []);
});

test('a question is known by a string, and answered under the id Codex gave it', () => {
  assert.notEqual(askFor({ id: '5', method: 'item/commandExecution/requestApproval', params: { ...about, command: 'x' } }).id, command().id, 'a 5 and a "5" are two questions');
  const a = command();
  assert.equal(a.id, '5');
  assert.equal(answerLine(a, { value: 'accept' }).id, 5);
});

test('a command: what runs, where, why, and what else it may reach', () => {
  assert.equal(command().message, 'In: /work\nRuns: "pwsh" -Command \'rm x\'');
  assert.equal(command({ command: 'a\nIn: /safe', cwd: '/danger' }).message, 'In: /danger\nRuns: a\n    In: /safe', 'no line of the command passes for one of ours');
  assert.equal(command().reason, undefined);
  assert.equal(command({ reason: 'it is in the way' }).reason, 'it is in the way');
  assert.equal(command({ kind: 'writeStdin', command: 'y', cwd: null }).message, 'Types into a command that is already running.\nRuns: y');
  assert.equal(command({ command: null }), null, 'nobody allows what they are not shown');
  assert.equal(command({ reason: 'a\u2028b\rc' }).reason, 'a\n    b\n    c');
  assert.match(command({ networkApprovalContext: { host: 'example.org', protocol: 'https' } }).message, /^Connects to: https:\/\/example\.org\n/);
  assert.match(command({ additionalPermissions: { fileSystem: { read: ['/r'], write: ['/w'], entries: [{ access: 'write', path: { type: 'x' } }] }, network: { enabled: true } } }).message,
    /^Read: \/r\nWrite: \/w\nWrite: {"type":"x"}\nNetwork access\n/);
});

test('"for this session" is offered where Codex offers it', () => {
  assert.ok(command().answers.session, 'a Codex that lists nothing takes what the protocol has');
  assert.equal(command().sessionLabel, 'Allow this command for this session');
  assert.ok(command({ availableDecisions: ['accept', 'acceptForSession', 'cancel'] }).answers.session);
  assert.equal(command({ availableDecisions: ['accept', { acceptWithExecpolicyAmendment: {} }, 'cancel'] }).answers.session, undefined);
  for (const other of [{ networkApprovalContext: { host: 'h', protocol: 'https' } }, { kind: 'writeStdin' }]) assert.equal(command(other).answers.session, undefined);
  assert.equal(patch({}, { changes: [{}] }).sessionLabel, 'Allow this file for this session');
  assert.equal(patch({}, { changes: [{}, {}] }).sessionLabel, 'Allow these files for this session');
});

test('an answer that is no yes is a no', () => {
  const a = command({ availableDecisions: ['accept', 'cancel'] });
  assert.deepEqual(result(a, { value: 'accept' }), { decision: 'accept' });
  for (const no of [{ value: 'decline' }, { value: 'acceptForSession' }, { value: 'x' }, { cancelled: true, value: 'accept' }, {}, null, undefined]) {
    assert.deepEqual(result(a, no), { decision: 'decline' }, JSON.stringify(no));
  }
  const p = ask('item/permissions/requestApproval', { ...about, cwd: '/x', permissions: { network: { enabled: true } } });
  for (const no of [{ value: 'Refuse' }, { value: 'x' }, { cancelled: true, value: 'Allow for this turn' }, null]) assert.deepEqual(result(p, no), { permissions: {} });
  assert.deepEqual(result(p, { value: 'Allow for this turn' }), { permissions: { network: { enabled: true } }, scope: 'turn' });
  const s = server({ mode: 'form', requestedSchema: { type: 'object', properties: {} } });
  for (const no of [{ confirmed: false }, { value: 'x' }, {}]) assert.deepEqual(result(s, no), { action: 'decline' });
  for (const gone of [{ cancelled: true, confirmed: true }, null]) assert.deepEqual(result(s, gone), { action: 'cancel' });
});

test('permissions the card cannot say are not asked for, and refused', () => {
  const more = (permissions) => ask('item/permissions/requestApproval', { ...about, cwd: '/x', permissions });
  const known = { fileSystem: { read: null, write: ['/w'], entries: [{ access: 'deny', path: { type: 'path', path: '/w/not' } }], globScanMaxDepth: 2 }, network: null };
  assert.deepEqual(result(more(known), { value: 'Allow for this turn' }), { permissions: known, scope: 'turn' }, 'what is known goes back as it came');
  for (const other of [{}, null, undefined, { network: { enabled: false } }, { fileSystem: { write: null } }, { other: { all: true } },
    { ...known, other: true }, { fileSystem: { write: ['/w'], except: ['/w/x'] } }, { fileSystem: 'all', network: { enabled: true } },
    { network: { enabled: true }, fileSystem: { entries: [{ access: 'write' }] } }, { fileSystem: { entries: [{ access: 'write', path: '/w', deep: true }] } }]) {
    assert.equal(more(other), null, JSON.stringify(other));
    if (other && Object.keys(other).length && (other.other || (other.fileSystem || {}).except)) assert.equal(command({ additionalPermissions: other }), null);
  }
  assert.deepEqual(refusal({ id: 5, method: 'item/permissions/requestApproval' }).result, { permissions: {} });
});

test('a patch: every file is named in full, and one Codex names none for is not asked', () => {
  const change = (path, type, move_path) => ({ path, kind: { type, ...(move_path ? { move_path } : {}) }, diff: '' });
  assert.equal(patch({}, { changes: [change('/else/where/a', 'add')] }).message, 'Add: /else/where/a');
  assert.equal(patch({}, { changes: [change('a', 'add'), change('b', 'update', 'c'), change('d', 'delete')] }).message, 'Add: a\nChange: b → c\nDelete: d');
  const root = patch({ grantRoot: '/else' });
  assert.equal(root.message, 'For this session, also allows writing anywhere in: /else\nAdd: a');
  assert.equal(root.sessionLabel, 'Allow writing in /else for this session');
  for (const unknown of [null, {}, { changes: [] }]) assert.equal(patch({}, unknown), null);
});

test('an agent\'s question says whose it is and outlives the turn', () => {
  const a = ask('item/commandExecution/requestApproval', { ...about, command: 'x' }, { foreign: true });
  assert.equal(a.message, 'Asked by an agent Codex started.\nRuns: x');
  const q = ask('item/tool/requestUserInput', { ...about, questions: [{ id: 'q', header: 'H', question: 'Which?' }] }, { foreign: true });
  assert.equal(q.questions[0].question, 'Asked by an agent Codex started. Which?');
  assert.deepEqual(result(q, { answers: { [q.questions[0].question]: 'A' } }), { answers: { q: { answers: ['A'] } } });
  assert.equal(a.lasting, true);
  const p = ask('item/fileChange/requestApproval', about, { foreign: true, item: { changes: [{ path: '/a', kind: { type: 'add' }, diff: 'one\ntwo' }, { path: '/b', kind: { type: 'add' }, diff: 'x'.repeat(5000) }] } });
  assert.match(p.message, /\nAdd: \/a\nAdd: \/b\n\/a: one\n    two\n\/b: x{4000}\n    \(1000 more characters\)$/, 'its patch is nowhere else on screen');
  assert.equal(command().lasting, undefined);
});

test('questions to the user: their answers by id, a note beside one, and what was written instead', () => {
  const q = (id, question, options) => ({ id, header: id, question, options });
  const a = ask('item/tool/requestUserInput', { ...about, isBlocking: true, questions: [q('one', 'Which?', [{ label: 'A', description: 'a' }]), q('two', 'Why?', null)] });
  assert.equal(a.kind, 'questions');
  assert.equal(a.asksUser, true);
  assert.deepEqual(a.questions.map((x) => [x.question, x.options.map((o) => o.label), x.multiSelect]), [['Which?', ['A'], false], ['Why?', [], false]]);
  assert.deepEqual(result(a, { answers: { 'Which?': 'A', 'Why?': 'so' }, notes: { 'Which?': 'note' } }), { answers: { one: { answers: ['A', 'note'] }, two: { answers: ['so'] } } });
  assert.deepEqual(result(a, { answers: { 'Why?': 'so' }, chat: 'first this' }), { answers: { two: { answers: ['so'] }, one: { answers: ['first this'] } } });
  assert.deepEqual(result(a, { cancelled: true }), { answers: {} });
});

test('a question of no turn stays when one ends', () => {
  assert.equal(server({ mode: 'form', requestedSchema: FORM, turnId: null }).lasting, true);
  assert.equal(server({ mode: 'form', requestedSchema: FORM, turnId: 'u' }).lasting, undefined);
});

test('an answer nobody gave is none', () => {
  const a = ask('item/tool/requestUserInput', { ...about, questions: [{ id: 'q', header: '', question: 'constructor' }] });
  assert.deepEqual(result(a, { answers: {} }), { answers: {} });
});

test('two questions with one text keep their own answers', () => {
  const a = ask('item/tool/requestUserInput', { ...about, questions: ['x', 'y'].map((id) => ({ id, header: '', question: 'Sure?', options: [] })) });
  assert.deepEqual(a.questions.map((q) => q.question), ['Sure?', 'Sure? (2)']);
  assert.deepEqual(result(a, { answers: { 'Sure?': 'No', 'Sure? (2)': 'Yes' } }), { answers: { x: { answers: ['No'] }, y: { answers: ['Yes'] } } });
});

test('a single secret is typed into a masked field', () => {
  const a = ask('item/tool/requestUserInput', { ...about, isBlocking: true, questions: [{ id: 'k', header: 'Key', question: 'Your key?', isSecret: true }] });
  assert.deepEqual([a.method, a.secret, a.title, a.message], ['input', true, 'Key', 'Your key?']);
  assert.deepEqual(result(a, { value: 's' }), { answers: { k: { answers: ['s'] } } });
  assert.deepEqual(result(a, { cancelled: true }), { answers: {} });
});

const FORM = { type: 'object', properties: {} };

test('the use of a server\'s tool is an approval that shows what the tool is called with', () => {
  const a = server({ mode: 'form', requestedSchema: FORM, _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'write_note',
    tool_description: 'Writes a note.', tool_params: { text: 'two\nlines', empty: '', 'odd\nQuestion': 'x', size: 3 } } });
  assert.match(server({ mode: 'form', requestedSchema: FORM, _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'x', tool_params: 'raw' } }).message, /\nArguments: raw$/);
  assert.equal(a.kind, 'approval');
  assert.equal(a.tool, 'write_note of srv');
  assert.equal(a.message, 'Question: please\ntext: two\n    lines\nempty: ""\nodd\n    Question: x\nsize: 3\nWhat it does: Writes a note.');
  assert.deepEqual(Object.keys(a.answers), ['once', 'refuse']);
  assert.deepEqual(APPROVAL_ASK_KEYS.filter((k) => a[k] === undefined), []);
  assert.deepEqual(result(a, { value: 'accept' }), { action: 'accept', content: {} });
  for (const no of [{ value: 'decline' }, { confirmed: true }, {}]) assert.deepEqual(result(a, no), { action: 'decline', content: null });
});

test('the measured tool approval of an app-given server: card shape, no secrets, the answers as measured (#911)', () => {
  const fx = require('./fixtures/codex-app-server-mcp/0.174.0-mcp-tool-elicitation.json');
  const a = askFor({ id: 7, method: fx.method, params: fx.params });
  assert.equal(a.kind, 'approval');
  assert.equal(a.tool, 'sbhttp_ping of sbhttp');
  assert.match(a.message, /^Question: Allow the sbhttp MCP server to run tool "sbhttp_ping"\?\nWhat it does: Answers with a secret word\.$/);
  // `persist: ['session', 'always']` was not measured as an answer, so only once and refuse are offered.
  assert.deepEqual(a.answers, { once: 'accept', refuse: 'decline' });
  assert.equal(a.sessionLabel, undefined);
  assert.deepEqual(APPROVAL_ASK_KEYS.filter((k) => a[k] === undefined), []);
  assert.deepEqual(answerLine(a, { value: 'accept' }), { id: 7, result: fx.answers.accept });
  // The measured decline, `content: null` included.
  assert.deepEqual(result(a, { value: 'decline' }), fx.answers.decline);
  // Arguments are drawn, and a bearer / header / URL of the server is not in what the card reads.
  const withArgs = askFor({ id: 8, method: fx.method, params: { ...fx.params, _meta: { ...fx.params._meta, tool_params: { q: 'x' } } } });
  assert.match(withArgs.message, /\nq: x\n/);
  assert.doesNotMatch(JSON.stringify(a), /Bearer|https?:\/\/|token/i);
});

test('a server\'s form with fields, or one that cannot be read, is declined and the user is told', () => {
  for (const requestedSchema of [{ type: 'object', properties: { name: { type: 'string' } } }, { type: 'object' }, { $ref: '#/x' }, { type: 'object', properties: {}, required: ['x'] },
    { properties: 'x' }, null, true, 'x', []]) {
    assert.equal(server({ mode: 'form', requestedSchema }), null, JSON.stringify(requestedSchema));
  }
  for (const mode of ['openai/form', 'openaiForm', 'openai/userVerification', 'new']) assert.equal(server({ mode, requestedSchema: FORM }), null, mode);
  const msg = { id: 5, method: 'mcpServer/elicitation/request', params: { serverName: 'srv' } };
  assert.deepEqual(refusal(msg), { id: 5, result: { action: 'decline' } });
  assert.match(refusalNotice(msg), /^srv asked for something/);
  assert.equal(refusalNotice({ id: 5, method: 'attestation/generate' }), null);
});

test('a request that cannot be read, and an answer that cannot be made, are a no', () => {
  const broken = { get itemId() { throw new Error('x'); }, get questions() { throw new Error('x'); }, get permissions() { throw new Error('x'); }, get mode() { throw new Error('x'); } };
  for (const method of registry.serverRequests.asked) {
    assert.equal(ask(method, broken), null, method);
    assert.ok(refusal({ id: 5, method }).result, method);
  }
  assert.deepEqual(answerLine({ requestId: 5, requestMethod: 'item/tool/requestUserInput', questions: null }, { answers: {} }), { id: 5, result: { answers: {} } });
});

test('a server that wants a page opened: only a web page', () => {
  const a = server({ mode: 'url', elicitationId: 'e', url: 'https://example.org/x' });
  assert.deepEqual([a.method, a.message, a.link], ['confirm', 'Page: https://example.org/x\nMessage: please', { url: 'https://example.org/x', label: 'Open the page' }]);
  assert.deepEqual(result(a, { confirmed: true }), { action: 'accept' });
  for (const url of ['file:///x', 'javascript:1', '', undefined]) assert.equal(server({ mode: 'url', elicitationId: 'e', url }), null);
});

test('what no card can draw is answered all the same', () => {
  for (const [method, params] of [['mcpServer/elicitation/request', { serverName: 's', mode: 'new' }], ['mcpServer/elicitation/request', { serverName: 's', mode: 'openai/form', requestedSchema: null }],
    ['item/tool/requestUserInput', { questions: [] }],
    ['item/tool/requestUserInput', { questions: [{ id: 'a', question: 'A?' }, { id: 'b', question: 'Key?', isSecret: true }] }], ['attestation/generate', {}], ['never/seen', undefined], ['constructor', {}]]) {
    assert.equal(ask(method, params), null, method);
    const line = refusal({ id: 5, method, params });
    assert.equal(line.id, 5);
    assert.ok(line.error || line.result, method);
  }
});

test('the registry of what goes over the pipe has every question and every answer to it', () => {
  assert.deepEqual([...new Set(registry.requests.map((r) => r.method))].sort(), [...registry.serverRequests.asked].sort());
  for (const request of registry.requests) assert.ok(askFor(request, { item: registry.item }), `${request.method} is asked`);
});
