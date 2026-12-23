'use strict';
// The context window Claude Code reports in its hooks (#931, spec 28): read, kept per session, and preferred to the inference.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readContextReport, applyReport, resolveClaudeVariant } = require('../src/backends/claude/model-windows');
const { createContextReport } = require('../src/app/context-report');
const { createContextWindowResolver } = require('../src/index/context-window');
const { readReportedWindow } = require('../src/db/reported-window-record');
const { readSessionFlow } = require('../src/backends/claude/flow-reader');
const { validateSnapshot } = require('../src/shared/flow-snapshot');

// The fields as measured on CLI 2.1.357 (`Stop`).
const stop = (model, size) => ({ hook_event_name: 'Stop', session_id: 's1', model, context_window: { context_window_size: size } });

test('a payload is read only where it names a Claude model and a size', () => {
  assert.deepEqual(readContextReport(stop('claude-haiku-5-5', 1000000)), { model: 'claude-haiku-5-5', windowTokens: 1000000 });
  assert.deepEqual(readContextReport(stop('claude-opus-4-6-20260205[1m]', 1000000)), { model: 'claude-opus-4-6', windowTokens: 1000000 });
  for (const bad of [null, {}, { model: 'claude-opus-5' }, stop('other-model', 200000), stop('claude-opus-5', 0), stop('claude-opus-5', '1000000')]) assert.equal(readContextReport(bad), null);
});

test('a report as new as the last entry decides; an older one never makes a badge false', () => {
  const AT = Date.parse('2026-12-23T10:00:00.000Z');
  const small = { model: 'claude-opus-4-6', windowTokens: 200000, at: AT };
  const large = { ...small, windowTokens: 1000000 };
  const decide = (over, specs = []) => {
    const row = { lastModel: 'claude-opus-4-6', lastInputTokens: 170000, lastEntryAt: '2026-12-23T10:00:00.100Z', ...over };
    const v = applyReport(row, resolveClaudeVariant(row, specs));
    return [v.windowTokens, v.source];
  };
  const LATER = '2026-12-23T10:05:00.000Z';
  assert.deepEqual(decide({ reportedWindow: large }), [1000000, 'reported'], 'a 1M variant picked where the transcript does not say so');
  assert.deepEqual(decide({ reportedWindow: small }, ['claude-opus-4-6[1m]']), [200000, 'reported'], 'a configured spec that did not reach the session');
  assert.deepEqual(decide({ reportedWindow: small, lastModelSpec: 'claude-opus-4-6[1m]' }), [1000000, 'transcript-spec'], 'it may have been typed right after the turn');
  assert.deepEqual(decide({ reportedWindow: small, lastEntryAt: LATER }, ['claude-opus-4-6[1m]']), [1000000, 'configured-spec'], 'resumed with the 1M variant');
  assert.deepEqual(decide({ reportedWindow: large, lastEntryAt: LATER }), [1000000, 'reported'], 'the next turn is running');
  assert.deepEqual(decide({ reportedWindow: large, lastEntryAt: LATER, lastModelSpec: 'claude-opus-4-6' }), [200000, 'transcript-spec'], 'a switch decides at once (E9)');
  assert.deepEqual(decide({ reportedWindow: large, lastModel: 'claude-sonnet-4-5' }), [200000, 'model'], 'another model');
  assert.deepEqual(decide({ reportedWindow: small, lastInputTokens: 300000 }), [1000000, 'floor'], 'did not fit');
  assert.deepEqual(decide({ reportedWindow: large, lastEntryAt: null }), [1000000, 'reported'], 'no time to compare: the larger one');
  assert.deepEqual(decide({}), [200000, 'model'], 'an older CLI: as before');
  const same = { lastModel: 'claude-haiku-5-5', lastInputTokens: 10, lastEntryAt: LATER, reportedWindow: { model: 'claude-haiku-5-5', windowTokens: 1000000, at: AT } };
  assert.equal(applyReport(same, resolveClaudeVariant(same, [])).reportedAt, AT, 'the flow still hears that it was reported');
});

test('a report is kept once, told once, and a backend without the hook or a throwing store changes nothing', () => {
  const kept = new Map();
  let told = 0;
  let now = 100;
  const make = (over) => createContextReport({ now: () => now, backendOf: () => ({ readContextReport }), load: (id) => kept.get(id) || null, save: (id, v) => kept.set(id, v), notifyChanged: () => { told++; }, ...over });
  const r = make();
  assert.equal(r.note('s0', stop('claude-haiku-5-5', 1000000)), true);
  now = 200;
  assert.equal(r.note('s0', stop('claude-haiku-5-5', 1000000)), false);
  assert.equal(kept.get('s0').at, 200, 'the time moves on');
  told = 0;
  assert.deepEqual([r.note('s1', stop('claude-haiku-5-5', 1000000)), r.note('s1', stop('claude-haiku-5-5', 1000000)), r.note('s1', { hook_event_name: 'UserPromptSubmit' })], [true, false, false]);
  assert.equal(told, 1);
  assert.equal(make({ backendOf: () => null }).note('s2', stop('claude-haiku-5-5', 1)), false);
  assert.equal(make({ save: () => { throw new Error('locked'); } }).note('s3', stop('claude-haiku-5-5', 1)), false);
});

test('the resolver hands the report to the descriptor, for the badge and for the flow', async () => {
  const seen = [];
  const backend = { id: 'x', contextWindow: (row) => { seen.push(row.reportedWindow); return null; }, contextWindowAsync: async (row) => { seen.push(row.reportedWindow); return null; } };
  const report = { model: 'm', windowTokens: 5, at: 1 };
  const r = createContextWindowResolver(() => null, { reportedWindowOf: (id) => (id === 'a' ? report : null) });
  const stored = { sessionId: 'a' };
  r.windowOf(stored, backend);
  await r.windowOfAsync(stored, backend);
  r.windowOf({ sessionId: 'b' }, backend);
  assert.deepEqual(seen, [report, report, undefined]);
  assert.equal(stored.reportedWindow, undefined, 'the stored row is not changed');
  assert.deepEqual(readReportedWindow(JSON.stringify(report)), report);
  for (const bad of [null, '', '{', '{"model":"m"}', '{"model":"m","windowTokens":-1,"at":1}', '{"model":"m","windowTokens":5}']) assert.equal(readReportedWindow(bad), null);
});

test('the flow states a reported window as measured, and drops the limitation only when nothing is inferred', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-report-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const flow = async (models, windowHint) => {
    const file = path.join(dir, 't.jsonl');
    fs.writeFileSync(file, models.flatMap((model, i) => [
      { type: 'user', uuid: `u${i}`, timestamp: `2026-12-23T10:0${i}:00.000Z`, message: { role: 'user', content: 'go' } },
      { type: 'assistant', uuid: `a${i}`, timestamp: `2026-12-23T10:0${i}:05.000Z`, message: { id: `m${i}`, role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 1 } } },
    ]).map((l) => JSON.stringify(l)).join('\n'));
    const snap = await readSessionFlow([{ sourceId: 'main', role: 'transcript', laneHint: 'main', file }], { windowHint });
    assert.deepEqual(validateSnapshot(snap).errors, []);
    return { basis: snap.steps.filter((s) => s.checkpoint).map((s) => s.checkpoint.window.basis), cap: snap.capabilities.contextCheckpoints.state, inferred: snap.limitations.some((l) => l.id === 'window-inferred') };
  };
  const at = (time) => Date.parse(`2026-12-23T${time}.000Z`);
  const hint = (model, when = '10:09:00') => ({ windowTokens: 1000000, model, reportedAt: at(when) });
  assert.deepEqual(await flow(['claude-haiku-5-5', 'claude-haiku-5-5'], hint('claude-haiku-5-5')), { basis: ['measured', 'measured'], cap: 'yes', inferred: false });
  const mixed = { cap: 'partial', inferred: true };
  assert.deepEqual(await flow(['claude-opus-4-6', 'claude-opus-4-6'], hint('claude-opus-4-6')), { basis: ['estimated', 'measured'], ...mixed }, 'an earlier request may have run on the other variant');
  assert.deepEqual(await flow(['claude-opus-4-6', 'claude-opus-4-6'], hint('claude-opus-4-6', '10:00:30')), { basis: ['measured', 'estimated'], ...mixed }, 'a request after the report is not covered');
  assert.deepEqual(await flow(['claude-new-9', 'claude-new-9'], hint('claude-new-9')), { basis: ['estimated', 'measured'], ...mixed }, 'a model the table does not know');
  assert.deepEqual(await flow(['claude-haiku-5-5'], { windowTokens: 1000000, model: 'claude-haiku-5-5' }), { basis: ['estimated'], ...mixed });
});

test('the store keeps the report beside the session and a deliberate delete takes it away', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-report-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = require('node:child_process').execFileSync(process.execPath, ['-e', `
    const db = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'db', 'db.js'))});
    const v = { model: 'm', windowTokens: 5, at: 7 };
    db.setReportedWindow('s1', v);
    const kept = db.getReportedWindow('s1');
    db.deleteChangesStateForSession('s1');
    console.log(JSON.stringify([kept, db.getReportedWindow('s1'), db.getReportedWindow('none')]));
    db.closeDb();`], { env: { ...process.env, SWITCHBOARD_DATA_DIR: dir }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.trim().split('\n').pop()), [{ model: 'm', windowTokens: 5, at: 7 }, null, null]);
});
