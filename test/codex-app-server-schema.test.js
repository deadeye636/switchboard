'use strict';
// The native Codex backend against Codex' own description of app-server (#734, spec 49 "Regression coverage").
//
// Two layers, the same checks. The committed extracts (`test/fixtures/codex-app-server/`, one per version, written by
// `scripts/extract-codex-app-server-schema.js`) hold the oldest Codex the backend drives and the newest it was measured
// with. The live layer asks the Codex installed on this machine, which is how a new release is met here before a user
// meets it; without one, or below the floor, it is skipped and says so.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { NEEDED, TIMED_OUT, installedVersion, extractVersion, missingFrom, experimentalNeeds, textOf } = require('../scripts/extract-codex-app-server-schema');
const { resolveExecutable } = require('../src/backends/codex-native/executable');
const version = require('../src/backends/codex-native/version');
const { validate } = require('./helpers/json-schema');
const registry = require('./helpers/codex-app-server-registry');

const DIR = path.join(__dirname, 'fixtures', 'codex-app-server');
const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json')).sort();
const load = (file) => JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));

// --- The checks, as problems to print ---

// As it goes over the pipe: JSON drops a field that is undefined.
const wire = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// Does the handshake the backend sends ask for the experimental capability?
const asksExperimental = (list) => list.sent.some(({ message }) => message.method === 'initialize'
  && message.params?.capabilities?.experimentalApi === true);

// What is wrong with one message of ours: the method, its params, and what it uses without the capability.
function problemsOfSent(extracted, { method, params }, experimentalApi) {
  const known = extracted.requests[method] || extracted.clientNotifications[method];
  if (!known) return [`${method}: this version has no such method, or NEEDED does not name it`];
  const out = [];
  if (!experimentalApi && extracted.experimental.methods.includes(method)) out.push(`${method}: experimental`);
  if (!known.params) return params === undefined ? out : [...out, `${method}: takes no params`];
  const { errors, used } = validate({ $ref: known.params }, wire(params), extracted.definitions);
  if (!experimentalApi) out.push(...extracted.experimental.fields.filter(f => used.has(f)).map(f => `${f}: experimental`));
  return [...out, ...errors];
}

function problemsOfAnswer(extracted, { method, result }) {
  // NEEDED's names are in every version the backend drives (`missingFrom`), so one that is not there is misspelled.
  const known = NEEDED.serverRequests.includes(method) && extracted.serverRequests[method];
  if (!known) return [`${method}: NEEDED names no such request of the server's`];
  if (!known.response) return [`${method}: the schema has no answer for it`];
  return validate({ $ref: known.response }, wire(result), extracted.definitions).errors;
}

function problemsWith(extracted, list) {
  const out = missingFrom(extracted).map(m => `missing ${m}`);
  for (const { name, message } of list.sent) out.push(...problemsOfSent(extracted, message, asksExperimental(list)).map(p => `${name}: ${p}`));
  for (const entry of list.answered) out.push(...problemsOfAnswer(extracted, entry).map(p => `${entry.name}: ${p}`));
  for (const { method, params } of list.requests || []) {
    const known = extracted.serverRequests[method];
    if (known) out.push(...validate({ $ref: known.params }, wire(params), extracted.definitions).errors.map(e => `the server's ${method}: ${e}`));
  }
  for (const n of list.notifications) if (!NEEDED.notifications.includes(n)) out.push(`the notification ${n} is read but NEEDED does not name it`);
  if (list.serverRequests) {
    const { asked, refused } = list.serverRequests;
    for (const m of asked) if (!NEEDED.serverRequests.includes(m)) out.push(`${m} is asked of the user, but NEEDED names no such request`);
    for (const m of Object.keys(extracted.serverRequests)) {
      if (!asked.includes(m) && !refused.includes(m)) out.push(`the server may ask ${m}, and nothing answers it`);
    }
  }
  return out;
}

// --- The committed extracts ---

test('there is an extract for the oldest Codex the backend drives', () => {
  const floor = version.MIN_VERSION.join('.');
  assert.ok(files.includes(`${floor}.json`), `the floor moved: node scripts/extract-codex-app-server-schema.js ${floor}`);
  assert.ok(files.length >= 2, 'and one for the newest it was measured with');
});

for (const file of files) {
  test(`${file}: the backend and this version agree`, () => {
    const extracted = load(file);
    assert.equal(`${extracted.version}.json`, file);
    assert.deepEqual(problemsWith(extracted, registry), []);
  });

  test(`${file}: the extract is whole and written as the script writes it`, () => {
    const extracted = load(file);
    const text = fs.readFileSync(path.join(DIR, file), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(text, textOf(extracted));
    const names = new Set(Object.keys(extracted.definitions));
    const missing = [];
    JSON.stringify(extracted.definitions, (key, value) => {
      if (key === '$ref' && typeof value === 'string' && !names.has(value)) missing.push(value);
      return value;
    });
    assert.deepEqual(missing, []);
    for (const table of ['requests', 'clientNotifications', 'serverRequests', 'notifications']) {
      for (const [method, { params }] of Object.entries(extracted[table])) assert.ok(params === null || names.has(params), `${method}: ${params}`);
    }
  });
}

// A refused request may exist in some versions only; one in none of them is a name nobody sends.
test('every request the backend refuses is one some version sends', () => {
  const sent = new Set(files.flatMap(f => Object.keys(load(f).serverRequests)));
  assert.deepEqual((registry.serverRequests?.refused || []).filter(m => !sent.has(m)), []);
});

// What the handshake has to ask for `experimentalApi` to get, pinned per version (spec 49 E4): the switch to the plan mode a
// user question takes, and nothing else. Anything that joins it here makes more than the questions depend on it.
test('what takes the experimental capability', () => {
  for (const f of files) assert.deepEqual(experimentalNeeds(load(f)), ['thread/settings/update'], f);
});

// --- The checks themselves: each finds what it is for, or a green run says nothing ---

test('a wrong message is found, whatever is wrong with it', () => {
  const x = load('0.151.0.json');
  const sent = (method, params, experimental = false) => problemsOfSent(x, { method, params }, experimental);
  assert.deepEqual(sent('thread/start', { cwd: 'x', threadSource: 'switchboard', sandbox: 'read-only', approvalPolicy: 'never' }), []);
  assert.deepEqual(sent('turn/start', { threadId: 't', input: [{ type: 'text', text: 'hi' }, { type: 'image', url: 'data:' }, { type: 'localImage', path: 'p' }] }), []);
  assert.deepEqual(sent('initialized', undefined), []);

  assert.match(sent('thread/nothing', {}).join(), /no such method/);
  assert.match(sent('turn/steer', { threadId: 't', input: [] }).join(), /expectedTurnId: missing/);
  assert.match(sent('thread/start', { threadsource: 'x' }).join(), /threadsource: no such field/);
  assert.match(sent('thread/start', { sandbox: 'none' }).join(), /sandbox/);
  assert.match(sent('thread/start', { cwd: 1 }).join(), /cwd: number/);
  assert.match(sent('turn/start', { threadId: 't', input: [{ type: 'picture', url: 'x' }] }).join(), /input\[0\]/);
  assert.match(sent('turn/start', { threadId: 't', input: [{ type: 'text', text: 'hi', path: 'p' }] }).join(), /path: no such field/, 'a field of another branch');
  assert.match(sent('initialized', {}).join(), /takes no params/);
  assert.match(sent('thread/resume', undefined).join(), /undefined, not object/);

  const plan = { threadId: 't', input: [], collaborationMode: { mode: 'plan', settings: { model: 'm' } } };
  assert.match(sent('turn/start', plan).join(), /TurnStartParams.collaborationMode: experimental/);
  assert.deepEqual(sent('turn/start', plan, true), []);
  x.experimental.methods.push('thread/items/list'); // as it was before this version
  assert.match(sent('thread/items/list', { threadId: 't' }).join(), /experimental/);
  assert.deepEqual(sent('thread/items/list', { threadId: 't' }, true), []);
});

test('a newer version\'s own shape is taken: an image that is a union inside its branch', () => {
  const x = load('0.171.0.json');
  const turn = (item) => problemsOfSent(x, { method: 'turn/start', params: { threadId: 't', input: [item] } }, false);
  assert.deepEqual(turn({ type: 'image', url: 'data:' }), []);
  assert.notDeepEqual(turn({ type: 'image' }), []);
  assert.notDeepEqual(turn({ type: 'image', url: 'data:', nope: 1 }), []);
});

test('a wrong answer is found', () => {
  const x = load('0.151.0.json');
  const answer = (method, result) => problemsOfAnswer(x, { method, result });
  assert.deepEqual(answer('item/commandExecution/requestApproval', { decision: 'acceptForSession' }), []);
  assert.notDeepEqual(answer('item/commandExecution/requestApproval', { decision: 'yes' }), []);
  assert.notDeepEqual(answer('item/fileChange/requestApproval', {}), []);
  assert.match(answer('item/fileChange/requestAproval', { decision: 'accept' }).join(), /no such request/, 'a misspelled one');
  assert.deepEqual(answer('item/tool/requestUserInput', { answers: { q: { answers: ['a'] } } }), []);
  assert.notDeepEqual(answer('item/tool/requestUserInput', { answers: { q: 'a' } }), []);
});

test('a version that lost something, and a request of the server nobody answers, are found', () => {
  const x = load('0.171.0.json');
  const empty = { sent: [], answered: [], notifications: [], serverRequests: null };
  assert.deepEqual(problemsWith(x, empty), []);
  const { 'turn/steer': _steer, ...requests } = x.requests;
  assert.deepEqual(problemsWith({ ...x, requests }, empty), ['missing requests: turn/steer']);
  const without = (type, change) => problemsWith({ ...x, definitions: { ...x.definitions, [type]: change(JSON.parse(JSON.stringify(x.definitions[type]))) } }, empty);
  assert.deepEqual(without('ThreadSource', () => ({ type: 'string', enum: ['user'] })), ['missing value: ThreadSource is not a free string']);
  assert.deepEqual(without('SandboxMode', () => ({ type: 'string', enum: ['read-only', 'workspace-write'] })), ['missing value: SandboxMode danger-full-access']);
  assert.deepEqual(without('TurnInterruptParams', (s) => { delete s.properties.turnId; return s; }), ['missing field: TurnInterruptParams.turnId']);
  const answered = { ...empty, serverRequests: { asked: NEEDED.serverRequests, refused: [] } };
  assert.ok(problemsWith(x, answered).some(p => p.includes('attestation/generate')));
  assert.match(problemsWith(x, { ...empty, notifications: ['nope'] }).join(), /nope is read/);
  assert.match(problemsWith(x, { ...empty, serverRequests: { asked: ['nope'], refused: [] } }).join(), /nope is asked/);
});

test('the experimental capability counts only when the handshake asks for it', () => {
  const x = load('0.151.0.json');
  const list = (capabilities) => ({
    sent: [
      { name: 'hello', message: { method: 'initialize', params: { clientInfo: { name: 'n', version: '1' }, capabilities } } },
      { name: 'plan', message: { method: 'turn/start', params: { threadId: 't', input: [], effort: undefined, collaborationMode: { mode: 'plan', settings: { model: 'm' } } } } },
    ],
    answered: [], notifications: [], serverRequests: null,
  });
  assert.deepEqual(problemsWith(x, list({ experimentalApi: true })), []);
  assert.deepEqual(problemsWith(x, list(undefined)), ['plan: TurnStartParams.collaborationMode: experimental']);
});

// --- The Codex on this machine ---

test('the installed Codex: the backend and it agree', async (t) => {
  const { file, reason } = resolveExecutable();
  if (!file) { t.skip(reason); return; }
  const installed = await installedVersion();
  if (!installed) { t.skip('the installed Codex did not say its version'); return; }
  const refusal = version.refusalFor(installed);
  if (refusal) { t.skip(refusal); return; }
  const { extracted, error } = await extractVersion('installed', null, { timeoutMs: 30000 });
  if (error === TIMED_OUT) { t.skip(`the installed Codex did not describe its protocol: ${error}`); return; }
  // Anything else is a finding: a Codex that no longer describes itself this way is what this test is for.
  assert.equal(error, undefined);
  assert.deepEqual(problemsWith(extracted, registry), [], `Codex ${installed.join('.')} differs from what the backend expects`);
});
