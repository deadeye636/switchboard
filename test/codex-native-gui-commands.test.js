'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { opened, ops, notices, log, send, idle, busy, until, agentRpc } = require('./helpers/codex-native-harness');
const { appCommandOp, commandsNow } = require('../src/backends/codex-native/rpc-protocol');

test('the GUI lists its supported slash commands and refuses the rest without a turn', async (t) => {
  const h = await opened(t);
  const listed = await agentRpc.listCommands(h.id);
  assert.deepEqual(listed.commands, commandsNow());
  for (const name of ['skills', 'mcp', 'model', 'plan', 'compact', 'status', 'help']) assert.ok(listed.commands.some(c => c.name === name));
  assert.equal(appCommandOp('ordinary text'), null);
  const before = (await log(h)).length;
  for (const text of ['/unknown', '/mcp extra', '/']) {
    const result = await agentRpc.sendTurn(h.id, { text });
    assert.equal(result.ok, false, text);
  }
  assert.equal((await log(h)).length, before, 'a refused slash command never becomes a model turn');
  assert.equal(ops(h, 'append').length, 0, 'a refused command is not accepted as a user message');
});

test('skills come from the running session and a selected path survives the turn', async (t) => {
  const h = await opened(t);
  const rows = await agentRpc.listSkills(h.id);
  assert.equal(rows.ok, true);
  assert.deepEqual(rows.skills.map(s => [s.name, s.filePath]), [
    ['review', '/skills/review/SKILL.md'], ['review', '/global/review/SKILL.md'],
  ]);
  assert.match((await agentRpc.sendTurn(h.id, { text: '$review' })).error, /Several skills/);
  assert.match((await agentRpc.sendTurn(h.id, { text: '$hidden' })).error, /unavailable/);
  const selected = { name: 'review', path: '/global/review/SKILL.md' };
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '$review check this', skill: selected }), { ok: true });
  await idle(h);
  const input = (await log(h)).filter(m => m.method === 'turn/start').at(-1).params.input;
  assert.deepEqual(input, [{ type: 'text', text: '$review check this' }, { type: 'skill', ...selected }]);
  const count = (await log(h)).filter(m => m.method === 'turn/start').length;
  assert.equal((await agentRpc.sendTurn(h.id, { text: '$review', skill: { name: 'review', path: '/skills/hidden/SKILL.md' } })).ok, false);
  assert.equal((await log(h)).filter(m => m.method === 'turn/start').length, count);
});

test('GUI controls and manual mode and compact actions stay inside the app', async (t) => {
  const h = await opened(t);
  for (const text of ['/skills', '/model']) assert.deepEqual(await agentRpc.sendTurn(h.id, { text }), { ok: true });
  assert.deepEqual(ops(h, 'openControl').map(o => o.kind), ['skills', 'model']);
  assert.ok((await agentRpc.completeArguments(h.id, 'model')).items.some(i => i.value === 'm-small'));
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '/model m-small' }), { ok: true });
  assert.equal((await log(h)).filter(m => m.method === 'thread/settings/update').length, 1);
  assert.equal((await agentRpc.sendTurn(h.id, { text: '/model missing' })).ok, false);
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '/plan' }), { ok: true });
  assert.equal((await log(h)).some(m => m.method === 'thread/settings/update'), true);
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '/compact' }), { ok: true });
  await until(() => !h.proc._agent.maintenance && !h.proc._agent.busy);
  assert.equal((await log(h)).filter(m => m.method === 'thread/compact/start').length, 1);
  assert.equal((await log(h)).filter(m => m.method === 'turn/start').length, 0);
});

test('the command table: a path is text, aliases and arguments map to their GUI action', () => {
  assert.equal(appCommandOp('/etc/hosts is wrong'), null, 'a prompt that starts with an absolute path is not a command');
  assert.equal(appCommandOp('  /home/me/notes.txt says hi'), null);
  assert.deepEqual(appCommandOp('/clear'), { action: 'newSession' });
  assert.deepEqual(appCommandOp('/exit'), { action: 'stopSession' });
  assert.deepEqual(appCommandOp('/quit'), { action: 'stopSession' });
  assert.deepEqual(appCommandOp('/rename Release check'), { action: 'rename', argument: 'Release check' });
  assert.deepEqual(appCommandOp('/rename'), { action: 'rename' });
  assert.deepEqual(appCommandOp('/copy'), { op: 'lastReply' });
  assert.match(appCommandOp('/copy all').error, /does not take arguments/);
  assert.match(appCommandOp('/quit now').error, /does not take arguments/);
});

test('a typed $word that names no skill is ordinary text; a switched-off skill is refused; the listing is read fresh', async (t) => {
  const h = await opened(t);
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '$5 discount for $var' }), { ok: true });
  await idle(h);
  const starts = (await log(h)).filter(m => m.method === 'turn/start');
  assert.deepEqual(starts.at(-1).params.input, [{ type: 'text', text: '$5 discount for $var' }], 'no skill item for a word that is no skill');
  assert.match((await agentRpc.sendTurn(h.id, { text: 'please run $hidden now' })).error, /switched off/);
  assert.match((await agentRpc.sendTurn(h.id, { text: 'please run $review now' })).error, /Several skills/, 'a reference inside the text is checked too');
  assert.match((await agentRpc.sendTurn(h.id, { text: '$5 first, then $hidden' })).error, /switched off/, 'not only the first word is looked at');
  assert.match((await agentRpc.sendTurn(h.id, { text: '$HOME and $review' })).error, /Several skills/);
  assert.ok((await log(h)).filter(m => m.method === 'skills/list').every(m => m.params.forceReload === true), 'the check before a send reads fresh');
  await agentRpc.listSkills(h.id);
  assert.equal((await log(h)).filter(m => m.method === 'skills/list').at(-1).params.forceReload, undefined, 'the picker takes the cached list');
  assert.equal((await log(h)).filter(m => m.method === 'turn/start').length, 1);
});

test('controls the view performs: new, fork, rename and stop come back to it, a rename with its name', async (t) => {
  const h = await opened(t);
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '/clear' }), { ok: true, control: 'newSession' });
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '/rename Release check' }), { ok: true, control: 'rename', argument: 'Release check' });
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '/exit' }), { ok: true, control: 'stopSession' });
  assert.equal((await log(h)).filter(m => m.method === 'turn/start').length, 0);
});

test('/copy puts the newest reply on the clipboard, and a thread with no turn yet has nothing to copy', async (t) => {
  const h = await opened(t, { resume: true, sessionId: 'old-thread' }, { FAKE_HISTORY: '4' });
  assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '/copy' }), { ok: true });
  await until(() => h.clipped.length === 1);
  assert.deepEqual(h.clipped, ['answer 3']);
  await until(() => notices(h).some(([, text]) => /on the clipboard/.test(text)));
  const fresh = await opened(t);
  assert.deepEqual(await agentRpc.sendTurn(fresh.id, { text: '/copy' }), { ok: true });
  await until(() => notices(fresh).some(([, text]) => /has not replied/.test(text)));
  assert.deepEqual(fresh.clipped, []);
});

test('while a turn runs: answers come at once, actions that need an idle session are refused, a held prompt keeps its skill', async (t) => {
  const h = await opened(t);
  await send(h, 'long');
  await busy(h);
  for (const text of ['/status', '/pwd', '/help', '/mcp', '/skills']) assert.deepEqual(await agentRpc.sendTurn(h.id, { text }), { ok: true }, text);
  for (const text of ['/plan', '/new', '/fork']) assert.equal((await agentRpc.sendTurn(h.id, { text })).ok, false, text);
  assert.match((await agentRpc.sendTurn(h.id, { text: '/review' })).error, /not available/);
  const selected = { name: 'review', path: '/global/review/SKILL.md' };
  assert.ok((await agentRpc.sendTurn(h.id, { text: '$review later', skill: selected })).held);
  await send(h, 'enough', 'steer');
  await idle(h, 2);
  const starts = (await log(h)).filter(m => m.method === 'turn/start');
  assert.equal(starts.length, 2, 'no command became a turn');
  assert.deepEqual(starts.at(-1).params.input, [{ type: 'text', text: '$review later' }, { type: 'skill', ...selected }]);
});

for (const [kind, launch] of [['resumed', { resume: true, sessionId: 'old-thread' }], ['forked', { forkFrom: 'old-thread' }]]) {
  test(`a ${kind} session handles commands and skills the same way`, async (t) => {
    const h = await opened(t, launch, { FAKE_HISTORY: '2' });
    assert.deepEqual((await agentRpc.listCommands(h.id)).commands, commandsNow());
    assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '/status' }), { ok: true });
    assert.equal((await agentRpc.sendTurn(h.id, { text: '/review' })).ok, false);
    const selected = { name: 'review', path: '/skills/review/SKILL.md' };
    assert.deepEqual(await agentRpc.sendTurn(h.id, { text: '$review go', skill: selected }), { ok: true });
    await idle(h);
    const starts = (await log(h)).filter(m => m.method === 'turn/start');
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0].params.input.at(-1), { type: 'skill', ...selected });
  });
}
