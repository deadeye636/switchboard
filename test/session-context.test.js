'use strict';
// #963 (spec 56): what a session's agent may ask about its own context. The module over a handle written down here, then over the
// real `agent-rpc.js` with the Pi and the Codex stand-in on a real pipe, because "after the turn" and "once" are about edges.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sessionContext = require('../src/app/session-context');
const { run, CONTEXT_TOOLS } = require('../src/servers/context-tools');
const bridge = require('../src/servers/mcp-bridge');
const view = require('../src/index/projects-view');
const sidebar = require('../src/renderer/session/session-sidebar');
const claude = require('../src/backends/claude/session-reader');
const codex = require('../src/backends/codex/parser');
const pi = require('../src/backends/pi/parser');
const { harness, stopped, until, finishTurn, agentRpc, piNative } = require('./helpers/agent-rpc-harness');
const codexHarness = require('./helpers/codex-native-harness');

const FULL = { usedTokens: 150000, windowTokens: 200000, percent: 75, compactAtTokens: 167000, compacted: false, at: 1000 };
const settle = () => new Promise((r) => setImmediate(r));

// The module with a fake session. `timers` holds what it scheduled; `flush` runs it.
function setup({ mode = 'auto', figures = FULL, stored = null, answer = { ok: true, answer: 'allowed' }, canCompact = true, terminal = false } = {}) {
  const w = { mode, figures, stored, now: 61000, timers: [], notices: [], queued: [], maintained: [], records: [], turns: [], questions: [], busy: true, open: true, stops: 0, compactedAt: 0, userTurns: 1, result: { ok: true, endsBy: 'idle' }, maintaining: true };
  sessionContext.stop(); // a test may set up more than one
  sessionContext.init({
    effectiveSettings: () => ({ agentCompaction: w.mode }),
    canCompact: () => canCompact,
    liveContextOf: () => w.figures,
    storedContextOf: () => w.stored,
    titleOf: () => 'My session',
    consent: { forSession: () => ({ ask: async (q) => { w.questions.push(q); if (w.onAsk) w.onAsk(); return answer; }, release() { w.releasedConsent = true; } }) },
    recordLifecycle: (id, kind, label, detail) => w.records.push([label, detail]),
    recordTurn: (t) => w.turns.push(t),
    log: { info() {}, warn() {} },
    now: () => w.now,
    setTimer: (fn, ms) => { const t = { fn, ms }; w.timers.push(t); return t; },
    clearTimer: (t) => { w.timers = w.timers.filter((x) => x !== t); },
  });
  w.handle = {
    tag: 't1', backendId: 'x', projectPath: '/p', sessionId: () => 's1',
    busy: () => w.busy, open: (over) => { w.askedOver = over; return w.open; }, stops: () => w.stops, stopped: () => w.stopped === true, compactedAt: () => w.compactedAt, userTurns: () => w.userTurns, maintaining: () => w.maintaining,
    maintain: async (req) => { w.maintained.push(req); return w.result; },
    notice: (level, text) => w.notices.push([level, text]),
    queueAgentTurn: (text, wanted) => w.queued.push({ text, wanted }),
  };
  w.edge = (edge, extra = {}) => sessionContext.track({ edge, handle: w.handle, ...extra });
  if (!terminal) w.edge('start');
  w.flush = async () => { const due = w.timers; w.timers = []; for (const t of due) t.fn(); await settle(); };
  w.endTurn = async () => { w.busy = false; w.edge('idle'); await w.flush(); };
  w.own = sessionContext.forSession({ tag: 't1', projectPath: '/p', sessionId: () => 's1', getWindow: () => ({}) });
  w.ask = async (args = {}) => { const r = await run('requestCompaction', args, { context: w.own }); return { refused: r.isError === true, text: r.content[0].text }; };
  w.status = async () => JSON.parse((await run('contextStatus', {}, { context: w.own })).content[0].text);
  return w;
}

test.afterEach(() => sessionContext.stop());

test('the status names the figures, their age and that a compaction can be asked for', async () => {
  const w = setup();
  assert.deepEqual(await w.status(), {
    usedTokens: 150000, windowTokens: 200000, percent: 75, compactsAtTokens: 167000, measuredAt: new Date(1000).toISOString(), ageSeconds: 60,
    compactedSinceMeasured: false, canRequestCompaction: true, compactionNote: 'It runs without a question. Refused below 83 500 tokens.',
  });
});

test('A2: a figure from before a compaction says so, and no compaction is asked on it', async () => {
  const w = setup({ figures: { ...FULL, compacted: true } });
  const s = await w.status();
  assert.equal(s.compactedSinceMeasured, true);
  assert.match(s.warning, /before a compaction/);
  const r = await w.ask();
  assert.ok(r.refused);
  assert.match(r.text, /not been measured since/);
});

test('A3: what is not known is "unknown", one value at a time', async () => {
  const half = await setup({ figures: { usedTokens: 5000, windowTokens: null, percent: null, compactAtTokens: null, compacted: false, at: null } }).status();
  assert.deepEqual([half.usedTokens, half.windowTokens, half.percent, half.compactsAtTokens, half.measuredAt, half.ageSeconds], [5000, 'unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
  const none = await setup({ figures: null }).status();
  assert.deepEqual([none.usedTokens, none.percent, none.compactedSinceMeasured], ['unknown', 'unknown', 'unknown']);
  const w = setup({ figures: null });
  assert.match((await w.ask()).text, /not known/);
});

test('A4: a terminal session gets its stored figures and a refusal that names a handoff', async () => {
  const w = setup({ terminal: true, stored: FULL, figures: null });
  const s = await w.status();
  assert.equal(s.usedTokens, 150000);
  assert.equal(s.canRequestCompaction, false);
  for (const text of [s.compactionNote, (await w.ask()).text]) assert.match(text, /terminal.*handoff/);
});

test('a pipe session whose backend cannot be compacted is refused too', async () => {
  assert.match((await setup({ canCompact: false }).ask()).text, /of this kind.*handoff/);
});

test('A5: off, or a value nobody offers, refuses and compacts nothing', async () => {
  for (const mode of ['off', undefined, 'always']) {
    const w = setup({ mode });
    if (mode === undefined) w.mode = undefined;
    assert.ok((await w.ask()).refused);
    await w.endTurn();
    assert.deepEqual([w.maintained, w.notices], [[], []]);
    assert.equal((await w.status()).canRequestCompaction, false);
  }
});

test('A6: "ask" shows the follow-up prompt and compacts only after a yes', async () => {
  const yes = setup({ mode: 'ask' });
  const r = await yes.ask({ followUp: 'go on with T3' });
  assert.equal(r.refused, false);
  assert.match(r.text, /scheduled, not done/);
  assert.match(yes.questions[0].message, /"My session"/);
  assert.match(yes.questions[0].detail, /go on with T3/);
  assert.equal(yes.questions[0].every, true, 'each request is asked');
  await yes.endTurn();
  assert.equal(yes.maintained.length, 1);
  for (const answer of ['deny', 'no-answer', 'no-window', 'busy', 'ended']) {
    const no = setup({ mode: 'ask', answer: { ok: false, answer } });
    assert.ok((await no.ask({ followUp: 'x' })).refused, answer);
    await no.endTurn();
    assert.deepEqual([no.maintained, no.queued], [[], []], answer);
  }
});

test('a session that moved on while the question was open is not compacted', async () => {
  const w = setup({ mode: 'ask' });
  w.onAsk = () => w.edge('rekey');
  assert.match((await w.ask()).text, /changed in the meantime/);
  const off = setup({ mode: 'ask' });
  off.onAsk = () => { off.mode = 'off'; };
  assert.ok((await off.ask()).refused);
});

test('A7, A8: it runs after the turn, not in it, and the follow-up goes out once, after the confirmed compaction', async () => {
  const w = setup();
  w.result = { ok: true, endsBy: 'idle', text: '/compact', key: null };
  await w.ask({ followUp: '  go on with T3 ' });
  await w.flush();
  assert.equal(w.maintained.length, 0, 'the turn still runs');
  await w.endTurn();
  assert.deepEqual(w.maintained, [{ action: 'compact', by: 'agent' }]);
  assert.equal(w.askedOver, true, 'a draft does not hold it');
  assert.deepEqual(w.turns.map((t) => [t.sessionId, t.kind, t.text]), [['s1', 'agent-compact', '/compact']]);
  assert.equal(w.queued.length, 0, 'not before its end');
  w.edge('idle', { confirmed: true });
  await w.flush();
  assert.equal(w.queued.length, 1);
  assert.match(w.queued[0].text, /you wrote yourself.*not a message from the user\.\n\ngo on with T3$/s);
  w.edge('idle');
  await w.flush();
  assert.equal(w.queued.length, 1, 'once');
  assert.equal(w.queued[0].wanted(), true);
  w.edge('rekey');
  assert.equal(w.queued[0].wanted(), false, 'another conversation does not get it');
});

test('a compaction that ends with its answer is done with that answer', async () => {
  const w = setup();
  w.result = { ok: true, endsBy: 'answer' };
  w.maintaining = false;
  await w.ask({ followUp: 'go on' });
  await w.endTurn();
  await w.flush();
  assert.equal(w.queued.length, 1);
});

test('A8: a failed, declined or unstarted compaction sends no follow-up and says why', async () => {
  const cases = [
    ['refused by the runtime', (w) => { w.result = { ok: false, endsBy: 'answer', reason: 'Nothing to compact (session too small)' }; }, /Nothing to compact/],
    ['not confirmed', (w) => { w.after = () => w.edge('idle', { confirmed: false }); }, /did not compact/],
    ['taken over, so nobody can confirm it', (w) => { w.after = () => w.edge('idle', { confirmed: null }); }, /not known whether.*another message/],
    ['a new conversation while it ran', (w) => { w.after = () => { w.edge('maintenance-ended', { cause: 'rekey' }); w.edge('rekey'); }; }, /not known whether.*a new conversation began/],
    ['no turn began', (w) => { w.after = () => w.edge('maintenance-ended'); }, /no turn began/],
    ['over before the answer', (w) => { w.maintaining = false; }, /no turn began/],
  ];
  for (const [name, prepare, why] of cases) {
    const w = setup();
    prepare(w);
    await w.ask({ followUp: 'go on' });
    await w.endTurn();
    if (w.after) w.after();
    await w.flush();
    assert.deepEqual(w.queued, [], name);
    const [level, text] = w.notices.at(-1);
    assert.equal(level, 'warning', name);
    assert.match(text, why, name);
    assert.match(text, /follow-up prompt was not sent/, name);
  }
});

test('what changed between the request and the end of the turn drops what is scheduled, and says so', async () => {
  const cases = [
    [(w) => { w.stops += 1; }, /you pressed Stop/],
    [(w) => { w.mode = 'off'; }, /switched off in the settings/],
    [(w) => { w.mode = 'ask'; }, /want you to be asked first/],
    [(w) => { w.figures = { ...FULL, compacted: true }; }, /compacted in the meantime/],
    [(w) => { w.figures = { ...FULL, usedTokens: 20000 }; }, /no longer full enough/],
    [(w) => { w.figures = null; }, /is not known/],
    [(w) => w.edge('rekey'), /a new conversation began/],
    [(w) => w.edge('exit'), null],
  ];
  for (const [change, why] of cases) {
    const w = setup();
    await w.ask({ followUp: 'go on' });
    change(w);
    await w.endTurn();
    await w.flush();
    assert.deepEqual([w.maintained, w.queued], [[], []], String(why));
    if (why) assert.match(w.notices.at(-1)[1], why);
  }
});

test('a request the user has agreed to runs, whatever the setting asks for by then', async () => {
  const w = setup({ mode: 'ask' });
  await w.ask();
  await w.endTurn();
  assert.equal(w.maintained.length, 1);
});

test('a Stop takes the follow-up prompt back for good, during the compaction and while it waits', async () => {
  const during = setup();
  await during.ask({ followUp: 'go on' });
  await during.endTurn();
  during.stops += 1;
  during.edge('idle', { confirmed: true });
  await during.flush();
  assert.deepEqual(during.queued, []);
  assert.match(during.notices.at(-1)[1], /Compacted.*not sent, because you pressed Stop/);

  const waiting = setup();
  await waiting.ask({ followUp: 'go on' });
  await waiting.endTurn();
  waiting.edge('idle', { confirmed: true });
  await waiting.flush();
  const { wanted } = waiting.queued[0];
  assert.equal(wanted(), true);
  waiting.stops += 1;
  assert.deepEqual([wanted(), wanted()], [false, false]);
  assert.equal(waiting.notices.filter(([, text]) => /was dropped, because you pressed Stop/.test(text)).length, 1, 'said once');
});

test('after a Stop nothing is scheduled until the user writes again', async () => {
  const w = setup();
  w.stopped = true;
  assert.match((await w.ask()).text, /pressed Stop/);
  w.stopped = false;
  assert.equal((await w.ask()).refused, false);
});

test('the newer reading counts: a stored one from inside the turn, but not one from before a compaction', async () => {
  const early = { ...FULL, usedTokens: 20000 };
  const w = setup({ figures: early, stored: { ...FULL, at: 5000 } });
  assert.equal((await w.status()).usedTokens, 150000);
  assert.equal((await w.ask()).refused, false);
  const older = setup({ figures: early, stored: { ...FULL, at: 500 } });
  assert.equal((await older.status()).usedTokens, 20000);
  // The runtime has named a compaction the index has not read yet.
  const behind = setup({ figures: { ...FULL, usedTokens: null, compacted: true }, stored: { ...FULL, at: 5000 } });
  behind.compactedAt = 6000;
  assert.equal((await behind.status()).compactedSinceMeasured, true);
  assert.match((await behind.ask()).text, /not been measured since/);
  behind.stored = { ...FULL, at: null };
  assert.equal((await behind.status()).compactedSinceMeasured, true, 'a reading without a time');
  behind.stored = { ...FULL, at: 5000 };
  behind.compactedAt = 4000;
  assert.equal((await behind.status()).compactedSinceMeasured, false, 'measured after it');
});

test('a session that is not free is asked again, and after ten minutes the request is dropped', async () => {
  const w = setup();
  w.open = false;
  await w.ask();
  await w.endTurn();
  assert.equal(w.timers.length, 1);
  w.edge('busy');
  assert.equal(w.timers.length, 0, 'the user\'s turn runs first');
  w.edge('idle');
  await w.flush();
  w.open = true;
  await w.flush();
  assert.equal(w.maintained.length, 1);

  const long = setup();
  long.open = false;
  await long.ask();
  await long.endTurn();
  long.now += sessionContext.BLOCKED_LIMIT_MS;
  await long.flush();
  assert.match(long.notices.at(-1)[1], /10 minutes/);
  assert.equal(long.timers.length, 0);
});

test('A10: refused below half, twice at once, and after five without a prompt of the user\'s', async () => {
  const low = setup({ figures: { ...FULL, usedTokens: 83499 } });
  assert.match((await low.ask()).text, /held 83 499 tokens 60 seconds ago.*from 83 500 tokens on/);
  const noPoint = setup({ figures: { ...FULL, usedTokens: 99999, compactAtTokens: null } });
  assert.match((await noPoint.ask()).text, /from 100 000 tokens/);

  const w = setup();
  assert.equal((await w.ask()).refused, false);
  assert.match((await w.ask()).text, /already scheduled/);
  for (let i = 1; i <= sessionContext.MAX_WITHOUT_USER; i++) {
    await w.endTurn();
    w.edge('idle', { confirmed: true });
    await w.flush();
    assert.equal(w.maintained.length, i);
    w.busy = true;
    const r = await w.ask();
    assert.equal(r.refused, i === sessionContext.MAX_WITHOUT_USER, `after ${i}`);
    if (r.refused) assert.match(r.text, /without a prompt from the user/);
  }
  w.userTurns += 1;
  assert.equal((await w.ask()).refused, false, 'a prompt of the user\'s starts the count again');
});

test('a follow-up that is no text or too long is refused, and a released session takes nothing', async () => {
  const w = setup();
  assert.ok((await w.ask({ followUp: 3 })).refused);
  assert.match((await w.ask({ followUp: 'x'.repeat(sessionContext.FOLLOW_UP_MAX + 1) })).text, /longer than 8 000/);
  w.own.release();
  assert.ok((await w.ask()).refused);
  assert.equal(w.releasedConsent, true);
});

test('the group is offered only by a registration that carries it, and its tools name no session', async () => {
  for (const t of CONTEXT_TOOLS) assert.ok(!Object.keys(t.inputSchema.properties).some((k) => /session|project/i.test(k)));
  const w = setup();
  for (const [context, names, answers] of [[w.own, ['contextStatus', 'requestCompaction'], true], [null, [], false]]) {
    const frames = [];
    const entry = bridge.createHttpEntry({ sessionId: 'ctx-1', getWindow: () => null, groups: ['context'], context });
    entry.reply = (frame) => frames.push(JSON.parse(frame));
    const send = async (method, params) => { await bridge.dispatchMessage(entry, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), { info() {}, warn() {}, debug() {} }); await settle(); return frames.pop(); };
    assert.deepEqual((await send('tools/list')).result.tools.map((t) => t.name), names);
    const res = await send('tools/call', { name: 'contextStatus', arguments: {} });
    assert.equal(!!(res.result && !res.result.isError && /150000/.test(res.result.content[0].text)), answers);
    bridge.shutdownMcpServer('ctx-1', { info() {}, warn() {}, debug() {} });
  }
});

// ── The figures ─────────────────────────────────────────────────────────────────────────────────────

test('A1: the stored figures are the sidebar\'s, and one without a window keeps its tokens', () => {
  view.init({ PROJECTS_DIR: '/x', activeSessions: new Map(), db: { getSetting: () => null, getAllMeta: () => new Map() } });
  const row = { sessionId: 'c1', backendId: 'codex', lastInputTokens: 60000, contextWindowReported: 240000, compactedSinceLastTurn: 1 };
  const figures = view.contextFiguresOf(row);
  assert.deepEqual(figures, { usedTokens: 60000, windowTokens: 240000, percent: 25, compactAtTokens: null, compacted: true });
  const drawn = sidebar.sidebarContextFigures(null, { ...figures }, '');
  assert.deepEqual([drawn.tokens, drawn.window, drawn.percent], [figures.usedTokens, figures.windowTokens, figures.percent]);
  assert.deepEqual(view.contextFiguresOf({ ...row, contextWindowReported: null, compactedSinceLastTurn: 0 }), { usedTokens: 60000, windowTokens: null, percent: null, compactAtTokens: null, compacted: false });
});

test('each reader says when its last usage record was written, not when the session last moved', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, lines) => { const f = path.join(dir, name); fs.writeFileSync(f, lines.map((l) => JSON.stringify(l) + '\n').join('')); return f; };
  const at = '2026-12-01T10:00:00.000Z';
  const later = '2026-12-01T11:00:00.000Z';
  const c = claude.readSessionFile(write('a.jsonl', [
    { type: 'user', timestamp: at, message: { role: 'user', content: 'hi' } },
    { type: 'assistant', timestamp: at, message: { role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 9 } } },
    { type: 'user', timestamp: later, message: { role: 'user', content: 'more' } }]), 'f', '/p');
  assert.deepEqual([c.lastInputTokens, c.lastInputAt], [9, at]);
  const x = codex.parseSession({ kind: 'file', path: write('rollout-b.jsonl', [
    { timestamp: at, type: 'session_meta', payload: { id: 'b', cwd: '/p' } },
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
    { timestamp: at, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 9 }, model_context_window: 100 } } },
    { timestamp: later, type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 0 }, model_context_window: 100 } } }]) });
  assert.deepEqual([x.lastInputTokens, x.lastInputAt], [9, at]);
  const p = pi.parseSession({ kind: 'file', path: write('c.jsonl', [
    { type: 'session', version: 3, id: 'c', timestamp: at, cwd: '/p' },
    { type: 'message', id: '1', parentId: null, timestamp: at, message: { role: 'user', content: 'hi' } },
    { type: 'message', id: '2', parentId: '1', timestamp: at, message: { role: 'assistant', model: 'm', provider: 'q', content: [{ type: 'text', text: 'ok' }], usage: { input: 9 } } },
    { type: 'message', id: '3', parentId: '2', timestamp: later, message: { role: 'user', content: 'more' } }]) });
  assert.deepEqual([p.lastInputTokens, p.lastInputAt], [9, at]);
});

// ── Over a real pipe ────────────────────────────────────────────────────────────────────────────────

function wired({ records = [] } = {}) {
  sessionContext.init({
    effectiveSettings: () => ({ agentCompaction: 'auto' }), canCompact: () => true,
    liveContextOf: () => FULL, storedContextOf: () => null,
    consent: { forSession: () => ({ ask: async () => ({ ok: true }), release() {} }) },
    recordTurn: (t) => records.push(t), log: { info() {}, warn() {} },
  });
}
const entries = (h) => h.sent.filter((m) => m.ch === 'agent-event' && m.op.op === 'append' && m.op.entry).map((m) => m.op.entry);
const prompts = (h) => entries(h).filter((e) => e.prompt === true);
const said = (e) => JSON.stringify(e.message ? e.message.content : e.content);
const notices = (h) => h.sent.filter((m) => m.ch === 'agent-event' && m.op.op === 'notice').map((m) => m.op.text);

test('A7 to A9, A11 on Pi: the user\'s queued prompt runs first, then the compaction, then the follow-up, marked as the agent\'s', async (t) => {
  wired();
  const records = [];
  const h = harness({ onMaintenanceEdge: (r) => sessionContext.track(r), recordAppTurn: (r) => records.push(r) });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length > 0);
  const id = [...h.activeSessions.keys()][0];
  await agentRpc.sendTurn(id, { text: 'hold the user\'s turn' });
  const own = sessionContext.forSession({ tag: h.tag, projectPath: '/p', sessionId: () => id, getWindow: () => null });
  assert.equal((await own.requestCompaction({ followUp: 'go on with T3' })).ok, true);
  assert.ok((await agentRpc.sendTurn(id, { text: 'mine' })).held);
  finishTurn(h);
  await until(() => prompts(h).length === 3 && h.signals.filter((s) => s.kind === 'idle').length >= 3);
  const lines = prompts(h);
  assert.match(said(lines[1]), /mine/);
  assert.equal(lines[1].appTurn, undefined);
  assert.match(said(lines[2]), /go on with T3/);
  assert.deepEqual([lines[2].appTurn, lines[2].appTurnBy], [true, 'agent']);
  const said2 = notices(h);
  assert.ok(said2.some((n) => /agent asked to compact/.test(n)) && said2.some((n) => /Compacted at the agent's request/.test(n)));
  assert.deepEqual(records.map((r) => r.kind), ['agent-prompt']);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(prompts(h).length, 3, 'once');
});

test('a Stop while the follow-up waits behind a draft: it is never sent, not even after the user\'s next prompt', async (t) => {
  wired();
  const h = harness({ onMaintenanceEdge: (r) => sessionContext.track(r) });
  t.after(() => stopped(h));
  await until(() => h.rekeys.length > 0);
  const id = [...h.activeSessions.keys()][0];
  await agentRpc.sendTurn(id, { text: 'slow start' });
  const own = sessionContext.forSession({ tag: h.tag, projectPath: '/p', sessionId: () => id, getWindow: () => null });
  assert.equal((await own.requestCompaction({ followUp: 'go on with T3' })).ok, true);
  agentRpc.noteDraft(id, true);
  await until(() => h.sent.some((m) => m.op && m.op.op === 'held' && m.op.app) || notices(h).some((n) => /follow-up prompt comes next/.test(n)));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(prompts(h).length, 1, 'it waits for the draft');
  await agentRpc.abortTurn(id);
  agentRpc.noteDraft(id, false);
  await agentRpc.sendTurn(id, { text: 'mine' });
  await until(() => prompts(h).length === 2);
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!prompts(h).some((e) => /go on with T3/.test(said(e))));
  assert.equal(notices(h).filter((n) => /was dropped, because you pressed Stop/.test(n)).length, 1);
});

test('A7 on Codex: the compaction is confirmed by its item, and a failed one sends nothing', async (t) => {
  for (const fails of [false, true]) {
    wired();
    const h = await codexHarness.opened(t, { options: { effort: 'low' } }, fails ? { FAKE_COMPACT_FAILS: '1' } : {});
    // Handed on at once, as the app does: an edge that arrives late would end a compaction it does not belong to.
    const edges = h.maintenanceEdges;
    for (const e of edges) sessionContext.track(e);
    edges.push = (e) => { sessionContext.track(e); return Array.prototype.push.call(edges, e); };
    await codexHarness.send(h, 'hello');
    const own = sessionContext.forSession({ tag: h.proc._agent.handle.tag, projectPath: '/p', sessionId: () => h.id, getWindow: () => null });
    assert.equal((await own.requestCompaction({ followUp: 'go on' })).ok, true);
    const methods = async () => (await codexHarness.log(h)).map((m) => m.method).filter((m) => /turn\/start|compact/.test(m));
    await until(() => notices(h).some((n) => /Compacted at the agent|did not take place/.test(n)));
    await codexHarness.idle(h, fails ? 2 : 3);
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(await methods(), ['turn/start', 'thread/compact/start', ...(fails ? [] : ['turn/start'])]);
    sessionContext.stop();
  }
});

test('the live figures: when they were read, stale after a compaction, fresh with the next reading', async (t) => {
  const h = harness();
  t.after(() => stopped(h));
  await until(() => h.rekeys.length > 0);
  const id = [...h.activeSessions.keys()][0];
  const state = h.proc._agent;
  assert.equal(agentRpc.liveContextOf('nobody'), null);
  state.context = { percent: 40, tokens: 80000, window: 200000 };
  state.contextAt = 5;
  assert.deepEqual(agentRpc.liveContextOf(id), { usedTokens: 80000, windowTokens: 200000, percent: 40, compactAtTokens: null, compacted: false, at: 5 });
  const drawn = sidebar.sidebarContextFigures(state.context, null, '');
  assert.deepEqual([drawn.tokens, drawn.window, drawn.percent], [80000, 200000, 40]);
  await agentRpc.sendTurn(id, { text: 'one' });
  await until(() => h.signals.some((s) => s.kind === 'idle'));
  state.context = { percent: 40, tokens: 80000, window: 200000 };
  await agentRpc.maintain(id, { action: 'compact' });
  assert.equal(agentRpc.liveContextOf(id).compacted, true);
  state.context = { percent: 0, tokens: null, window: null };
  assert.deepEqual([agentRpc.liveContextOf(id).usedTokens, agentRpc.liveContextOf(id).percent], [null, null]);
});

test('A11: read back, the agent\'s compaction and its prompt are known, and an earlier /compact stays the user\'s', () => {
  const user = (text, timestamp) => ({ prompt: true, text, timestamp });
  const rpc = { ...piNative.rpc, promptTextOf: (e) => e.text, entryKey: () => null, assistantTextOf: () => null };
  const at = Date.parse('2026-12-01T10:00:00Z');
  const out = agentRpc.stampWithRecords(rpc, [user('/compact', '2026-12-01T09:00:00Z'), user('/compact', '2026-12-01T09:59:59Z'), user('next', '2026-12-01T10:00:20Z')],
    [{ kind: 'agent-compact', text: '/compact', at }, { kind: 'agent-prompt', text: 'next', at: at + 20000 }]);
  assert.deepEqual(out.map((e) => e.appTurnBy), [undefined, 'agent-compact', 'agent']);
});
