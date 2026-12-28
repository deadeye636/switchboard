'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const parser = require('../src/backends/codex/parser');
const codex = require('../src/backends/codex');
const { textOf } = require('./helpers/turn-reports');

const FIXTURE = path.join(__dirname, 'fixtures', 'codex-session.jsonl');
const handle = { kind: 'file', path: FIXTURE };

// --- T-4.4: parser

test('parses the recon sample into the normalised row', () => {
  const row = parser.parseSession(handle);
  assert.ok(row, 'row produced');
  assert.strictEqual(row.sessionId, '019f081a-8834-7342-8741-30624c553c1c', 'id from session_meta');
  assert.strictEqual(row.backendId, 'codex');
  assert.strictEqual(row.cwd, 'D:\\Example\\demo', 'cwd from session_meta (project grouping key)');
  assert.strictEqual(row.startedAt, '2026-06-27T10:03:04.019Z');
});

test('model comes from the LAST turn_context', () => {
  const row = parser.parseSession(handle);
  assert.strictEqual(row.model, 'gpt-5.5', 'last turn wins (not the first, gpt-5.4)');
});

test('tokens come from the LAST token_count total_token_usage (assigned, not summed)', () => {
  const row = parser.parseSession(handle);
  assert.strictEqual(row.inputTokens, 14425);
  assert.strictEqual(row.outputTokens, 267);
  assert.strictEqual(row.cacheReadTokens, 2432);
  assert.strictEqual(row.reasoningTokens, 77);
  assert.strictEqual(row.totalTokens, 14692);
  assert.strictEqual(row.contextWindow, 258400);
});

test('messageCount counts only response_item messages (not reasoning)', () => {
  const row = parser.parseSession(handle);
  // 2 user + 2 assistant messages; the `reasoning` item must not count
  assert.strictEqual(row.messageCount, 4);
  assert.strictEqual(row.userMessageCount, 2);
});

test('summary/firstPrompt is the first user prompt (searchable via FTS)', () => {
  const row = parser.parseSession(handle);
  assert.strictEqual(row.summary, 'Refactor the auth middleware and add tests');
  assert.strictEqual(row.firstPrompt, row.summary);
  assert.match(textOf(row), /token expiry edge case/);
});

test('the title skips Codex\'s injected AGENTS.md context and uses the real prompt', () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-title-')), 'rollout.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(tmp,
    line({ timestamp: '2026-06-27T10:00:00Z', type: 'session_meta', payload: { id: 'X1', cwd: 'D:\\p', timestamp: '2026-06-27T10:00:00Z' } }) +
    // Codex injects the project's AGENTS.md as the first "user" message — not a prompt.
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '# AGENTS.md instructions for D:\\p\n\n<INSTRUCTIONS>do things</INSTRUCTIONS>' }] } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Fix the failing auth test' }] } })
  );
  const row = parser.parseSession({ kind: 'file', path: tmp });
  assert.strictEqual(row.summary, 'Fix the failing auth test', 'injected context must not become the title');
});

test('injected context is not a user turn or prompt; a prompt that only mentions a tag, or carries an image, is (#713)', () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-count-')), 'rollout.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  const user = (text) => line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  const long = 'word '.repeat(3000);
  fs.writeFileSync(tmp,
    line({ timestamp: '2026-06-27T10:00:00Z', type: 'session_meta', payload: { id: 'X4', cwd: 'D:\\p', timestamp: '2026-06-27T10:00:00Z' } }) +
    user(`# AGENTS.md instructions for D:\\p\n\n${long}`) +
    user('<environment_context>\n  <cwd>D:\\p</cwd>\n</environment_context>') +
    user('<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>') +
    user(`<skill>\n<name>demo</name>\n${long}</skill>`) +
    user('<subagent_notification>\n{"status":"completed"}\n</subagent_notification>') +
    user('<recommended_plugins>\nHere is a list of plugins.\n</recommended_plugins>') +
    user('Why does <skill> appear in the log?') +
    user('<image name=[Image #1]>\n</image>\nwhat is on this picture'),
  );
  const row = parser.parseSession({ kind: 'file', path: tmp });
  assert.strictEqual(row.userMessageCount, 2);
  assert.ok(row.largestUserPromptWords < 20, `the injected texts set no prompt size (got ${row.largestUserPromptWords})`);
  assert.strictEqual(row.summary, 'Why does <skill> appear in the log?', 'the title is the first real prompt');
  assert.ok(parser.PARSER_SCHEMA_VERSION >= 8, 'stored rows are read again');
});

test('injected context is kept OUT of the search body (it is identical in every session of a project)', () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fts-')), 'rollout.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(tmp,
    line({ timestamp: '2026-06-27T10:00:00Z', type: 'session_meta', payload: { id: 'X3', cwd: 'D:\\p', timestamp: '2026-06-27T10:00:00Z' } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '# AGENTS.md instructions for D:\\p\n\nUSE_TABS_EVERYWHERE' }] } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Fix the auth test' }] } })
  );
  const row = parser.parseSession({ kind: 'file', path: tmp });
  assert.ok(!/USE_TABS_EVERYWHERE/.test(textOf(row)),
    'a term from the injected AGENTS.md must not make every Codex session of the project match');
  assert.match(textOf(row), /Fix the auth test/, 'the real prompt IS indexed');
});

test('a session with ONLY injected context still gets a title (fallback, not blank)', () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-title2-')), 'rollout.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(tmp,
    line({ timestamp: '2026-06-27T10:00:00Z', type: 'session_meta', payload: { id: 'X2', cwd: 'D:\\p', timestamp: '2026-06-27T10:00:00Z' } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '# AGENTS.md instructions for D:\\p' }] } })
  );
  const row = parser.parseSession({ kind: 'file', path: tmp });
  assert.match(row.summary, /AGENTS\.md/, 'falls back rather than showing an empty title');
});

test('the base_instructions system-prompt blob never reaches textContent', () => {
  const row = parser.parseSession(handle);
  assert.ok(!/HUGE SYSTEM PROMPT BLOB/.test(textOf(row)), 'base_instructions must be skipped');
});

test('a truncated final line (live append) is tolerated', () => {
  const row = parser.parseSession(handle);
  assert.ok(row, 'truncated tail line does not invalidate the file');
  assert.strictEqual(row.messageCount, 4, 'the incomplete message is not counted');
});

// --- incremental-parse contract (§5.10)

test('incremental re-read from a saved offset == a full read', () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-inc-')), 'rollout.jsonl');
  const all = fs.readFileSync(FIXTURE, 'utf8').split('\n').filter(Boolean);
  const head = all.slice(0, 8).join('\n') + '\n';
  const rest = all.slice(8).join('\n') + '\n';

  // first pass over the partial file
  fs.writeFileSync(tmp, head);
  const first = parser.parseSessionIncremental({ kind: 'file', path: tmp }, {}, null);
  assert.ok(first.parseState.offset > 0);
  assert.strictEqual(first.parseState.version, parser.PARSER_SCHEMA_VERSION);

  // append the rest, then resume from the saved offset
  fs.appendFileSync(tmp, rest);
  const second = parser.parseSessionIncremental({ kind: 'file', path: tmp }, {}, first.parseState);
  const full = parser.parseSession({ kind: 'file', path: tmp });

  assert.strictEqual(second.row.messageCount, full.messageCount);
  assert.strictEqual(second.row.model, full.model);
  assert.strictEqual(second.row.inputTokens, full.inputTokens);
  assert.strictEqual(second.row.totalTokens, full.totalTokens);
  assert.strictEqual(textOf(second.row), textOf(full));
  assert.strictEqual(second.row.summary, full.summary);
});

test('a fingerprint mismatch forces a full re-read (no stale row)', () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fp-')), 'rollout.jsonl');
  fs.copyFileSync(FIXTURE, tmp);
  const first = parser.parseSessionIncremental({ kind: 'file', path: tmp }, {}, null);
  // rewrite the file with different content at the same-ish size -> fingerprint no longer matches
  const bogus = { ...first.parseState, fingerprint: 'deadbeef'.repeat(5) };
  const second = parser.parseSessionIncremental({ kind: 'file', path: tmp }, {}, bogus);
  const full = parser.parseSession({ kind: 'file', path: tmp });
  assert.strictEqual(second.row.messageCount, full.messageCount, 'fell back to a full re-read');
});

test('a shrunk file forces a full re-read', () => {
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-shrink-')), 'rollout.jsonl');
  fs.copyFileSync(FIXTURE, tmp);
  const first = parser.parseSessionIncremental({ kind: 'file', path: tmp }, {}, null);
  const all = fs.readFileSync(FIXTURE, 'utf8').split('\n').filter(Boolean);
  fs.writeFileSync(tmp, all.slice(0, 6).join('\n') + '\n'); // shrink
  const second = parser.parseSessionIncremental({ kind: 'file', path: tmp }, {}, first.parseState);
  assert.ok(second.row.messageCount <= 2, 'row reflects the shrunk file, not stale state');
});

test('a schema-version bump drops the persisted state wholesale', () => {
  const stale = { version: parser.PARSER_SCHEMA_VERSION + 1, offset: 999999, fingerprint: 'x', state: {} };
  const res = parser.parseSessionIncremental(handle, {}, stale);
  const full = parser.parseSession(handle);
  assert.strictEqual(res.row.messageCount, full.messageCount, 'version mismatch -> full re-read');
});

// --- T-4.3: descriptor + buildLaunch + discovery

test('descriptor: codex is Axis-B, ready, monogram Cx, with its own configFields', () => {
  assert.strictEqual(codex.id, 'codex');
  assert.strictEqual(codex.axis, 'B');
  assert.strictEqual(codex.status, 'ready');
  assert.strictEqual(codex.monogram, 'Cx');
  // The full set Codex' own `--help` offers and we consider safe per session (#160). Pinned as a list
  // so that dropping one is a decision, not an accident — the Settings page is generated from it.
  const ids = codex.configFields.map(f => f.id);
  assert.deepStrictEqual(ids.sort(), [
    'addDirs', 'approvalMode', 'browserTools', 'configOverrides', 'contextTools', 'diffTool', 'discoveryTools', 'docsTools', 'effort', 'localProvider', 'model', 'oss', 'profile',
    'reviewTools', 'sandbox', 'search', 'sshTools', 'taskTools',
  ]);
});

// #617 — the two approval values the CLI stopped accepting. `-a untrusted` and `-a on-failure` both end
// the session at spawn with exit code 2 ("invalid value … for --ask-for-approval"), so a choice list that
// still offers them is a settings screen that hands out broken sessions. Named here rather than counted,
// because a count would pass again the moment somebody adds a different value back.
test('the Approval field offers only what the CLI still takes (#617)', () => {
  const approval = codex.configFields.find(f => f.id === 'approvalMode');
  assert.deepStrictEqual(approval.choices, ['on-request', 'never']);
  for (const dead of ['untrusted', 'on-failure']) {
    assert.equal(approval.choices.includes(dead), false, `${dead} is not a value codex-cli accepts`);
    assert.equal(codex.buildLaunch({ cwd: '/p', options: { approvalMode: dead } }).args.join(' '),
      `-a ${dead}`,
      'and buildLaunch still passes whatever it is given — the guard is the choice list plus the rewrite, ' +
      'not a filter at launch, which would only hide the stored value from the screen that shows it');
  }
});

test('a stored approval value the CLI retired declares what it becomes (#617)', () => {
  // The backend owns the answer; `src/app/settings.js` applies it to whichever scope holds the old value.
  // `on-request` for both: it is the strictest policy the CLI still has, and `untrusted` was stricter, so
  // the rewrite loosens what the user chose — taken because the alternative is a session that cannot start.
  const approval = codex.configFields.find(f => f.id === 'approvalMode');
  assert.deepStrictEqual(approval.retiredChoices, { 'untrusted': 'on-request', 'on-failure': 'on-request' });
  assert.equal(approval.retiredChoices.untrusted, approval.default,
    'and it lands on a value the field itself would have shown');
});

test('buildLaunch: new session uses argv spawnMode (no shell string)', () => {
  const l = codex.buildLaunch({ cwd: 'D:\\p', resume: false, sessionId: 'S1' });
  assert.strictEqual(l.command, 'codex');
  assert.strictEqual(l.spawnMode, 'argv', 'Codex spawns via clean argv — Windows shell quoting bites it');
  assert.deepStrictEqual(l.args, []);
});

test('buildLaunch: options map to Codex flags', () => {
  const l = codex.buildLaunch({
    resume: false, sessionId: 'S1',
    options: { model: 'gpt-5.5', approvalMode: 'on-request', sandbox: 'workspace-write' },
  });
  assert.deepStrictEqual(l.args, [
    '-m', 'gpt-5.5',
    '-a', 'on-request',
    '-s', 'workspace-write',
  ]);
});

test('buildLaunch: resume targets the recorded session id (binary-bound, §5.11)', () => {
  const l = codex.buildLaunch({ resume: true, sessionId: 'abc-123' });
  assert.deepStrictEqual(l.args, ['resume', 'abc-123']);
});

test('buildLaunch: fork targets the recorded parent id and keeps launch options', () => {
  const l = codex.buildLaunch({
    resume: false,
    sessionId: 'temp-1',
    forkFrom: 'parent-123',
    options: { model: 'gpt-5.5', approvalMode: 'never', sandbox: 'read-only' },
  });
  assert.deepStrictEqual(l.args, [
    'fork', 'parent-123',
    '-m', 'gpt-5.5',
    '-a', 'never',
    '-s', 'read-only',
  ]);
});

test('buildLaunch: forkFrom via options is honoured too', () => {
  const l = codex.buildLaunch({ resume: false, sessionId: 'temp-2', options: { forkFrom: 'parent-456' } });
  assert.deepStrictEqual(l.args, ['fork', 'parent-456']);
});

test('discoverSessions recurses the date-bucketed rollout tree', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
  const day = path.join(home, 'sessions', '2026', '06', '27');
  fs.mkdirSync(day, { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(day, 'rollout-2026-06-27T10-03-04-019f081a.jsonl'));
  fs.writeFileSync(path.join(day, 'not-a-rollout.jsonl'), '{}\n'); // must be ignored

  codex.setHome(home);
  const handles = codex.discoverSessions();
  assert.strictEqual(handles.length, 1, 'only rollout-*.jsonl files are sessions');
  assert.strictEqual(handles[0].kind, 'file');
  assert.match(handles[0].path, /rollout-/);
});

test('watchTargets returns the sessions root as a dir target', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-w-'));
  codex.setHome(home);
  const t = codex.watchTargets();
  assert.strictEqual(t[0].kind, 'dir');
  assert.match(t[0].path, /sessions$/);
});

// --- T-4.5: state derivation from the rollout tail

test('deriveState: task_started -> busy, task_complete -> idle', () => {
  const st = parser.createParseState();
  parser.applyLine(st, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }));
  assert.strictEqual(codex.deriveState(st), 'busy');
  parser.applyLine(st, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }));
  assert.strictEqual(codex.deriveState(st), 'idle');
});

test('deriveState: a session with no task event yet is idle', () => {
  assert.strictEqual(codex.deriveState(parser.createParseState()), 'idle');
});

// The LIVE signal: Codex emits no OSC title, so busy/idle is read from the rollout file's tail.

test('deriveStateFromFileTail: last task event in the file wins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tail-'));
  const f = path.join(dir, 'rollout.jsonl');
  const line = (t) => JSON.stringify({ type: 'event_msg', payload: { type: t } }) + '\n';

  fs.writeFileSync(f, line('task_started'));
  assert.strictEqual(codex.deriveStateFromFileTail(f), 'busy');

  fs.appendFileSync(f, line('task_complete'));
  assert.strictEqual(codex.deriveStateFromFileTail(f), 'idle');

  // a new turn begins -> busy again
  fs.appendFileSync(f, line('task_started'));
  assert.strictEqual(codex.deriveStateFromFileTail(f), 'busy');
});

test('deriveStateFromFileTail: ignores a truncated tail line and unrelated events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-tail2-'));
  const f = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(f,
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n' +
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {} } }) + '\n' +
    '{"type":"event_msg","payl');   // live append, mid-write
  assert.strictEqual(codex.deriveStateFromFileTail(f), 'busy', 'token_count is not a task event');
});

test('deriveStateFromFileTail: an unreadable file returns null (state left untouched)', () => {
  assert.strictEqual(codex.deriveStateFromFileTail('D:\\nope\\missing.jsonl'), null);
});

// --- #511: a turn interrupted with Esc ends the turn, and no task_complete ever follows

test('deriveState: turn_aborted ends the turn, in the parse state and in the tail', () => {
  const st = parser.createParseState();
  parser.applyLine(st, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }));
  assert.strictEqual(codex.deriveState(st), 'busy');
  parser.applyLine(st, JSON.stringify({
    type: 'event_msg',
    payload: { type: 'turn_aborted', reason: 'interrupted', duration_ms: 3980 },
  }));
  assert.strictEqual(st.lastTaskEvent, 'turn_aborted', 'the parser records it like the other two');
  assert.strictEqual(codex.deriveState(st), 'idle');

  // The array form reads the same vocabulary.
  assert.strictEqual(codex.deriveState(['task_started', 'turn_aborted']), 'idle');
  assert.strictEqual(codex.deriveState(['task_complete', 'task_started']), 'busy');
});

test('deriveStateFromFileTail: an interrupted turn reads idle, not busy for ever', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-abort-'));
  const f = path.join(dir, 'rollout.jsonl');
  const line = (payload) => JSON.stringify({ type: 'event_msg', payload }) + '\n';

  fs.writeFileSync(f, line({ type: 'task_started' }));
  assert.strictEqual(codex.deriveStateFromFileTail(f), 'busy');
  fs.appendFileSync(f, line({ type: 'turn_aborted', reason: 'interrupted' }));
  assert.strictEqual(codex.deriveStateFromFileTail(f), 'idle',
    'the interrupt is the end of the turn — nothing else is coming for it');
});

test('#511: error and shutdown_complete are NOT turn ends', () => {
  // Both were checked against the rollouts on hand: a task_complete follows every `error`, and
  // `shutdown_complete` is never written to a rollout at all. Treating either as an end would announce
  // idle while Codex is still working.
  const { isTurnEvent } = require('../src/backends/codex/state');
  assert.strictEqual(isTurnEvent('turn_aborted'), true);
  assert.strictEqual(isTurnEvent('error'), false);
  assert.strictEqual(isTurnEvent('shutdown_complete'), false);

  const st = parser.createParseState();
  parser.applyLine(st, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }));
  parser.applyLine(st, JSON.stringify({ type: 'event_msg', payload: { type: 'error', message: 'x' } }));
  assert.strictEqual(codex.deriveState(st), 'busy', 'an error inside a turn does not end it');
  parser.applyLine(st, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }));
  assert.strictEqual(codex.deriveState(st), 'idle');
});

// --- D10: identity adoption. Codex names its own session, so the id we launch under is NOT the id it
// records. matchLiveSession is how the main process finds the rollout belonging to a session it just
// spawned. Getting this wrong steals another session's rollout — so it is worth testing directly.

// The RESUME half: a resumed session continues an EXISTING rollout, which matchLiveSession rejects
// (it only accepts records born after the spawn). liveRefFor claims it by the id we already hold.
test('liveRefFor: a resumed session finds its own rollout by id, whatever its age', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-resume-'));
  const day = path.join(home, 'sessions', '2026', '06', '27');
  fs.mkdirSync(day, { recursive: true });
  const id = '019f081a-8834-7342-8741-30624c553c1c';
  fs.copyFileSync(FIXTURE, path.join(day, `rollout-2026-06-27T10-00-00-${id}.jsonl`));
  codex.setHome(home);

  assert.match(codex.liveRefFor(id), /rollout-2026-06-27T10-00-00-.*\.jsonl$/);
  // A brand-new session runs under an id we example — it must claim nothing and fall through to
  // correlation, or it would adopt a stranger's rollout.
  assert.strictEqual(codex.liveRefFor('11111111-2222-4333-8444-555555555555'), null);
  assert.strictEqual(codex.liveRefFor(null), null);
});

test('matchLiveSession: finds the rollout for a session we just launched in this cwd', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live-'));
  const day = path.join(home, 'sessions', '2026', '06', '27');
  fs.mkdirSync(day, { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(day, 'rollout-a.jsonl'));
  codex.setHome(home);

  const match = codex.matchLiveSession({ cwd: 'D:\\Example\\demo', sinceMs: 0, claimed: new Set() });
  assert.ok(match, 'found the rollout');
  assert.strictEqual(match.sessionId, '019f081a-8834-7342-8741-30624c553c1c', 'the id CODEX chose, not ours');
  assert.match(match.ref, /rollout-a\.jsonl$/);
});

// #209: the rollout NAME carries the start time, so an old rollout is rejected before it is stat'd. This
// drives Codex' own birthHint regex end-to-end through the real descriptor (the hook itself is internal
// to the file-store closure — what matters is that the name is read correctly).
test('matchLiveSession: an old rollout is rejected by its NAME, without a stat (#209)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hint-'));
  const day = path.join(home, 'sessions', '2024', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  // The file is written NOW, so its real birth is post-spawn and a stat would accept it. Only the name
  // says 2024. If it still matched, the birthHint never ran.
  fs.copyFileSync(FIXTURE, path.join(day, 'rollout-2024-01-02T10-00-00-019f081a-8834-7342-8741-30624c553c1c.jsonl'));
  codex.setHome(home);

  assert.strictEqual(
    codex.matchLiveSession({ cwd: 'D:\\Example\\demo', sinceMs: Date.now(), claimed: new Set() }), null,
    'a rollout the name dates to 2024 is not the session we just spawned');

  // Control: the same fixture under a name dated NOW is still found — the hint rejects the old, not everything.
  const today = new Date();
  const stamp = `${today.getUTCFullYear()}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-${String(today.getUTCDate()).padStart(2, '0')}T${String(today.getUTCHours()).padStart(2, '0')}-00-00`;
  fs.copyFileSync(FIXTURE, path.join(day, `rollout-${stamp}-019f081a-8834-7342-8741-30624c553c1c.jsonl`));
  const match = codex.matchLiveSession({ cwd: 'D:\\Example\\demo', sinceMs: Date.now() - 60_000, claimed: new Set() });
  assert.ok(match, 'a rollout named for today is still correlated (control)');
});

test('matchLiveSession: never hands the same rollout to two sessions', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live2-'));
  const day = path.join(home, 'sessions', '2026', '06', '27');
  fs.mkdirSync(day, { recursive: true });
  const first = path.join(day, 'rollout-a.jsonl');
  fs.copyFileSync(FIXTURE, first);
  codex.setHome(home);

  // Session A claimed it; session B must not be given the same file.
  const match = codex.matchLiveSession({ cwd: 'D:\\Example\\demo', sinceMs: 0, claimed: new Set([first]) });
  assert.strictEqual(match, null, 'a claimed rollout is never re-handed out');
});

// #734: a terminal left at its prompt has no rollout, and the one a pipe-driven session starts beside it is not its own.
test('matchLiveSession: a rollout the native backend started is never a terminal session\'s', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live4-'));
  const day = path.join(home, 'sessions', '2026', '06', '27');
  fs.mkdirSync(day, { recursive: true });
  const { THREAD_SOURCE } = require('../src/backends/codex/transport-marker');
  const write = (id, source) => fs.writeFileSync(path.join(day, `rollout-${id}.jsonl`),
    fs.readFileSync(FIXTURE, 'utf8').split('\n').map((l) => {
      if (!l.includes('"session_meta"')) return l;
      const o = JSON.parse(l);
      return JSON.stringify({ ...o, payload: { ...o.payload, id, thread_source: source } });
    }).join('\n'));
  codex.setHome(home);
  const match = () => codex.matchLiveSession({ cwd: 'D:\\Example\\demo', sinceMs: 0, claimed: new Set() });

  write('native', THREAD_SOURCE);
  assert.strictEqual(match(), null);
  write('terminal', 'user');
  assert.strictEqual(match().sessionId, 'terminal', 'its own is found beside it');
  assert.match(codex.liveRefFor('native'), /rollout-native\.jsonl$/, 'and a native thread resumed in a terminal by its id');
});

test('matchLiveSession: ignores a rollout from a different project', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live3-'));
  const day = path.join(home, 'sessions', '2026', '06', '27');
  fs.mkdirSync(day, { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(day, 'rollout-a.jsonl'));   // its cwd is D:\Example\demo
  codex.setHome(home);

  const match = codex.matchLiveSession({ cwd: 'D:\\Example\\somewhere-else', sinceMs: 0, claimed: new Set() });
  assert.strictEqual(match, null, 'a rollout from another project is not ours');
});

test('matchLiveSession: ignores a rollout that predates the launch', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live4-'));
  const day = path.join(home, 'sessions', '2026', '06', '27');
  fs.mkdirSync(day, { recursive: true });
  fs.copyFileSync(FIXTURE, path.join(day, 'rollout-a.jsonl'));
  codex.setHome(home);

  // sinceMs far in the future -> nothing can belong to this launch.
  const match = codex.matchLiveSession({ cwd: 'D:\\Example\\demo', sinceMs: Date.now() + 3600_000, claimed: new Set() });
  assert.strictEqual(match, null, 'an older rollout belongs to a previous session, not this one');
});

test('#283 liveState gate: the rollout tail is re-read only when its signature changes', () => {
  const { deriveStateFromFileTailGated, _clearStateCache } = require('../src/backends/codex/state');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-gate-'));
  const p = path.join(dir, 'rollout.jsonl');
  try {
    let busy = JSON.stringify({ payload: { type: 'task_started' } }) + '\n';
    let idle = JSON.stringify({ payload: { type: 'task_complete' } }) + '\n';
    while (busy.length < idle.length) busy += ' ';   // trailing filler lines the parser ignores, so an
    while (idle.length < busy.length) idle += ' ';   // in-place swap keeps the byte size identical

    fs.writeFileSync(p, busy);
    const t0 = new Date(Math.floor(Date.now() / 1000) * 1000 - 2000);   // whole second -> exact restore
    fs.utimesSync(p, t0, t0);
    _clearStateCache();
    assert.strictEqual(deriveStateFromFileTailGated(p), 'busy', 'task_started -> busy');

    fs.writeFileSync(p, idle);                        // content now says idle...
    fs.utimesSync(p, t0, t0);                         // ...but the (mtime, size) signature is unchanged
    assert.strictEqual(deriveStateFromFileTailGated(p), 'busy', 'signature unchanged -> cached, no re-read');

    const t1 = new Date(t0.getTime() + 5000);
    fs.utimesSync(p, t1, t1);                         // signature moves -> re-read
    assert.strictEqual(deriveStateFromFileTailGated(p), 'idle', 'signature changed -> re-read -> idle');
  } finally {
    _clearStateCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- #492: Codex' own internal subagents write rollouts into the same directory

// A guardian review header, trimmed to the fields that decide it (a real one also carries the whole
// judging system prompt in `base_instructions`).
function guardianHeader(overrides = {}) {
  return {
    timestamp: '2026-08-31T10:29:39.614Z',
    type: 'session_meta',
    payload: {
      session_id: 'PARENT-1',
      id: 'GUARDIAN-1',
      parent_thread_id: 'PARENT-1',
      timestamp: '2026-08-31T10:28:56.946Z',
      cwd: 'D:\\Example\\demo',
      originator: 'codex-tui',
      cli_version: '0.151.0',
      source: { subagent: { other: 'guardian' } },
      thread_source: 'guardian_review',
      ...overrides,
    },
  };
}

function writeRollout(name, header) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-internal-'));
  const p = path.join(dir, name);
  const line = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(p,
    line(header) +
    line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'judge this action' }] } }) +
    line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'allow' }] } }));
  return p;
}

test('#492 a guardian review rollout is not a session', () => {
  const p = writeRollout('rollout-guardian.jsonl', guardianHeader());
  assert.strictEqual(parser.parseSession({ kind: 'file', path: p }), null,
    'an internal review subagent never started a session the user can resume');
});

test('#492 the subagent source alone is enough — the kind name is not a list to maintain', () => {
  const p = writeRollout('rollout-other.jsonl',
    guardianHeader({ thread_source: 'some_future_review', source: { subagent: { other: 'whatever' } } }));
  assert.strictEqual(parser.parseSession({ kind: 'file', path: p }), null);
});

test('#492 a rollout with no subagent marker is still a session', () => {
  const p = writeRollout('rollout-user.jsonl', {
    timestamp: '2026-08-31T10:29:39.614Z',
    type: 'session_meta',
    payload: { id: 'USER-1', cwd: 'D:\\Example\\demo', timestamp: '2026-08-31T10:28:56.946Z' },
  });
  const row = parser.parseSession({ kind: 'file', path: p });
  assert.ok(row, 'the guard must not swallow ordinary rollouts');
  assert.strictEqual(row.sessionId, 'USER-1');
});

// --- #734: the marker that says a thread was started over app-server

const userHeader = (source) => ({
  timestamp: '2026-11-24T10:00:00.000Z',
  type: 'session_meta',
  payload: { id: 'NATIVE-1', cwd: 'D:\\Example\\demo', timestamp: '2026-11-24T10:00:00.000Z', originator: 'x', source: 'vscode', ...(source === undefined ? {} : { thread_source: source }) },
});

test('#734 a rollout started over app-server carries its transport; every other one carries none', () => {
  const { THREAD_SOURCE, TRANSPORT } = require('../src/backends/codex/transport-marker');
  const of = (source) => parser.parseSession({ kind: 'file', path: writeRollout('rollout-native.jsonl', userHeader(source)) }).transport;
  assert.strictEqual(of(THREAD_SOURCE), TRANSPORT);
  for (const other of ['user', 'Switchboard', { custom: THREAD_SOURCE }, null, undefined]) {
    assert.strictEqual(of(other), null, `thread_source ${JSON.stringify(other)}`);
  }
});

test('#734 the marker does not make an internal rollout a session', () => {
  const p = writeRollout('rollout-native-sub.jsonl', guardianHeader({ thread_source: 'switchboard' }));
  assert.strictEqual(parser.parseSession({ kind: 'file', path: p }), null);
});

test('#734 an append keeps the transport', () => {
  const p = writeRollout('rollout-native-inc.jsonl', userHeader('switchboard'));
  const first = parser.parseSessionIncremental({ kind: 'file', path: p });
  assert.strictEqual(first.row.transport, 'rpc');
  fs.appendFileSync(p, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'in the terminal' }] } }) + '\n');
  const next = parser.parseSessionIncremental({ kind: 'file', path: p }, {}, first.parseState);
  assert.strictEqual(next.row.messageCount, 3);
  assert.strictEqual(next.row.transport, 'rpc');
});

test('#492 the incremental read declares the file internal, so an indexed row can be reconciled away', () => {
  const p = writeRollout('rollout-inc.jsonl', guardianHeader());
  const res = parser.parseSessionIncremental({ kind: 'file', path: p });
  assert.strictEqual(res.row, null);
  assert.strictEqual(res.internal, true, 'the scan may only forget a file the backend declared internal');

  const ok = parser.parseSessionIncremental({ kind: 'file', path: FIXTURE });
  assert.ok(ok.row, 'a real session still parses');
  assert.strictEqual(ok.internal, false, 'and it is never declared internal');
});

test('#492 the scan drops the already-indexed row for a file that turned out to be internal', () => {
  const { parseBackendSessions } = require('../src/backends/parse');
  const p = writeRollout('rollout-scan.jsonl', guardianHeader());
  const reply = parseBackendSessions(codex, {
    handles: [{ kind: 'file', path: p }],
    // What an older parser (v4) left behind: the guardian rollout indexed as a session of its own.
    cachedByFile: new Map([[p, { sessionId: 'GUARDIAN-1', filePath: p, modified: 'stale', parserVersion: 1 }]]),
    cachedById: new Map(),
  });
  assert.deepStrictEqual(reply.sessions, [], 'nothing to index');
  assert.ok(!reply.seenFiles.includes(p),
    'the file must not count as seen, or the reconcile keeps the stale row forever');
});

// --- #229: a forked rollout carries the session it came from

// A fork header as `codex fork` writes it, MEASURED against cli 0.153.2: `forked_from_id` names the
// session the fork started from, and `session_id`/`id` are the fork's own.
function forkHeader(overrides = {}) {
  return {
    timestamp: '2026-09-10T08:39:59.000Z',
    type: 'session_meta',
    payload: {
      session_id: 'FORK-1',
      id: 'FORK-1',
      forked_from_id: 'ROOT-1',
      timestamp: '2026-09-10T08:39:59.000Z',
      cwd: 'D:\\Example\\demo',
      originator: 'codex_exec',
      cli_version: '0.153.2',
      source: 'exec',
      thread_source: 'user',
      ...overrides,
    },
  };
}

test('#229 a forked rollout exposes the session it was forked from', () => {
  const p = writeRollout('rollout-fork.jsonl', forkHeader());
  const row = parser.parseSession({ kind: 'file', path: p });
  assert.ok(row, 'a fork IS a session (unlike an internal subagent rollout)');
  assert.strictEqual(row.sessionId, 'FORK-1');
  assert.strictEqual(row.lineageParentRef, 'ROOT-1', 'the header link is carried on the row, verbatim');
});

test('#229 a rollout with no fork header carries no parent ref', () => {
  const p = writeRollout('rollout-plain.jsonl', forkHeader({ forked_from_id: undefined }));
  const row = parser.parseSession({ kind: 'file', path: p });
  assert.strictEqual(row.lineageParentRef, null, 'absent, not undefined — the sink reads a null');
});

test('#229 the descriptor turns the ref into a hard fork link', () => {
  const p = writeRollout('rollout-fork-desc.jsonl', forkHeader());
  const row = parser.parseSession({ kind: 'file', path: p });
  assert.deepStrictEqual(codex.resolveLineage(row), { lineageParentId: 'ROOT-1', lineageKind: 'fork' },
    'Codex states the link itself, so it is hard — never the soft /clear kind');
  assert.strictEqual(codex.resolveLineage({ lineageParentRef: null }), null);
});

// `parent_thread_id` is a DIFFERENT relation: it marks a subagent thread. Asserting only that such a
// rollout is not a session would pass even if lineage DID read the field, so the row that pins it is a
// header carrying `parent_thread_id` while being nobody's subagent — which is the shape a future Codex
// could write.
test('#229 parent_thread_id is never read as lineage, even where the rollout IS a session', () => {
  const p = writeRollout('rollout-parent-thread.jsonl',
    forkHeader({ forked_from_id: undefined, parent_thread_id: 'SPAWNER-1' }));
  const row = parser.parseSession({ kind: 'file', path: p });
  assert.ok(row, 'no subagent source, so this rollout is a session');
  assert.strictEqual(row.lineageParentRef, null, 'and its parent_thread_id is not a lineage link');
});

// MEASURED, and the reason the read is gated: `forked_from_id` is NOT fork-exclusive. A spawned subagent
// thread carries it too, naming its spawner — half the occurrences in a real store were exactly that. If
// the parser read it there, a subagent would fold under the session it was spawned for and the link would
// be presented as a recorded fork.
test('#229 a spawned subagent thread carries the same field and still yields no session', () => {
  const p = writeRollout('rollout-subagent-fork.jsonl', guardianHeader({
    thread_source: 'subagent',
    source: { subagent: { thread_spawn: { parent_thread_id: 'PARENT-1', depth: 1 } } },
    forked_from_id: 'PARENT-1',
  }));
  assert.strictEqual(parser.parseSession({ kind: 'file', path: p }), null,
    'a spawned thread is not a session, whatever it stamps in its header');
});

test('#229 the fork stamp is not read on a subagent header, gate and drop independently', () => {
  const st = parser.createParseState();
  parser.applyLine(st, JSON.stringify({
    type: 'session_meta',
    payload: {
      session_id: 'SUB-1', id: 'SUB-1',
      forked_from_id: 'PARENT-1',
      parent_thread_id: 'PARENT-1',
      cwd: 'D:\\Example\\demo',
      source: { subagent: { thread_spawn: { parent_thread_id: 'PARENT-1', depth: 1 } } },
      thread_source: 'subagent',
    },
  }));
  assert.strictEqual(st.internal, true);
  assert.strictEqual(st.lineageParentRef, null,
    'the day such a rollout stops being dropped, it must still arrive without a parent');
});

test('#229 an incremental resume from a saved offset keeps the fork link', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fork-inc-'));
  const p = path.join(dir, 'rollout.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(p, line(forkHeader())
    + line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'hi' }] } }));
  const first = parser.parseSessionIncremental({ kind: 'file', path: p }, {}, null);
  assert.strictEqual(first.row.lineageParentRef, 'ROOT-1');

  fs.appendFileSync(p, line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'ok' }] } }));
  const second = parser.parseSessionIncremental({ kind: 'file', path: p }, {}, first.parseState);
  assert.strictEqual(second.row.lineageParentRef, 'ROOT-1',
    'the header is behind the saved offset, so the link has to live in the parse state');
});
