'use strict';
// A stand-in for `codex app-server` (#734): the handshake, opening a thread, and turns in the order and the shapes measured
// on the real one (`docs/backend-formats.md`, "Driving a thread over app-server"). It answers no model; what a turn does is
// in its prompt:
//
//   long        runs until it is interrupted or steered
//   ending      as long, and ends by itself just before it answers a Stop
//   late        as long, and starts a while after its `turn/start` was answered
//   refuse me   the `turn/start` itself is refused
//   old model   fails as a model the server does not give to this version
//   flaky       says three times that it is trying again, then completes
//   helper      an agent's own thread runs a turn inside this one
//   approve     asks for a command to be approved, under the id 7, and goes on with the answer
//   approve and resolve  the same, and takes the question back by itself
//   helper asks an agent's own thread asks for an approval, under the id 8, and this turn ends meanwhile
//   helper patches  an agent's own thread asks for a patch
//   ask         the server asks something under the id of the prompt's own request, and waits for an answer
//   work        thinks, runs a command and says something, in the deltas and items a turn is made of
//   leave running  a command that ends after its turn
//   dev server  a command that goes on running after its turn
//   lost        loses its connection in the middle of a message and says it again
//   break off   fails in the middle of a message
//   talk        starts to say something and runs until it is interrupted
//   anything else completes at once
//
// Environment: FAKE_OPEN_ERROR, the message opening a thread is refused with; FAKE_HELLO_ERROR, the same for `initialize`.
// FAKE_BEHIND_OPEN=1, a configuration warning during the handshake, and more right behind the answer that ends it.
// FAKE_IN_FORCE, JSON laid over the permissions that opening a thread answers.
// `fake/log` answers every line received so far.
const received = [];
let ready = false;
let threadId = null;
let turnId = null;
let asked = null;
let turns = 0;
let planning = false;
let current = { model: 'm-big', effort: null };
let ending = false;
// What `thread/items/list` gives: FAKE_HISTORY=<n> items of earlier turns, two to a turn, and every item of this process.
const history = Array.from({ length: Number(process.env.FAKE_HISTORY) || 0 }, (_, i) => ({
  turnId: `old-${Math.floor(i / 2)}`,
  startedAtMs: 1000 + i,
  completedAtMs: 1000 + i,
  item: i % 2 ? { type: 'agentMessage', id: `h${i}`, text: `answer ${i}` } : { type: 'userMessage', id: `h${i}`, content: [{ type: 'text', text: `question ${i}` }] },
}));

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const note = (method, params) => {
  emit({ method, params: { threadId, ...params } });
  if (method === 'item/completed' && !params.threadId) {
    const { item, startedAtMs, completedAtMs } = params;
    history.push({ turnId: params.turnId, item, startedAtMs, completedAtMs });
  }
};
const turn = (status, extra) => ({ id: turnId, items: [], status, ...extra });

function usage(inputTokens) {
  const sum = { cachedInputTokens: 0, inputTokens, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: inputTokens + 5 };
  note('thread/tokenUsage/updated', { turnId, tokenUsage: { last: sum, total: sum, modelContextWindow: 200000 } });
}

function begin() {
  note('thread/status/changed', { status: { type: 'active', activeFlags: [] } });
  note('turn/started', { turn: turn('inProgress') });
}

function end(status = 'completed', error = null) {
  note('thread/status/changed', { status: { type: 'idle' } });
  const done = turn(status, { error });
  turnId = null;
  note('turn/completed', { turn: done });
}

function run(text, requestId) {
  switch (text) {
    case 'long': begin(); return;
    case 'ending': begin(); ending = true; return;
    case 'old model': {
      const error = { message: "The 'x' model requires a newer version of Codex.", codexErrorInfo: 'modelNotFound' };
      begin();
      note('error', { turnId, willRetry: false, error });
      end('failed', error);
      return;
    }
    case 'flaky':
      begin();
      for (let i = 1; i <= 3; i++) note('error', { turnId, willRetry: true, error: { message: `Reconnecting... ${i}/5` } });
      end();
      return;
    case 'helper':
      begin();
      note('turn/started', { threadId: 'helper-thread', turn: { id: 'helper-turn', items: [], status: 'inProgress' } });
      note('turn/completed', { threadId: 'helper-thread', turn: { id: 'helper-turn', items: [], status: 'failed', error: { message: 'not yours' } } });
      usage(20000);
      end();
      return;
    case 'work': {
      const at = { startedAtMs: 1000, completedAtMs: 2000 };
      const item = (phase, it) => note(`item/${phase}`, { turnId, ...at, item: it });
      const delta = (kind, itemId, text, extra) => note(`item/${kind}`, { turnId, itemId, delta: text, ...extra });
      const command = { type: 'commandExecution', id: 'cmd-1', command: '"pwsh.exe" -Command \'echo hello\'', commandActions: [{ type: 'unknown', command: 'echo hello' }], cwd: 'x' };
      begin();
      for (const phase of ['started', 'completed']) item(phase, { type: 'userMessage', id: 'user-1', content: [{ type: 'text', text }] });
      item('started', { type: 'reasoning', id: 'think-1', summary: [], content: [] });
      delta('reasoning/summaryTextDelta', 'think-1', 'why', { summaryIndex: 0 });
      item('completed', { type: 'reasoning', id: 'think-1', summary: ['why'], content: [] });
      item('started', { ...command, status: 'inProgress', aggregatedOutput: null });
      delta('commandExecution/outputDelta', 'cmd-1', 'hel');
      delta('commandExecution/outputDelta', 'cmd-1', 'lo\n');
      item('completed', { ...command, status: 'completed', aggregatedOutput: 'hello\r\n', exitCode: 0 });
      item('started', { type: 'agentMessage', id: 'msg-1', text: '' });
      delta('agentMessage/delta', 'msg-1', 'All ');
      delta('agentMessage/delta', 'msg-1', 'done.');
      item('completed', { type: 'agentMessage', id: 'msg-1', text: 'All done.' });
      end();
      return;
    }
    case 'leave running': {
      const item = { type: 'commandExecution', id: 'cmd-2', command: 'x', commandActions: [], cwd: 'x' };
      begin();
      note('item/started', { turnId, startedAtMs: 1, item: { ...item, status: 'inProgress' } });
      end();
      note('item/commandExecution/outputDelta', { turnId: 'over', itemId: 'cmd-2', delta: 'late' });
      note('item/completed', { turnId: 'over', completedAtMs: 2, item: { ...item, status: 'completed', aggregatedOutput: 'late', exitCode: 0 } });
      return;
    }
    case 'This is an automatic keep-alive from Switchboard. Reply with only the word: ok': {
      const sum = { cachedInputTokens: Number(process.env.FAKE_CACHED) || 0, inputTokens: 20000, outputTokens: 1, reasoningOutputTokens: 0, totalTokens: 20001 };
      begin();
      note('item/completed', { turnId, completedAtMs: 1, item: { type: 'userMessage', id: `warm-${turns}`, content: [{ type: 'text', text }] } });
      note('item/completed', { turnId, completedAtMs: 2, item: { type: 'agentMessage', id: `warm-ok-${turns}`, text: 'ok' } });
      note('thread/tokenUsage/updated', { turnId, tokenUsage: { last: sum, total: sum, modelContextWindow: 200000 } });
      end();
      return;
    }
    case 'which one':
      begin();
      if (!planning) { end(); return; } // Codex asks in plan mode alone
      emit({ id: 9, method: 'item/tool/requestUserInput', params: { threadId, turnId, itemId: 'q-1', isBlocking: true, questions: [{ id: 'lang', header: 'Language', question: 'Which language?', options: [{ label: 'Python', description: '' }, { label: 'Go', description: '' }] }] } });
      return;
    case 'other model':
      begin();
      note('thread/settings/updated', { threadSettings: { collaborationMode: { mode: planning ? 'plan' : 'default', settings: { model: 'other' } }, model: 'other', effort: 'high' } });
      end();
      return;
    case 'dev server':
      begin();
      note('item/completed', { turnId, completedAtMs: 1, item: { type: 'userMessage', id: 'user-3', content: [{ type: 'text', text }] } });
      note('item/started', { turnId, startedAtMs: 1, item: { type: 'commandExecution', id: 'cmd-3', command: 'x', commandActions: [], cwd: 'x', status: 'inProgress' } });
      end();
      return;
    case 'lost':
      begin();
      note('item/agentMessage/delta', { turnId, itemId: 'msg-3', delta: 'The ans' });
      note('error', { turnId, willRetry: true, error: { message: 'Reconnecting... 1/5' } });
      note('item/agentMessage/delta', { turnId, itemId: 'msg-4', delta: 'The answer' });
      note('item/completed', { turnId, completedAtMs: 2, item: { type: 'agentMessage', id: 'msg-4', text: 'The answer is 4.' } });
      note('item/agentMessage/delta', { turnId, itemId: 'msg-5', delta: 'left over' });
      end();
      return;
    case 'break off':
      begin();
      note('item/agentMessage/delta', { turnId, itemId: 'msg-6', delta: 'The ans' });
      end('failed', { message: 'gone' });
      return;
    case 'talk':
      begin();
      note('item/completed', { turnId, completedAtMs: 3, item: { type: 'userMessage', id: 'user-2', content: [{ type: 'text', text }] } });
      note('item/agentMessage/delta', { turnId, itemId: 'msg-2', delta: 'I was about to' });
      return;
    case 'approve': case 'approve and resolve':
      begin();
      note('item/started', { turnId, startedAtMs: 1, item: { type: 'commandExecution', id: 'cmd-9', command: 'x', commandActions: [], cwd: 'x', status: 'inProgress' } });
      asked = 7;
      emit({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'cmd-9', startedAtMs: 1, command: 'x', cwd: 'x' } });
      if (text !== 'approve') note('serverRequest/resolved', { requestId: 7 });
      return;
    case 'helper patches': {
      const threadId = 'helper-thread';
      const item = { type: 'fileChange', id: 'patch-h', status: 'inProgress', changes: [{ path: '/p/one', kind: { type: 'add' }, diff: 'new text' }, { path: '/p/two', kind: { type: 'delete' }, diff: '' }] };
      begin();
      note('item/started', { threadId, turnId: 'helper-turn', startedAtMs: 1, item });
      emit({ id: 9, method: 'item/fileChange/requestApproval', params: { threadId, turnId: 'helper-turn', itemId: 'patch-h', startedAtMs: 1 } });
      return;
    }
    case 'helper asks':
      begin();
      emit({ id: 8, method: 'item/commandExecution/requestApproval', params: { threadId: 'helper-thread', turnId: 'helper-turn', itemId: 'cmd-h', startedAtMs: 1, command: 'x' } });
      end();
      return;
    case 'ask':
      begin();
      asked = requestId;
      emit({ id: requestId, method: 'attestation/generate', params: {} });
      return;
    default:
      begin();
      usage(50000);
      end();
  }
}

function handle(msg) {
  received.push(msg);
  if (msg.method === undefined) { // an answer to a question of ours
    if (msg.id === asked) { asked = null; end(); }
    return;
  }
  const answer = (result) => emit({ id: msg.id, result });
  const refuse = (message, code = -32600) => emit({ id: msg.id, error: { code, message } });
  const p = msg.params || {};
  switch (msg.method) {
    case 'fake/log': answer({ received }); return;
    case 'initialize':
      if (process.env.FAKE_HELLO_ERROR) refuse(process.env.FAKE_HELLO_ERROR);
      else answer({ userAgent: `${p.clientInfo.name}/0.171.0 (test)`, codexHome: 'x', platformFamily: 'x', platformOs: 'x' });
      return;
    case 'initialized':
      ready = true;
      if (process.env.FAKE_BEHIND_OPEN) emit({ method: 'configWarning', params: { summary: 'something about the configuration' } });
      return;
    default:
  }
  if (!ready) { refuse('Not initialized'); return; }
  switch (msg.method) {
    case 'thread/start': case 'thread/resume': case 'thread/fork':
      if (process.env.FAKE_OPEN_ERROR) { refuse(process.env.FAKE_OPEN_ERROR); return; }
      threadId = msg.method === 'thread/resume' ? p.threadId : msg.method === 'thread/fork' ? 'forked-thread' : 'new-thread';
      if (process.env.FAKE_BEHIND_OPEN) {
        // One write, as a runtime with more to say sends it: what follows the answer is in the same chunk.
        const sum = { inputTokens: 20000 };
        process.stdout.write([
          { id: msg.id, result: { thread: { id: threadId }, model: 'm' } },
          { method: 'thread/tokenUsage/updated', params: { threadId, turnId: 'old', tokenUsage: { last: sum, total: sum, modelContextWindow: 200000 } } },
          { method: 'warning', params: { threadId, message: 'something about this thread' } },
        ].map((o) => JSON.stringify(o) + '\n').join(''));
        return;
      }
      answer({ thread: { id: threadId }, model: p.model || 'default-model', reasoningEffort: process.env.FAKE_EFFORT || null,
        // The permissions in force, as Codex answers them; FAKE_IN_FORCE holds some back, as a managed configuration does.
        approvalPolicy: p.approvalPolicy || 'on-request', approvalsReviewer: p.approvalsReviewer || 'auto_review',
        sandbox: { type: { 'read-only': 'readOnly', 'danger-full-access': 'dangerFullAccess' }[p.sandbox] || 'workspaceWrite' },
        ...JSON.parse(process.env.FAKE_IN_FORCE || '{}'),
        ...(process.env.FAKE_MODE ? { collaborationMode: { mode: process.env.FAKE_MODE, settings: { model: 'm' } } } : {}) });
      note('thread/started', { thread: { id: threadId } });
      return;
    case 'thread/compact/start':
      if (process.env.FAKE_COMPACT_ERROR) { refuse(process.env.FAKE_COMPACT_ERROR); return; }
      turnId = `turn-${++turns}`;
      answer({});
      setTimeout(() => {
        begin();
        if (process.env.FAKE_COMPACT_FAILS) { end('failed', { message: 'it did not work' }); return; }
        for (const phase of ['started', 'completed']) note(`item/${phase}`, { turnId, item: { type: 'contextCompaction', id: `compact-${turns}` } });
        usage(0);
        end();
      }, 100);
      return;
    case 'model/list': {
      const efforts = (...list) => list.map((reasoningEffort) => ({ reasoningEffort, description: '' }));
      const row = (model, more) => ({ id: model, model, displayName: model.toUpperCase(), description: `about\n${model}`, hidden: false, isDefault: false, defaultReasoningEffort: 'medium', ...more });
      answer({ data: [row('m-big', { isDefault: true, supportedReasoningEfforts: efforts('low', 'medium', 'ultra') }),
        row('m-small', { defaultReasoningEffort: 'low', supportedReasoningEfforts: efforts('low', 'medium') }),
        row('m-gone', { supportedReasoningEfforts: [] }), row('m-secret', { hidden: true, supportedReasoningEfforts: [] })], nextCursor: null });
      return;
    }
    case 'skills/list':
      answer({ data: [{ cwd: (p.cwds || [])[0] || '/project', skills: [
        { name: 'review', description: 'Review code', path: '/skills/review/SKILL.md', scope: 'repo', enabled: true },
        { name: 'review', description: 'Review code globally', path: '/global/review/SKILL.md', scope: 'user', enabled: true },
        { name: 'hidden', description: 'Disabled', path: '/skills/hidden/SKILL.md', scope: 'repo', enabled: false },
      ], errors: [] }] });
      return;
    case 'thread/settings/update': {
      if (process.env.FAKE_MODE_ERROR) { refuse(process.env.FAKE_MODE_ERROR); return; }
      if (!p.collaborationMode) {
        if (p.model === 'm-gone') { refuse('no such model'); return; }
        current = { model: p.model || current.model, effort: p.effort || current.effort };
        answer({});
        note('thread/settings/updated', { threadSettings: { collaborationMode: { mode: planning ? 'plan' : 'default', settings: { model: current.model } }, ...current } });
        return;
      }
      const { mode, settings } = p.collaborationMode;
      planning = mode === 'plan';
      answer({});
      note('thread/settings/updated', { threadSettings: { collaborationMode: p.collaborationMode, model: settings.model, effort: settings.reasoning_effort || null } });
      return;
    }
    case 'thread/items/list': {
      if (process.env.FAKE_LIST_ERROR) { refuse(process.env.FAKE_LIST_ERROR); return; }
      if (!history.length) { refuse('thread/items/list is not supported yet'); return; }
      const newest = history.slice().reverse();
      const from = Number(p.cursor) || 0;
      if (process.env.FAKE_LIST_ERROR_FROM && from >= Number(process.env.FAKE_LIST_ERROR_FROM)) { refuse('gone'); return; }
      const data = newest.slice(from, from + p.limit);
      if (process.env.FAKE_LIVE_WHILE_LISTING && from === 0) {
        // Finished after this page was taken and before it is answered.
        note('item/completed', { turnId: 'now', completedAtMs: 5000, item: { type: 'agentMessage', id: 'live', text: 'meanwhile' } });
      }
      answer({ data, nextCursor: process.env.FAKE_LIST_FOREVER ? '0' : from + p.limit < newest.length ? String(from + p.limit) : null });
      return;
    }
    case 'turn/start': {
      const text = p.input[0].text;
      if (text === 'refuse me') { refuse('the server is busy'); return; }
      if (turnId) { answer({ turn: turn('inProgress') }); end(); return; } // a second one joins the running turn
      turnId = `turn-${++turns}`;
      answer({ turn: turn('inProgress') });
      if (text === 'late') setTimeout(begin, 400); else run(text, msg.id);
      return;
    }
    case 'turn/steer':
      if (p.expectedTurnId !== turnId) { refuse(turnId ? `expected active turn id \`${p.expectedTurnId}\` but found \`${turnId}\`` : 'no active turn to steer'); return; }
      answer({ turnId });
      if (p.input[0].text === 'figures') usage(40000);
      end();
      return;
    case 'turn/interrupt':
      if (!p.turnId) { answer({}); return; }
      if (ending) { ending = false; end(); refuse('no active turn to interrupt'); return; }
      if (p.turnId !== turnId) { refuse('no active turn to interrupt'); return; }
      answer({});
      end('interrupted');
      return;
    default: refuse(`unknown method ${msg.method}`, -32601);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    try { handle(JSON.parse(line)); } catch (err) { process.stderr.write(String(err && err.stack) + '\n'); }
  }
});
process.stdin.on('end', () => process.exit(0));
