'use strict';
// #964 (spec 57), the judging half: the tools a check's session hands its lists over with, and the run they feed, with a fake session.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const tools = require('../src/servers/check-tools');
const checkRun = require('../src/app/check-run');
const changes = require('../src/app/check-changes');
const { checkTargets, checkTargetsOff } = require('../src/backends/review-targets');

const PROJECT = path.join(os.tmpdir(), 'check-run-project');
const OUTSIDE = path.join(os.tmpdir(), 'elsewhere', 'CLAUDE.md');
const measured = (always) => ({
  ok: true, references: [{ path: 'A.md', line: 3, kind: 'path', target: 'gone/x.js' }], duplicates: [],
  clis: [{ cli: { key: 'a', label: 'A' }, totals: { always, global: 1, project: 2, onDemand: 3 }, files: [{ path: 'A.md', scope: 'project', kind: 'instructions', load: 'always', tokens: 9, demandTokens: 0 }] }],
});

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-data-'));
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

function setup({ target = { id: 'x', label: 'X', options: { gate: 'read' }, applyMode: 'edits', recordMode: 'asks', fields: [], plainEdit: (input) => !(input && input.runs), doing: (e) => e.does || null }, project = PROJECT } = {}) {
  const h = { rows: new Map(), sent: [], modes: [], told: 0, up: new Set(), always: 100, id: 's1', sendFails: false };
  changes.init({ dataDir: DATA, log: { warn() {}, info() {} } });
  checkRun.init({
    measure: async () => measured(h.always), targets: () => (target ? [target] : []), targetsOff: () => [{ label: 'X', owner: '', mode: '', missing: false }],
    getSetting: (k) => (h.rows.has(k) ? JSON.parse(h.rows.get(k)) : null), setSetting: (k, v) => h.rows.set(k, JSON.stringify(v)),
    agentRpc: {
      observe: (id, observer) => { h.observer = observer; },
      activityOf: () => h.now || null, answerAsk: async (id, ask, given) => { h.answered = [ask, given]; return { ok: true }; }, dropHeld: (id, held) => { h.dropped = held; return { ok: true }; },
      abortTurn: async () => { h.aborts = (h.aborts || 0) + 1; h.edge('idle'); return { ok: !h.abortFails }; },
      setMode: async (id, mode) => { h.modes.push(mode); return { ok: !h.modeFails }; },
      sendTurn: async (id, { text }) => { if (h.onSend) await h.onSend(); if (h.sendFails) return { ok: false, error: 'busy' }; h.sent.push(text); return { ok: true, ...(h.held ? { held: h.held } : {}) }; },
    },
    isRunning: (id) => h.up.has(id), notifyChanged: () => { h.told += 1; }, log: { warn() {}, info() {} },
  });
  h.start = async (choice) => {
    const ready = await checkRun.prepare(project, choice);
    h.up.add(h.id);
    h.check = checkRun.forSession({ tag: `t-${h.id}`, projectPath: project, sessionId: ((id) => () => id)(h.id), isNew: true });
    return ready;
  };
  h.call = async (name, args) => { const r = await tools.run(name, args, { check: h.check }); return { error: !!r.isError, text: r.content[0].text }; };
  h.edge = (edge, quiet) => checkRun.track({ edge, quiet, handle: { tag: `t-${h.id}` } });
  h.run = () => checkRun.stateOf(project).run;
  return h;
}
const finding = (extra) => ({ check: 'process', title: 'A plan for every typo', file: 'CLAUDE.md', line: 4, problem: 'A plan for every typo.', proposal: 'Only above 50 lines.', effort: 'small', gain: 'high', helps: 'mistakes', ...extra });
const defect = (extra) => ({ file: 'a.js', problem: 'Sum', severity: 'medium', ...extra });

test('a finding without what it needs is refused in a sentence, and nothing is stored', async () => {
  const h = setup();
  await h.start();
  const refused = async (args, words) => { const r = await h.call('reportFindings', args); assert.ok(r.error); assert.match(r.text, words); };
  await refused({}, /findings must be a list/);
  await refused({ findings: [finding({ proposal: ' ' })] }, /Finding 1 needs a proposal/);
  await refused({ findings: [finding({ title: undefined })] }, /Finding 1 needs a title/);
  await refused({ findings: [finding(), finding({ check: 'x' })] }, /Finding 2: check must be one of/);
  await refused({ findings: [finding({ effort: undefined })] }, /effort must be one of small, large/);
  await refused({ findings: [finding({ gain: 'huge' })] }, /Finding 1: gain must be one of high, medium, low/);
  await refused({ findings: [finding({ helps: undefined })] }, /helps must be one of/);
  await refused({ findings: [finding({ files: 'a.md' })] }, /files must be a list/);
  await refused({ findings: [finding({ question: 'Which?' })] }, /needs a recommendation/);
  await refused({ findings: Array(11).fill(finding()) }, /at most 10/);
  await refused({ findings: [], other: [{}] }, /other 1 needs a problem/);
  await refused({ findings: [], other: [defect(), { problem: 'x' }] }, /other 2: severity must be one of severe, medium, minor/);
  assert.equal(h.run().state, 'running');
  assert.match((await tools.run('reportFindings', { findings: [] }, {})).content[0].text, /not a project check/);
});

test('from the start to the result: read-only options, the pick, one prompt in the applying mode, measured again', async () => {
  const h = setup();
  const ready = await h.start({ issues: 'ask' });
  assert.deepEqual(ready.options, { gate: 'read', projectCheck: true });
  assert.match(ready.prompt, /gone\/x\.js/);
  h.edge('idle');
  assert.equal(h.run().state, 'running', 'idle before the first turn is no end');
  h.edge('busy');
  assert.equal((await h.call('reportFindings', { findings: [finding({ byHand: 'The memory file.' }), finding({ question: 'Keep it for releases?', recommendation: 'Yes.' }), finding({ file: OUTSIDE })], other: [{ problem: 'Sum is wrong', severity: 'severe' }] })).error, false);
  h.edge('idle');
  assert.equal(h.run().state, 'reported');
  assert.deepEqual(h.run().findings.map((f) => [f.id, f.outside]), [['F1', false], ['F2', false], ['F3', true]]);
  assert.deepEqual(h.run().findings.map((f) => f.loadedBy), [[], [], []], 'no measured file is named');
  assert.equal(h.run().loaders, undefined);
  assert.deepEqual([h.sent, h.modes], [[], []], 'nothing is sent before the user applies');

  const no = async (choice, words) => { const r = await checkRun.apply(PROJECT, choice); assert.equal(r.ok, false); assert.match(r.reason, words); };
  await no({ ids: ['F1'], mode: 'x' }, /Choose how/);
  await no({ ids: ['F3'], mode: 'recommended' }, /No finding is selected/);
  await no({ ids: ['F2'], answers: {}, mode: 'clarify-first' }, /open question/);
  assert.deepEqual([h.sent, h.modes], [[], []]);

  assert.deepEqual(await checkRun.apply(PROJECT, { ids: ['F1', 'F2', 'F3'], answers: { F2: 'No, drop it.' }, mode: 'clarify-first' }), { ok: true });
  assert.deepEqual(h.modes, ['edits']);
  assert.match(h.sent[0], /F1\. CLAUDE\.md:4[\s\S]*Answer: No, drop it\./);
  assert.match(h.sent[0], /Not yours, the user does it by hand: The memory file\./);
  assert.ok(!h.sent[0].includes(OUTSIDE));
  h.edge('busy');
  assert.match((await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: [] })).text, /Missing: F2/);
  assert.match((await h.call('reportResult', { results: [{ id: 'F1', status: 'applied' }, { id: 'F2', done: false }], files: [] })).text, /Result 1 needs done/, 'a result in other words is refused, not read as skipped');
  assert.match((await h.call('reportResult', { results: [{ id: 'F1', done: true }, { id: 'F2', done: false }] })).text, /files must be a list/);
  h.always = 80;
  assert.equal((await h.call('reportResult', { results: [{ id: 'F1', done: true, note: 'ok' }, { id: 'F2', done: false, note: 'gone' }], other: [{ problem: 'Second', severity: 'minor' }], files: [] })).error, false);
  const run = h.run();
  assert.deepEqual([run.state, run.before[0].always, run.after[0].always], ['done', 100, 80]);
  assert.deepEqual(run.other.map((o) => o.id), ['D1', 'D2']);

  assert.deepEqual(await checkRun.record(PROJECT, ['D1']), { ok: true });
  assert.deepEqual(h.modes, ['edits', 'asks'], 'recording runs in the mode that asks');
  assert.match(h.sent[1], /Check each one in the code first[\s\S]*A severe defect gets an issue of its own/);
  assert.match(h.sent[1], /\[severe\] Sum is wrong/);
  assert.ok(!h.sent[1].includes('Second'));
  assert.deepEqual(h.run().other.map((o) => !!o.recorded), [true, false]);
  assert.equal((await checkRun.record(PROJECT, ['D1'])).ok, false, 'not twice');
});

test('an accepted finding answers the question about its own file, and nothing else', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: [finding({ file: '.claude/rules/a.md', files: ['./docs/b.md', 'my docs/c.md'], proposal: 'Delete line 4. Leave keep.md as it is.' }), finding({ file: 'other.md' }), finding({ file: '.claude/settings.json' })] });
  await checkRun.apply(PROJECT, { ids: ['F1', 'F3'], mode: 'recommended' });
  const ask = (edits, extra) => h.observer.onAsk({ kind: 'approval', answers: { once: 'allow' }, ...(edits ? { edits: path.resolve(PROJECT, edits) } : {}), ...extra });
  assert.deepEqual(ask('.claude/rules/a.md'), { value: 'allow' });
  assert.deepEqual([ask('docs/b.md'), ask('my docs/c.md')], [{ value: 'allow' }, { value: 'allow' }]);
  for (const other of ['keep.md', 'docs/c.md', 'other.md', 'rules/a.md', 'a.md', '.claude/settings.json', '../.claude/rules/a.md', null]) assert.equal(ask(other), null, String(other));
  assert.equal(ask('docs/b.md', { kind: 'plan' }), null);
  assert.equal(ask('docs/b.md', { input: { runs: true } }), null, 'more than text, as its backend says');
  assert.deepEqual(ask(null, { appTool: 'reportResult' }), { value: 'allow' });
  assert.equal(ask(null, { appTool: 'startTask' }), null);
  h.edge('busy');
  h.edge('idle');
  assert.equal(h.observer, null, 'over with the turn');
});

test('a link is not answered for: what it leads to is another file', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-link-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.mkdirSync(path.join(project, 'real'));
  for (const name of ['real/a.md', 'plain.md']) fs.writeFileSync(path.join(project, name), 'x');
  fs.symlinkSync(path.join(project, 'real'), path.join(project, 'rules'), 'junction');
  const h = setup({ project });
  await h.start();
  await h.call('reportFindings', { findings: [finding({ file: 'rules/a.md', files: ['plain.md'] })] });
  await checkRun.apply(project, { ids: ['F1'], mode: 'recommended' });
  const ask = (name) => h.observer.onAsk({ kind: 'approval', answers: { once: 'allow' }, edits: path.join(project, name) });
  assert.deepEqual([ask('rules/a.md'), ask('plain.md')], [null, { value: 'allow' }]);
});

test('nor for a link to a file that is not there yet, and one that leads out of the project is outside', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-dangling-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  // Junctions, because a file link needs a privilege on Windows.
  fs.symlinkSync(path.join(project, 'later'), path.join(project, 'in'), 'junction');
  fs.symlinkSync(path.join(os.tmpdir(), 'check-run-nowhere'), path.join(project, 'out'), 'junction');
  const h = setup({ project });
  await h.start();
  await h.call('reportFindings', { findings: [finding({ file: 'in/a.md', files: ['new/b.md'] }), finding({ file: 'out/a.md' })] });
  assert.deepEqual(h.run().findings.map((f) => f.outside), [false, true]);
  await checkRun.apply(project, { ids: ['F1'], mode: 'recommended' });
  const ask = (name) => h.observer.onAsk({ kind: 'approval', answers: { once: 'allow' }, edits: path.join(project, name) });
  assert.deepEqual([ask('in/a.md'), ask('new/b.md')], [null, { value: 'allow' }]);
});

test('a send that throws, or fails after a newer check began, leaves nothing behind', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: [finding()] });
  h.onSend = () => { throw new Error('pipe'); };
  await assert.rejects(checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' }));
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual([h.run().state, h.observer, h.modes], ['reported', null, ['edits', 'asks']]);
  h.onSend = async () => { h.id = 's2'; await h.start(); h.sendFails = true; };
  assert.equal((await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' })).ok, false);
  assert.deepEqual([h.run().sessionId, h.run().state], ['s2', 'running']);
});

test('the page hears that the session of a check runs again', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: [finding()] });
  h.told = 0;
  h.edge('start');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([h.told, h.run().state, 'plainEdit' in checkRun.stateOf(PROJECT).target], [1, 'reported', false]);
});

test('a path on a foreign network share is outside, and nothing touches it', { skip: process.platform !== 'win32' && 'a UNC path is a plain name here' }, async (t) => {
  const touched = [];
  for (const [on, name] of [[fs.realpathSync, 'native'], [fs.promises, 'lstat']]) {
    const real = on[name];
    t.mock.method(on, name, (p, ...rest) => { touched.push(String(p)); return real.call(on, p, ...rest); });
  }
  const h = setup();
  await h.start();
  const share = '\\\\host.invalid\\share\\a.md';
  assert.match((await h.call('reportFindings', { findings: [finding({ files: [share] })] })).text, /A plan for every typo.*a\.md lies outside the project/);
  assert.equal(h.run().state, 'running', 'it may hand them over again');
  await h.call('reportFindings', { findings: [finding({ file: share }), finding({ file: '//host.invalid/share/b.md' })] });
  assert.ok(h.run().findings.every((f) => f.outside));
  assert.deepEqual(touched.filter((p) => p.includes('host.invalid')), []);
});

test('applying is over: the session asks again, whether it was done, not sent or replaced', async () => {
  const h = setup();
  const later = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
  await h.start();
  await h.call('reportFindings', { findings: [finding()] });
  h.modeFails = true;
  assert.equal((await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' })).ok, false);
  await later();
  assert.deepEqual([h.modes, h.observer], [['edits'], null], 'it never left the read-only mode');
  h.modeFails = false;
  h.sendFails = true;
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  await later();
  assert.deepEqual(h.modes, ['edits', 'edits', 'asks']);
  h.sendFails = false;
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  h.edge('busy');
  await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: [] });
  h.edge('idle');
  await later();
  h.edge('busy');
  h.edge('idle');
  await later();
  assert.deepEqual(h.modes.slice(3), ['edits', 'asks'], 'once, so a mode the user picks later stays');

  h.id = 's2';
  h.modes.length = 0;
  await h.start();
  await h.call('reportFindings', { findings: [finding()] });
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  const old = h.observer;
  const asked = { kind: 'approval', answers: { once: 'allow' }, edits: path.join(PROJECT, 'CLAUDE.md') };
  assert.ok(old.onAsk(asked));
  h.id = 's3';
  await h.start();
  await later();
  assert.deepEqual([h.observer, h.modes], [null, ['edits', 'asks']]);
  assert.equal(old.onAsk(asked), null);
});

test('asked before each point, no edit is answered for the user, only the report', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: [finding()] });
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'ask-each' });
  assert.deepEqual(h.modes, ['asks'], 'never in the mode that takes edits');
  const ask = (extra) => h.observer.onAsk({ kind: 'approval', answers: { once: 'allow' }, ...extra });
  assert.equal(ask({ edits: path.join(PROJECT, 'CLAUDE.md') }), null);
  assert.deepEqual(ask({ appTool: 'reportResult' }), { value: 'allow' });
});

test('defects are sent once: not by a second report, a second click, or because they were named again', async () => {
  const h = setup();
  const other = [defect()];
  await h.start({ issues: 'on', from: 'all', form: 'each' });
  h.edge('busy');
  await h.call('reportFindings', { findings: [], other });
  assert.match((await h.call('reportFindings', { findings: [finding()], other })).text, /handed over already/);
  assert.deepEqual(h.run().findings, []);
  h.edge('idle');
  const click = checkRun.record(PROJECT, ['D1']);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual([(await click).ok, h.sent.length, h.run().other[0].recorded], [true, 1, true]);

  h.id = 's2';
  h.sent.length = 0;
  await h.start();
  await h.call('reportFindings', { findings: [finding()], other });
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  await h.call('reportResult', { results: [{ id: 'F1', done: true }], other: [...other, defect({ file: 'b.js' })], files: [] });
  assert.deepEqual(h.run().other.map((o) => [o.id, o.file]), [['D1', 'a.js'], ['D2', 'b.js']]);
  h.sendFails = true;
  assert.equal((await checkRun.record(PROJECT, ['D1'])).ok, false);
  assert.ok(!h.run().other[0].recorded, 'not sent, so offered again');
});

test('a file is outside the project however it is written', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: ['~/.claude/CLAUDE.md', '%USERPROFILE%/x.md', '$HOME/x.md', '../x.md', 'docs/~x.md', '~x.md'].map((file) => finding({ file })) });
  assert.deepEqual(h.run().findings.map((f) => f.outside), [true, true, true, true, false, false]);
});

test('a finding says which CLIs load a file it changes', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: [finding({ file: './A.md' }), finding({ file: 'x.md', files: [path.join(PROJECT, 'A.md')] }), finding({ file: 'sub/A.md' })] });
  assert.deepEqual(h.run().findings.map((f) => f.loadedBy), [['a'], ['a'], []]);
});

test('Apply while the session still ends its turn waits for the next one', async () => {
  const h = setup();
  await h.start();
  h.edge('busy');
  await h.call('reportFindings', { findings: [finding()] });
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  h.edge('idle');
  assert.equal(h.run().state, 'applying');
  assert.ok(h.observer);
  h.edge('busy');
  h.edge('idle');
  assert.deepEqual([h.run().state, h.observer], ['stopped', null]);
});

test('the user chooses what is looked at and what becomes of defects', async () => {
  const h = setup();
  const other = [defect(), defect({ problem: 'Typo', severity: 'minor' })];
  const all = await h.start({ areas: ['nonsense'], issues: 'ask', form: 'each' });
  assert.match(all.prompt, /- size: [\s\S]*- process: [\s\S]*the user picks from a list/);
  assert.deepEqual([h.run().choice.issues, h.run().choice.form], ['ask', 'split'], 'the form belongs to filing');
  h.edge('busy');
  await h.call('reportFindings', { findings: [], other });
  h.edge('idle');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.sent, [], 'asked, not filed');

  h.id = 's2';
  const some = await h.start({ areas: ['docs'], issues: 'off' });
  assert.ok(/- docs: /.test(some.prompt) && !/- size: /.test(some.prompt) && /leave `other` empty/.test(some.prompt));
  await h.call('reportFindings', { findings: [], other });
  assert.deepEqual(h.run().other, []);

  h.id = 's3';
  await h.start({ issues: 'on', from: 'all', form: 'collect' });
  h.edge('busy');
  await h.call('reportFindings', { findings: [finding()], other });
  h.edge('idle');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.sent, [], 'not before the findings are dealt with');
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  h.edge('busy');
  await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: [] });
  h.edge('idle');
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.match(h.sent[1], /Sum[\s\S]*Typo[\s\S]*All of them go together into one issue/);
  h.edge('busy');
  h.edge('idle');
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(h.sent.length, 2, 'once');
});

test('issues are filed from the chosen level on, and a rule of the project that has them filed is no finding', async () => {
  const h = setup();
  const later = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const other = ['minor', 'medium', 'severe'].map((severity) => defect({ problem: `a ${severity} one`, severity }));
  const ready = await h.start({ issues: 'nonsense' });
  assert.deepEqual({ ...h.run().choice, areas: null }, { areas: null, issues: 'on', from: 'medium', form: 'split' }, 'the default');
  assert.match(ready.prompt, /the user wants issues filed for them \(severe and medium ones; a severe one gets an issue of its own.*is right and no finding, however many it files and in whatever form/);
  assert.doesNotMatch(ready.prompt, /put it as a question/);
  h.edge('busy');
  await h.call('reportFindings', { findings: [], other });
  assert.deepEqual(h.run().other.map((o) => o.due), [false, true, true]);
  h.edge('idle');
  await later();
  assert.equal(h.sent.length, 1);
  assert.ok(/\[medium\].*\n.*\[severe\]/.test(h.sent[0]) && !h.sent[0].includes('a minor one'));
  assert.deepEqual(h.run().other.map((o) => !!o.recorded), [false, true, true]);
  h.edge('busy');
  h.edge('idle');
  await later();
  assert.equal(h.sent.length, 1);
  assert.equal((await checkRun.record(PROJECT, ['D1'])).ok, true, 'one below the level when the user ticks it');

  const [key, row] = [...h.rows][0];
  for (const [defects, issues, form, due] of [['ask', 'ask', 'split', false], ['off', 'off', 'split', false], ['each', 'on', 'each', true], ['collect', 'on', 'collect', true]]) {
    h.rows.set(key, JSON.stringify({ ...JSON.parse(row), choice: { areas: ['size'], defects }, other: [{ id: 'D1', file: '', problem: 'x', severe: true }, { id: 'D2', file: '', problem: 'y', severe: false }] }));
    const run = h.run();
    assert.deepEqual([run.choice.issues, run.choice.form, run.other[1].due, run.other.map((o) => o.severity)], [issues, form, due, ['severe', 'medium']], `a run from before: ${defects}`);
  }
});

test('findings are sorted by what they bring before they get their numbers', async () => {
  const h = setup();
  await h.start();
  const one = (title, gain, effort, helps) => finding({ title, gain, effort, helps });
  await h.call('reportFindings', { findings: [one('a', 'low', 'small', 'mistakes'), one('b', 'high', 'large', 'text'), one('c', 'medium', 'small', 'text'), one('d', 'medium', 'small', 'mistakes'), one('e', 'high', 'small', 'text'), one('f', 'medium', 'small', 'mistakes')] });
  assert.deepEqual(h.run().findings.map((f) => `${f.id}${f.title} ${f.group}`), ['F1e now', 'F2d now', 'F3f now', 'F4c now', 'F5b larger', 'F6a later']);
});

test('what applying changed is there once the turn is over, and can be taken back', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-changes-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = (name) => path.join(project, name);
  const read = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8') : null);
  fs.writeFileSync(file('CLAUDE.md'), 'long');
  fs.writeFileSync(file('A.md'), 'loaded'); // no finding names it, the measuring does
  const h = setup({ project });
  const noted = async () => { for (let i = 0; i < 200; i++) { const { changes: c } = await checkRun.changesOf(project); if (c) return c.files.map((f) => `${f.name} ${f.kind} ${f.state}`); await new Promise((r) => setTimeout(r, 5)); } return null; };
  await h.start({ issues: 'off' });
  h.edge('busy');
  await h.call('reportFindings', { findings: [finding()] });
  h.edge('idle');
  assert.deepEqual(await checkRun.changesOf(project), { ok: true, changes: null });
  h.sendFails = true;
  await checkRun.apply(project, { ids: ['F1'], mode: 'recommended' });
  h.sendFails = false;
  const both = await Promise.all([1, 2].map(() => checkRun.apply(project, { ids: ['F1'], mode: 'recommended' })));
  assert.deepEqual([both.map((r) => r.ok), h.sent.length], [[true, false], 1], 'a second click while the files are copied');
  h.edge('busy');
  fs.writeFileSync(file('CLAUDE.md'), 'short');
  fs.unlinkSync(file('A.md'));
  fs.writeFileSync(file('moved.md'), 'from there');
  h.always = 80;
  await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: ['CLAUDE.md', 'moved.md', '../elsewhere.md'] });
  assert.equal((await checkRun.changesOf(project)).changes, null, 'the turn still goes on');
  assert.match((await checkRun.takeBack(project, {})).reason, /Wait until/);
  h.edge('idle');
  assert.deepEqual(await noted(), ['A.md deleted applied', 'CLAUDE.md changed applied', 'moved.md new applied']);
  const { files } = (await checkRun.changesOf(project)).changes;
  assert.match((await checkRun.changeDiff(project, files[1].id)).text, /-long\n\+short/);
  h.always = 100;
  assert.equal((await checkRun.takeBack(project, { ids: null, back: true })).ok, true);
  assert.deepEqual(['CLAUDE.md', 'A.md', 'moved.md'].map(read), ['long', 'loaded', null]);
  assert.equal(h.run().after[0].always, 100, 'measured again');
  assert.deepEqual(await noted(), ['A.md deleted back', 'CLAUDE.md changed back', 'moved.md new back']);
});

test('changes of a session that went away while applying are found, and without copies nothing is applied', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-gone-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.writeFileSync(path.join(project, 'CLAUDE.md'), 'long');
  const h = setup({ project });
  await h.start();
  await h.call('reportFindings', { findings: [finding()] });
  const blocked = path.join(DATA, 'a-file');
  fs.writeFileSync(blocked, '');
  changes.init({ dataDir: blocked, log: { warn() {}, info() {} } });
  assert.match((await checkRun.apply(project, { ids: ['F1'], mode: 'recommended' })).reason, /could not be copied.*Nothing was applied/);
  assert.deepEqual([h.sent, h.modes, h.run().state], [[], [], 'reported']);
  changes.init({ dataDir: DATA, log: { warn() {}, info() {} } });
  assert.equal((await checkRun.apply(project, { ids: ['F1'], mode: 'recommended' })).ok, true);
  fs.writeFileSync(path.join(project, 'CLAUDE.md'), 'half');
  h.up.clear();
  checkRun.forSession({ tag: `t-${h.id}`, projectPath: project, sessionId: () => h.id, isNew: false }); // the app was started again
  assert.deepEqual((await checkRun.changesOf(project)).changes.files.map((f) => f.state), ['unsure']);
});

test('a reader of the changes does not end a second applying, and a defect the user unticked is not filed', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-twice-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const write = (text) => fs.writeFileSync(path.join(project, 'CLAUDE.md'), text);
  write('1');
  const h = setup({ project });
  await h.start();
  await h.call('reportFindings', { findings: [finding()], other: [defect(), defect({ problem: 'Second' })] });
  await checkRun.apply(project, { ids: ['F1'], mode: 'recommended', leave: ['D2'] });
  assert.deepEqual(h.run().other.map((o) => o.due), [true, false]);
  h.edge('busy');
  write('2');
  h.edge('idle');
  assert.equal(h.run().state, 'stopped');
  let over = false;
  const reader = (async () => { while (!over) { await checkRun.changesOf(project); await new Promise((r) => setImmediate(r)); } })();
  assert.equal((await checkRun.apply(project, { ids: ['F1'], mode: 'recommended', leave: ['D1'] })).ok, true);
  h.edge('busy');
  write('3');
  fs.writeFileSync(path.join(project, 'new.md'), 'x');
  await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: ['CLAUDE.md', 'new.md'] });
  h.edge('idle');
  let found = null;
  for (let i = 0; i < 200 && !found; i++) { found = (await checkRun.changesOf(project)).changes; await new Promise((r) => setTimeout(r, 5)); }
  over = true;
  await reader;
  assert.deepEqual(found.files.map((f) => `${f.name} ${f.kind} ${f.state}`), ['CLAUDE.md changed applied', 'new.md new applied']);
  assert.deepEqual(h.run().other.map((o) => [o.id, o.due, !!o.recorded]), [['D1', false, false], ['D2', true, true]]);
  assert.equal((await checkRun.takeBack(project, {})).ok, true);
  assert.equal(fs.readFileSync(path.join(project, 'CLAUDE.md'), 'utf8'), '1');
});

test('keeping the changes closes what was done and opens the rest again', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-keep-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const write = (name, text) => fs.writeFileSync(path.join(project, name), text);
  for (const name of ['CLAUDE.md', 'B.md', 'C.md', 'D.md']) write(name, 'long');
  const h = setup({ project });
  const known = async () => { for (let i = 0; i < 200; i++) { const res = await checkRun.changesOf(project); if (!res.pending) return res.changes; await new Promise((r) => setTimeout(r, 5)); } return null; };
  await h.start({ issues: 'off' });
  await h.call('reportFindings', { findings: ['CLAUDE.md', 'B.md', 'C.md', 'D.md'].map((file) => finding({ file, title: file })) });
  assert.match((await checkRun.keep(project, {})).reason, /Nothing was applied/);
  await checkRun.apply(project, { ids: ['F1', 'F2', 'F3'], mode: 'recommended' });
  h.edge('busy');
  assert.match((await checkRun.keep(project, {})).reason, /Wait until/);
  write('CLAUDE.md', 'short');
  write('B.md', 'short');
  h.always = 80;
  await h.call('reportResult', { results: [{ id: 'F1', done: true }, { id: 'F2', done: true }, { id: 'F3', done: false, note: 'unclear' }], files: ['CLAUDE.md', 'B.md'] });
  h.edge('idle');
  const b = (await known()).files.find((f) => f.name === 'B.md');
  await checkRun.takeBack(project, { ids: [b.id], back: true });
  assert.equal((await checkRun.keep(project, { done: ['F3'] })).ok, true);
  const run = h.run();
  assert.deepEqual([run.state, run.accepted, run.results, run.closed.map((c) => c.id)], ['reported', undefined, [], ['F1']]);
  assert.deepEqual(run.findings.map((f) => [f.id, f.tried]), [['F2', { how: 'back' }], ['F3', { how: 'skipped', note: 'unclear' }], ['F4', undefined]], 'what the session said is not the user\'s to change here');
  assert.deepEqual(run.findings.map((f) => f.line), [null, 4, 4], 'a line counted before the file changed is not shown');
  assert.deepEqual([run.before[0].always, run.after], [80, []], 'the next round is measured against now');
  assert.equal((await known()), null, 'the copies are gone');
  assert.equal(fs.readFileSync(path.join(project, 'CLAUDE.md'), 'utf8'), 'short');
  for (const [name, args] of [['reportFindings', { findings: [finding()] }], ['reportResult', { results: [{ id: 'F1', done: true }], files: [] }]]) {
    assert.match((await h.call(name, args)).text, /closed this round.*Stop here/, `${name} too late`);
  }

  // The next round ends without a word: nothing is taken for done but what the user says.
  await checkRun.apply(project, { ids: ['F2', 'F3'], mode: 'recommended' });
  assert.match(h.sent.at(-1), /the user took the file back/);
  h.edge('busy');
  write('B.md', 'short');
  h.edge('idle');
  await known();
  assert.deepEqual([h.run().state, h.run().findings.map((f) => f.tried && f.tried.how)], ['stopped', ['unsure', 'unsure', undefined]]);
  await checkRun.apply(project, { ids: ['F3'], mode: 'recommended' });
  assert.match(h.sent.at(-1), /An earlier attempt ended in the middle/);
  h.edge('busy');
  await h.call('reportResult', { results: [{ id: 'F3', done: true }], files: [] });
  h.edge('idle');
  await known();
  assert.equal(h.run().findings[0].tried.how, 'unsure', 'another attempt does not make it certain');
  assert.equal((await checkRun.keep(project, { done: ['F2', 'F4'] })).ok, true);
  assert.deepEqual([h.run().closed.map((c) => c.id), h.run().findings.map((f) => f.id)], [['F1', 'F2', 'F3'], ['F4']], 'one nobody accepted is not closed');
});

test('a file taken back while the changes are kept is not closed as done, and a kept round is never taken back later', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-race-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(file, 'one');
  const h = setup({ project });
  const known = async () => { for (let i = 0; i < 200; i++) { const res = await checkRun.changesOf(project); if (!res.pending) return res.changes; await new Promise((r) => setTimeout(r, 5)); } return null; };
  const round = async (ids, text) => {
    await checkRun.apply(project, { ids, mode: 'recommended' });
    h.edge('busy');
    fs.writeFileSync(file, text);
    await h.call('reportResult', { results: ids.map((id) => ({ id, done: true })), files: ['CLAUDE.md'] });
    h.edge('idle');
    return known();
  };
  await h.start({ issues: 'off' });
  await h.call('reportFindings', { findings: [finding({ title: 'a' }), finding({ title: 'b', file: './CLAUDE.md' })] });
  const { touched } = await round(['F1'], 'two');
  assert.deepEqual(touched.map((f) => f.changed), [['CLAUDE.md'], ['CLAUDE.md']], 'however the finding writes the file');
  const both = await Promise.all([checkRun.keep(project, {}), checkRun.takeBack(project, { ids: null, back: true })]);
  assert.deepEqual(both.map((r) => r.ok), [true, false], 'one click at a time');
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
  await round(['F2'], 'three');
  await checkRun.takeBack(project, { ids: null, back: true });
  assert.equal(fs.readFileSync(file, 'utf8'), 'two', 'back to the round before, not further');
});

test('a discarded result is gone with its copies, the choice stays, and the session is told', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-discard-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const file = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(file, '1');
  const h = setup({ project });
  const folders = () => fs.readdirSync(path.join(DATA, changes.DIR_NAME)).length;
  const before = fs.existsSync(path.join(DATA, changes.DIR_NAME)) ? folders() : 0;
  assert.equal(checkRun.stateOf(project).choice, null);
  assert.equal((await checkRun.discard(project)).ok, false, 'nothing there');
  await h.start({ areas: ['docs'], issues: 'on', from: 'severe', form: 'each' });
  assert.match((await checkRun.discard(project)).reason, /Wait until/);
  await h.call('reportFindings', { findings: [finding()] });
  await checkRun.apply(project, { ids: ['F1'], mode: 'recommended' });
  h.edge('busy');
  fs.writeFileSync(file, '2');
  await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: [] });
  h.edge('idle');
  for (let i = 0; i < 200 && !(await checkRun.changesOf(project)).changes; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(folders(), before + 1);
  assert.deepEqual(await checkRun.discard(project), { ok: true });
  assert.deepEqual([h.run(), folders(), fs.readFileSync(file, 'utf8')], [null, before, '2']);
  assert.deepEqual(checkRun.stateOf(project).choice, { areas: ['docs'], issues: 'on', from: 'severe', form: 'each' });
  assert.match((await h.call('reportFindings', { findings: [] })).text, /was discarded/);
  assert.equal(checkRun.isCheck({ projectPath: project, sessionId: 's1', isNew: false }), false);
});

test('the page hears what the session does and can stop it: while it checks, applies, waits and files', async () => {
  const h = setup();
  const later = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
  const doing = () => checkRun.activity(PROJECT).activity;
  await h.start({ issues: 'on', from: 'all', form: 'each' });
  h.now = { busy: true, asks: [], entries: [{ does: { text: 'Reading', file: path.join(PROJECT, 'docs', 'a.md') } }, {}] };
  assert.match((await checkRun.stop(PROJECT)).reason, /between two turns/);
  h.edge('busy');
  assert.deepEqual([doing().waits, doing().text, Date.now() - doing().since < 5000], [false, 'Reading docs/a.md', true]);
  h.now = { busy: true, asks: [{ kind: 'approval', tool: 'Shell', message: 'List files' }], entries: [{ does: { text: 'Reading', file: OUTSIDE } }] };
  assert.deepEqual([doing().waits, doing().text], [true, 'Reading CLAUDE.md'], 'elsewhere, by its name only');
  assert.equal(doing().question, '');
  h.now.asks = [{ kind: 'plan' }];
  assert.equal(doing().question, 'It has a question for you.');
  assert.deepEqual([(await checkRun.stop(PROJECT)).ok, h.run().state, doing()], [true, 'stopped', null]);
  assert.match((await checkRun.stop(PROJECT)).reason, /not working/);

  await h.call('reportFindings', { findings: [finding()], other: [defect()] });
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'ask-each' });
  h.edge('busy');
  h.edge('idle');
  assert.equal(h.run().state, 'waiting');
  assert.equal((await checkRun.stop(PROJECT)).ok, true);
  assert.deepEqual([h.run().state, h.aborts], ['stopped', 1], 'its turn was over already');

  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  h.edge('busy');
  await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: [] });
  assert.equal(h.run().filing, false);
  h.edge('idle');
  await later();
  assert.deepEqual([h.run().filing, h.run().other[0].recorded], [true, true]);
  assert.equal((await checkRun.discard(PROJECT)).ok, false, 'not while it files');
  h.edge('busy');
  assert.equal((await checkRun.stop(PROJECT)).ok, true);
  await later();
  const [d] = h.run().other;
  assert.deepEqual([h.run().filing, !!d.recorded, d.due, h.sent.length], [false, false, false, 3], 'offered again, not filed again by itself');
  assert.equal((await checkRun.record(PROJECT, ['D1'])).ok, true);
  h.edge('busy');
  h.edge('idle');
  assert.equal(h.run().filing, false);
});

test('Claude says what it does in words, a command only by its description', () => {
  const { doing } = require('../src/backends/claude-native/doing');
  const does = (name, input) => doing({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name, input }] } });
  assert.deepEqual(does('Read', { file_path: '/p/a.md' }), { text: 'Reading', file: '/p/a.md' });
  assert.deepEqual(does('Bash', { command: 'secret', description: 'List files' }), { text: 'List files' });
  assert.deepEqual(does('Bash', { command: 'secret' }), { text: 'Running a command' });
  assert.deepEqual(does('mcp__switchboard__reportFindings', {}), { text: 'Using reportFindings' });
  assert.equal(does('Grep', { pattern: 'a'.repeat(200) }).text.length, 96);
  for (const none of [null, { type: 'user' }, { type: 'assistant', message: { content: 'text' } }]) assert.equal(doing(none), null);
});

test('the user answers on the page: a permission with one of its own answers, a question in words with words', async () => {
  const h = setup();
  await h.start();
  h.edge('busy');
  const ask = { id: 'q1', kind: 'approval', tool: 'Shell', input: { command: 'ls' }, message: 'List', answers: { once: 'A', refuse: 'R' }, permissions: ['not for the page'] };
  h.now = { busy: true, asks: [ask], entries: [], said: 'before' };
  const at = (known) => checkRun.activity(PROJECT, known).activity;
  assert.deepEqual([at().ask.input, at().ask.permissions, at().said], [{ command: 'ls' }, undefined, '']);
  assert.deepEqual(at('q1').ask, { id: 'q1' }, 'not sent again each second');
  for (const wrong of [null, { id: 'q2', value: 'A' }, { id: 'q1', value: 'else' }, { text: 'hello' }]) assert.equal((await checkRun.answer(PROJECT, wrong)).ok, false);
  assert.equal(h.answered, undefined);
  assert.deepEqual([await checkRun.answer(PROJECT, { id: 'q1', value: 'R' }), h.answered], [{ ok: true }, ['q1', { value: 'R' }]]);

  await h.call('reportFindings', { findings: [finding()] });
  h.edge('idle');
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'ask-each' });
  h.edge('busy');
  h.edge('idle');
  h.now = { busy: false, asks: [], entries: [], said: 'I shorten the rule. All right?' };
  assert.equal(at().said, 'I shorten the rule. All right?');
  assert.match((await checkRun.answer(PROJECT, { text: ' ', to: at().turn })).reason, /Write an answer/);
  assert.match((await checkRun.answer(PROJECT, { text: 'Yes', to: at().turn - 1 })).reason, /does not wait/, 'meant for an earlier question');
  assert.match((await checkRun.answer(PROJECT, { text: ' !ls', to: at().turn })).reason, /cannot start with/);
  h.now.said = 'x'.repeat(9000);
  assert.match(at().said, /The rest stands in the session\.$/);
  const asked = at().turn;
  await new Promise((r) => setTimeout(r, 5));
  h.edge('busy', true);
  h.edge('idle', true);
  assert.equal(at().turn, asked, 'a maintenance turn in between leaves the question as it was');
  assert.equal((await checkRun.answer(PROJECT, { text: 'Yes', to: at().turn })).ok, true);
  assert.equal(h.sent.at(-1), 'Yes');
  h.edge('busy');
  assert.equal((await checkRun.stop(PROJECT)).ok, true);
  assert.equal(h.run().state, 'stopped', 'a stop within a point is no pause between two');
});

test('a prompt that waits behind another turn is taken back by a stop', async () => {
  const h = setup();
  await h.start({ issues: 'ask' });
  h.edge('busy');
  await h.call('reportFindings', { findings: [finding()], other: [defect()] });
  h.held = 'p1';
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  assert.deepEqual([(await checkRun.stop(PROJECT)).ok, h.dropped, h.run().state, h.aborts], [true, 'p1', 'reported', undefined], 'the turn before it goes on, and what was never sent is not in doubt');
  assert.equal(h.run().accepted, undefined);
  h.held = 'p2';
  await checkRun.record(PROJECT, ['D1']);
  assert.equal(h.run().filing, true);
  assert.deepEqual([(await checkRun.stop(PROJECT)).ok, h.dropped, h.run().filing, h.run().other[0].recorded], [true, 'p2', false, false]);
});

test('a check is under way from its start until what it changed is noted, not while the user decides', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-way-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.writeFileSync(path.join(project, 'CLAUDE.md'), 'long');
  const h = setup({ project });
  assert.equal(checkRun.isUnderWay(), false);
  await h.start({ issues: 'off' });
  assert.equal(checkRun.isUnderWay(), true, 'judging');
  h.edge('busy');
  await h.call('reportFindings', { findings: [finding()] });
  h.edge('idle');
  assert.equal(checkRun.isUnderWay(), false, 'the user decides');
  await checkRun.apply(project, { ids: ['F1'], mode: 'ask-each' });
  h.edge('busy');
  h.edge('idle');
  assert.deepEqual([h.run().state, checkRun.isUnderWay()], ['waiting', true], 'between two points');
  h.edge('busy');
  fs.writeFileSync(path.join(project, 'CLAUDE.md'), 'short');
  await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: ['CLAUDE.md'] });
  assert.deepEqual([h.run().state, checkRun.isUnderWay()], ['done', true], 'its turn still goes on');
  h.edge('idle');
  assert.equal(checkRun.isUnderWay(), true, 'its changes are being noted');
  for (let i = 0; i < 200 && checkRun.isUnderWay(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(checkRun.isUnderWay(), false);
  assert.equal((await checkRun.changesOf(project)).changes.files.length, 1);
});

test('two reports at once are taken in their order, and an empty one gives way to a full one', async () => {
  const h = setup();
  await h.start();
  h.edge('busy');
  const both = await Promise.all([h.call('reportFindings', { findings: [finding(), finding({ files: ['a.md', 'b.md'] })] }), h.call('reportFindings', { findings: [] })]);
  assert.deepEqual([both.map((r) => r.error), h.run().findings.length], [[false, true], 2]);
  h.id = 's2';
  await h.start();
  h.edge('busy');
  await h.call('reportFindings', { findings: [] });
  assert.equal((await h.call('reportFindings', { findings: [finding({ file: 'A.md' })] })).error, false);
  assert.equal((await h.call('reportFindings', { findings: [finding(), finding()] })).error, true);
  assert.deepEqual(h.run().findings.map((f) => f.loadedBy), [['a']]);
  h.id = 's3';
  await h.start();
  await h.call('reportFindings', { findings: [] });
  assert.equal((await h.call('reportFindings', { findings: [], other: [defect()] })).error, false);
  assert.equal(h.run().other.length, 1);
});

test('more text at every start after applying is said to the session', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: [finding()] });
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' });
  h.always = 101;
  assert.match((await h.call('reportResult', { results: [{ id: 'F1', done: true }], files: [] })).text, /larger than before/);
});

test('no findings is a result, and a session that ends without one has stopped', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: [] });
  assert.deepEqual([h.run().state, h.run().findings], ['reported', []]);
  h.id = 's2';
  await h.start();
  h.edge('busy');
  h.edge('idle');
  assert.equal(h.run().state, 'stopped');
  await h.call('reportFindings', { findings: [finding()] });
  assert.equal(h.run().state, 'reported', 'a late report still counts');
  h.id = 's3';
  await h.start();
  h.up.delete('s3');
  assert.equal(h.run().state, 'stopped', 'the app was closed in the middle');
  h.up.add('s3');
  checkRun.forSession({ tag: 't2', projectPath: PROJECT, sessionId: () => 's3', isNew: false });
  assert.equal(h.run().state, 'stopped', 'and its session was resumed');
});

test('asked before each point the session may pause; a prompt that was not taken leaves the findings as they were', async () => {
  const h = setup();
  await h.start();
  await h.call('reportFindings', { findings: [finding()] });
  h.sendFails = true;
  assert.deepEqual(await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'ask-each' }), { ok: false, reason: 'busy' });
  assert.equal(h.run().state, 'reported');
  h.sendFails = false;
  await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'ask-each' });
  h.edge('busy');
  h.edge('idle');
  assert.deepEqual([h.run().state, h.observer], ['waiting', null], 'nothing is answered for the user meanwhile');
  h.edge('busy');
  assert.equal(h.run().state, 'applying');
  assert.ok(h.observer);
  h.edge('idle');
  h.up.clear();
  assert.match((await checkRun.apply(PROJECT, { ids: ['F1'], mode: 'recommended' })).reason, /not running/);
});

test('only the session the page started, or that run resumed, has the tools; a newer check takes the row', async () => {
  const h = setup();
  const is = (extra) => checkRun.isCheck({ projectPath: PROJECT, sessionId: 's1', isNew: false, options: null, ...extra });
  assert.equal(is(), false);
  assert.equal(is({ isNew: true }), false);
  assert.equal(is({ isNew: true, options: { projectCheck: true } }), true);
  await h.start();
  assert.equal(is(), true);
  assert.equal(is({ sessionId: 'other' }), false);
  const old = h.check;
  h.id = 's2';
  await h.start();
  h.id = 's1';
  const late = await tools.run('reportFindings', { findings: [finding()] }, { check: old });
  h.id = 's2';
  assert.match(late.content[0].text, /newer check/);
  assert.deepEqual(h.run().findings, []);
  assert.deepEqual(checkRun.stateOf(PROJECT).off, []);
  setup({ target: null });
  assert.equal((await checkRun.prepare(PROJECT)).ok, false);
  assert.equal(checkRun.stateOf(PROJECT).off.length, 1, 'which one could');
});

test('a target is a launchable backend with the hook, and its applying mode is one it can switch to', () => {
  const backends = require('../src/backends');
  const all = backends.list();
  const found = checkTargets(all, new Set(all.map((b) => b.id)));
  assert.ok(found.length > 0);
  for (const t of found) {
    const b = backends.get(t.id);
    const mode = b.configFields.find((f) => f.id === 'permissionMode');
    assert.ok(mode.choices.includes(t.options.permissionMode) && [t.applyMode, t.recordMode].every((m) => b.rpc.modeCycle.includes(m)), t.id);
    for (const id of t.fields) assert.ok(b.configFields.some((f) => f.id === id), `${t.id}: ${id}`);
  }
  assert.deepEqual(checkTargets(all, new Set()), []);

  assert.deepEqual(checkTargetsOff(all, new Set(all.map((b) => b.id))), []);
  const off = checkTargetsOff(all, new Set());
  assert.deepEqual(off.map((o) => o.label), found.map((t) => t.label));
  for (const o of off) assert.ok(!o.mode === !o.owner, 'a mode is named with whose it is');
  const gone = checkTargetsOff(all.map((b) => ({ ...b, available: false })), new Set());
  assert.ok(gone.every((o) => o.missing));
  const driver = { ...all.find((b) => b.id === found[0].id), id: 'gui', label: 'X (GUI)', transcriptsOf: 'x', modeLabel: 'GUI', available: true };
  const pair = (own, extra) => checkTargetsOff([{ id: 'x', label: 'X', ...own }, { ...driver, ...extra }], new Set(['x']));
  assert.deepEqual(pair({ enabled: true }), [{ label: 'X (GUI)', owner: 'X', ownerOff: false, mode: 'GUI', missing: false, reason: '' }]);
  assert.equal(pair({ enabled: false })[0].ownerOff, true);
  assert.equal(pair({}, { available: false, unavailableReason: 'Only a shim.' })[0].reason, 'Only a shim.');
  assert.deepEqual(pair({}, { status: 'planned' }), []);
});
