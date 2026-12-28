'use strict';
// #964 (spec 57): the page's judging half over jsdom with a stubbed main.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { renderDiff } = require('../src/renderer/diff-render');
const { formatElapsedMs } = require('../src/renderer/session/shell-line-status');
const CARD = path.join(__dirname, '..', 'src', 'renderer', 'session', 'approval-card.js');

const FILE = path.join(__dirname, '..', 'src', 'renderer', 'views', 'project-check-run.js');
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const TARGET = { id: 'x', label: 'X', options: { gate: 'read' }, fields: ['level'] };
const RUN = {
  at: 1, sessionId: 's1', state: 'reported', up: true, before: [], after: [], results: [], choice: { areas: ['size', 'process'], issues: 'ask', from: 'medium', form: 'split' },
  findings: [
    { id: 'F1', check: 'process', title: '<img src=y> Plans', effort: 'small', file: 'A.md', line: 4, problem: '<img src=x>', proposal: 'Shorter.', tokens: 1200, question: '', recommendation: '', outside: false },
    { id: 'F2', check: 'size', file: 'B.md', line: null, problem: 'p', proposal: 'q', tokens: null, question: 'Keep?', recommendation: 'Yes.', outside: false },
    { id: 'F3', check: 'size', file: '/home/A.md', line: 1, problem: 'p', proposal: 'q', tokens: null, question: '', recommendation: '', outside: true },
  ],
  other: [{ id: 'D1', file: 'x.js', line: 2, problem: 'wrong sum', severity: 'severe', due: false }, { id: 'D2', file: '', line: null, problem: 'typo', severity: 'minor', due: false }],
};

const windows = [];
test.after(() => { for (const w of windows) w.close(); }); // a page that follows a working session keeps a timer

async function setup(run) {
  const dom = new JSDOM('<!DOCTYPE html><body></body>', { url: 'http://localhost/', runScripts: 'outside-only' });
  const { window } = dom;
  windows.push(window);
  const h = { calls: [], run, window, document: window.document };
  const log = (name, answer) => async (...args) => { h.calls.push([name, ...JSON.parse(JSON.stringify(args))]); return answer; };
  Object.assign(window, {
    api: {
      getEffectiveSettings: async () => { if (h.slow) await new Promise((res) => setTimeout(res, h.slow)); return {}; },
      projectCheck: {
        state: async () => ({ ok: true, target: TARGET, run: h.run, choice: h.choice || null }), activity: async () => ({ ok: true, activity: h.activity || null }), answer: log('answer', { ok: true }), stop: log('stop', { ok: true }), discard: async (p) => { h.calls.push(['discard', p]); h.choice = h.run.choice; h.run = null; h.changed(p); await new Promise((res) => setTimeout(res, 5)); return { ok: true }; }, prepare: log('prepare', { ok: true, prompt: 'P', options: { gate: 'read', projectCheck: true } }),
        apply: log('apply', { ok: true }), record: log('record', { ok: true }), changes: async () => ({ ok: true, changes: h.changes || null, pending: h.pending }), diff: async (p, id) => ({ ok: true, text: `@@ ${id} @@` }), take: log('take', { ok: true }), keep: log('keep', { ok: true }), onChanged: (cb) => { h.changed = cb; },
      },
    },
    getBackend: () => ({ id: 'x', configFields: [{ id: 'level', label: 'Level', type: 'select', choices: ['', 'low'], default: '' }] }),
    storedDefaultsFor: () => ({ level: 'low' }), modelChoices: { selectAttrs: () => '', bind() {} }, sessionMap: new window.Map([['s1', { sessionId: 's1' }]]),
    openSession: log('open'), launchNewSession: log('launch', undefined), openProjectCheck: log('page'), measureProjectCheck: log('measure'), showControlToast: (t) => h.calls.push(['toast', t.message]),
    renderDiff, formatElapsedMs, sidebarShortName: (p) => p, findProjectGroup: () => null,
  });
  vm.runInContext(fs.readFileSync(CARD, 'utf8'), dom.getInternalVMContext(), { filename: CARD });
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), dom.getInternalVMContext(), { filename: FILE });
  h.show = (p) => {
    window.document.body.replaceChildren();
    h.host = window.document.body.appendChild(window.openCheckRun({ path: p, label: p.slice(1).toUpperCase() }));
    window.document.body.appendChild(h.host.again);
  };
  h.show('/p');
  h.button = (text) => [...window.document.querySelectorAll('button')].find((b) => b.textContent.startsWith(text));
  await settle();
  return h;
}

test('starting measures, launches the read-only session with the chosen fields and comes back to the page', async () => {
  const h = await setup(null);
  assert.equal(h.host.querySelector('[data-field="level"]').value, 'low', 'the project\'s own default');
  const areas = [...h.host.querySelectorAll('[data-area]')];
  assert.ok(areas.length === 7 && areas.every((a) => a.checked));
  for (const a of areas) a.checked = false;
  h.button('Start check').click();
  await settle();
  assert.deepEqual([h.calls, h.host.querySelector('[role="alert"]').textContent], [[], 'Tick at least one thing to look at.']);
  for (const a of areas) a.checked = ['size', 'process'].includes(a.dataset.area);
  const field = (name) => h.host.querySelector(`[data-action="${name}"]`);
  const seen = () => ['from', 'form', 'unfiled'].filter((name) => !field(name).hidden);
  assert.deepEqual([field('issues').checked, field('from').value, field('form').value, seen()], [true, 'medium', 'split', ['from', 'form']], 'issues are filed unless the user says otherwise');
  field('issues').click();
  assert.deepEqual([seen(), field('unfiled').value], [['unfiled'], 'ask']);
  field('issues').click();
  field('form').value = 'collect';
  h.button('Start check').click();
  await settle();
  assert.deepEqual(h.calls, [['prepare', '/p', { areas: ['size', 'process'], issues: 'on', from: 'medium', form: 'collect' }], ['launch', { projectPath: '/p' }, { level: 'low', gate: 'read', projectCheck: true, backendId: 'x' }, 'P'], ['page', '/p', 'P']]);
});

test('findings are picked, questions answered first, and nothing outside the project can be ticked', async () => {
  const h = await setup(RUN);
  assert.equal(h.host.querySelector('img'), null, 'as text');
  assert.deepEqual([...h.host.querySelectorAll('.pc-finding-text')].map((t) => t.textContent), ['<img src=y> Plans', 'p', 'p'], 'without a title the problem stands for it');
  const old = await setup({ ...RUN, findings: [{ ...RUN.findings[1], problem: 'Rules, e.g. for tabs, contradict each other. More.' }] });
  assert.equal(old.host.querySelector('.pc-finding-text').textContent, 'Rules, e.g. for tabs, contradict each other.');
  assert.deepEqual([...h.host.querySelectorAll('.pc-finding input[type=checkbox]')].map((c) => c.dataset.id), ['F1', 'F2']);
  const apply = () => h.host.querySelector('[data-action="apply"]');
  assert.ok(apply().disabled);
  assert.equal(h.host.querySelector('.pc-other'), null, 'the defects come at the end');
  assert.match(h.host.querySelector('.pc-open').textContent, /1 question is still open/);
  const answer = h.host.querySelector('.pc-finding input[type=text]');
  answer.focus();
  answer.value = 'No';
  answer.dispatchEvent(new h.window.Event('input'));
  assert.equal(h.document.activeElement, answer, 'typing does not redraw the field');
  assert.equal(apply().disabled, false);
  const box = h.host.querySelector('[data-id="F1"]');
  box.focus();
  box.click();
  assert.equal(h.document.activeElement.dataset.id, 'F1');
  assert.equal(apply().textContent, 'Apply 1 finding');
  apply().click();
  await settle();
  assert.deepEqual(h.calls, [['apply', '/p', { ids: ['F2'], answers: { F2: 'No' }, mode: 'clarify-first', leave: [] }]]);
});

test('a larger rework is marked and not ticked, and what is to do by hand is said', async () => {
  const h = await setup({ ...RUN, findings: [{ ...RUN.findings[0], effort: 'small', files: ['docs/b.md', 'c.md'], byHand: 'The memory file.' }, { ...RUN.findings[1], effort: 'large' }] });
  assert.deepEqual([...h.host.querySelectorAll('.pc-finding input[type=checkbox]')].map((c) => c.checked), [true, false]);
  assert.deepEqual(titles(h), ['Quick and worth it', 'Worth it, but larger']);
  assert.doesNotMatch(h.host.textContent, /The memory file/, 'one line until it is opened');
  const title = () => h.host.querySelector('[data-open="F1"]');
  title().focus();
  title().click();
  assert.deepEqual([title().getAttribute('aria-expanded'), h.document.activeElement], ['true', title()], 'the keyboard stays on it');
  assert.match(h.host.textContent, /Also changesdocs\/b\.md, c\.md/);
  assert.match(h.host.textContent, /By hand, outside the projectThe memory file\./);
  title().click();
  assert.doesNotMatch(h.host.textContent, /The memory file/);
});

test('what brings little waits in a fold that stays as the user left it', async () => {
  const [one, two] = RUN.findings;
  const h = await setup({ ...RUN, findings: [{ ...one, group: 'now', gain: 'high', helps: 'mistakes' }, { ...two, group: 'later', gain: 'low', helps: 'text' }] });
  assert.match(h.host.textContent, /High gain · prevents mistakes/);
  const fold = () => h.host.querySelector('details.pc-card:not(.pc-start)');
  assert.match(fold().querySelector('summary').textContent, /Can wait.*0 of 1 ticked/);
  assert.deepEqual([...h.host.querySelectorAll('.pc-finding input[type=checkbox]')].map((c) => c.checked), [true, false]);
  assert.equal(fold().open, false);
  fold().open = true;
  await settle();
  fold().querySelector('[data-id="F2"]').click();
  assert.equal(fold().open, true);
  assert.match(fold().querySelector('summary').textContent, /1 of 1 ticked/);
});

const titles = (h) => [...h.host.querySelectorAll('.pc-card-title')].filter((t) => t.tagName === 'H2').map((t) => t.textContent);
const step = (h) => [...h.host.steps.children].map((s) => (s.hasAttribute('aria-current') ? 'now' : s.classList.contains('pc-step-done') ? 'done' : '-')).join(' ');

test('what the ticked findings save follows the ticks, for the cards above', async () => {
  const h = await setup({ ...RUN, before: [{ key: 'b', label: 'B', always: 0 }, { key: 'a', label: 'A', always: 1500 }] });
  const figures = () => JSON.parse(JSON.stringify(h.host.figures));
  let told = 0;
  h.document.addEventListener('check-run-figures', () => { told += 1; });
  const open = () => [...h.host.querySelectorAll('[aria-expanded="true"]')].map((b) => b.dataset.open);
  assert.deepEqual(open(), ['F2'], 'the one with a question');
  const marked = () => [...h.host.querySelectorAll('.pc-level')].filter((e) => e.textContent === 'Question').length;
  assert.equal(marked(), 0);
  h.host.querySelector('[data-open="F2"]').click();
  assert.equal(marked(), 1, 'folded, it says that it waits for an answer');
  assert.deepEqual([figures(), told], [{ compact: true, of: { a: { saved: 1200 } } }, 0]);
  h.host.querySelector('[data-id="F1"]').click();
  assert.deepEqual([figures().of, told], [{}, 1]);
  h.run = { ...h.run, state: 'done', accepted: ['F2'], results: [{ id: 'F2', done: true, note: 'Moved.' }], after: [{ key: 'b', label: 'B', always: 300 }, { key: 'a', label: 'A', always: 1400 }] };
  await h.changed('/p');
  assert.deepEqual(figures().of, { b: { was: 0, is: 300 }, a: { was: 1500, is: 1400 } });
  assert.deepEqual(open(), [], 'the results in one line each');
  assert.match(h.host.textContent, /DoneSizeB\.mdMoved\./);
});

test('the saving counts for the CLI that loads the files, and is left out where that is not known', async () => {
  const before = [{ key: 'a', label: 'A', always: 1000 }, { key: 'b', label: 'B', always: 8000 }];
  const [one, two, three] = RUN.findings;
  const of = async (run) => JSON.parse(JSON.stringify((await setup({ ...RUN, before, ...run })).host.figures.of));
  assert.deepEqual(await of({ findings: [{ ...one, loadedBy: ['a'] }, { ...two, tokens: 500, loadedBy: ['b'] }, three] }), { a: { saved: 1000 }, b: { saved: 500 } }, 'never more than there is');
  assert.deepEqual(await of({ findings: [{ ...one, tokens: null, loadedBy: ['a'] }] }), {});
  assert.deepEqual(await of({}), {}, 'a run from before, with two CLIs');
});

test('a refused Apply is said in the bar with the button', async () => {
  const h = await setup(RUN);
  h.window.api.projectCheck.apply = async () => ({ ok: false, reason: 'Not running.' });
  h.button('Use the recommendation').click();
  h.host.querySelector('[data-action="apply"]').click();
  await settle();
  assert.equal(h.host.querySelector('.pc-foot [role="alert"]').textContent, 'Not running.');
});

test('neither a notice nor a redraw takes the keyboard from where it is', async () => {
  const h = await setup(RUN);
  const at = () => h.document.activeElement;
  const answer = h.host.querySelector('[data-answer="F2"]');
  answer.value = 'Only for releases';
  answer.dispatchEvent(new h.window.Event('input'));
  answer.focus();
  answer.setSelectionRange(4, 4);
  await h.changed('/p');
  assert.deepEqual([at().dataset.answer, at().value, at().selectionStart], ['F2', 'Only for releases', 4]);
  h.button('Use the recommendation').focus();
  h.button('Use the recommendation').click();
  assert.equal(at().dataset.use, 'F2');
  h.document.querySelector('[data-field="level"]').focus();
  await h.changed('/p');
  assert.equal(at().dataset.field, 'level', 'in the start form too');
  h.host.querySelector('[data-open="F1"]').focus();
  for (const state of ['applying', 'applying', 'done']) {
    h.run = { ...RUN, state, accepted: ['F1'] };
    await h.changed('/p');
    assert.equal(at().dataset.open, 'F1', state);
  }
});

test('what was ticked in one project is still there after a look at another', async () => {
  const h = await setup(RUN);
  h.host.querySelector('[data-id="F1"]').click();
  for (const p of ['/q', '/p']) {
    h.show(p);
    await settle();
    assert.equal(h.host.querySelector('[data-id="F1"]').checked, p === '/q', p);
  }
});

test('the steps say where the check stands', async () => {
  const h = await setup(null);
  const at = async (run) => { h.run = run && { ...RUN, ...run }; await h.changed('/p'); return step(h); };
  assert.equal(step(h), 'done now - -');
  assert.equal(await at({ state: 'running', findings: [], other: [] }), 'done now - -');
  assert.equal(await at({}), 'done done now -');
  assert.equal(await at({ state: 'waiting', accepted: ['F1'] }), 'done done done now');
  assert.equal(await at({ state: 'done', accepted: ['F1'], results: [{ id: 'F1', done: true, note: '' }] }), 'done done done done');
  assert.equal(await at({ findings: [], other: [] }), 'done done - -');
  assert.equal(await at({ findings: [RUN.findings[2]] }), 'done done - -', 'nothing here can be picked');
  assert.match(h.host.querySelector('.pc-run-state').textContent, /^1 finding, all outside the project, so they are only shown here\.$/);
});

test('the form for the next run stands apart, and one that was refused says so there', async () => {
  const h = await setup(RUN);
  const form = h.document.querySelector('.pc-start');
  assert.deepEqual([form.parentNode === h.host.again, form.tagName], [true, 'DETAILS']);
  h.window.api.projectCheck.prepare = async () => ({ ok: false, reason: 'No.' });
  h.button('Check again').click();
  await settle();
  assert.equal(form.querySelector('[role="alert"]').textContent, 'No.');
  assert.equal(h.host.querySelector('[role="alert"]'), null);
});

test('while the session works the page says so, how long and with what; it can be stopped', async () => {
  const h = await setup(null);
  Object.defineProperty(h.window.HTMLElement.prototype, 'offsetParent', { get() { return this.parentNode; } });
  Object.defineProperty(h.document, 'hidden', { get: () => false });
  const line = () => h.host.querySelector('.pc-work').textContent;
  const spins = () => [h.host.steps.classList.contains('pc-works'), !!h.host.querySelector('.pc-spin:not(.pc-spin-waits)')];
  h.activity = { waits: false, since: Date.now() - 80000, text: 'Reading <b>A.md' };
  h.run = { ...RUN, state: 'running', findings: [], other: [] };
  await h.changed('/p');
  await settle();
  assert.match(line(), /^1:2\d · Reading <b>A\.md$/);
  assert.deepEqual(spins(), [true, true]);
  h.activity = { ...h.activity, waits: true, question: 'It has a question for you.' };
  await new Promise((r) => setTimeout(r, 1100));
  assert.match(h.host.querySelector('.pc-run-state').textContent, /waits for you\. It goes on when you have answered there/);
  assert.deepEqual([spins(), line()], [[false, false], 'It has a question for you.']);
  h.calls.length = 0;
  h.button('Go to the question').click();
  await settle();
  assert.equal(h.calls[0][0], 'open');
  h.calls.length = 0;
  h.button('Stop').click();
  await settle();
  assert.deepEqual(h.calls, [['stop', '/p']]);
  h.activity = null;
  h.run = { ...RUN, state: 'done', accepted: ['F1'], results: [{ id: 'F1', done: true, note: '' }], filing: true };
  await h.changed('/p');
  assert.match(h.host.querySelector('.pc-run-state').textContent, /is filing the defects/);
  assert.deepEqual([h.button('Discard the result'), h.document.querySelector('.pc-start'), !!h.button('Stop')], [undefined, null, true]);
  h.run = { ...h.run, filing: false };
  await h.changed('/p');
  assert.deepEqual([h.button('Stop'), spins(), !!h.document.querySelector('.pc-start')], [undefined, [false, false], true]);
});

test('the step the check stands at says what happens or what to do', async () => {
  const h = await setup(null);
  const names = async (run) => { h.run = run && { ...RUN, ...run }; await h.changed('/p'); return [...h.host.steps.children].map((s) => s.querySelector('.pc-step-name').textContent).join(' | '); };
  assert.equal(await names(null), 'Measured | Check | Pick | Apply');
  assert.equal(await names({ state: 'running', findings: [], other: [] }), 'Measured | Checking | Pick | Apply');
  assert.equal(await names({}), 'Measured | Checked | Your pick | Apply');
  assert.match(h.host.querySelector('.pc-run-state').textContent, /Tick what you want and apply it\. Until then nothing is changed\./);
  for (const [state, name] of [['applying', 'Applying'], ['waiting', 'Your answer'], ['stopped', 'Not finished']]) assert.equal(await names({ state, accepted: ['F1'] }), `Measured | Checked | Picked | ${name}`);
  assert.equal(await names({ state: 'done', accepted: ['F1'] }), 'Measured | Checked | Picked | Applied');
});

test('a permission and a question in words are answered on the page', async () => {
  const h = await setup(null);
  h.window.renderToolUse = (block) => { const el = h.document.createElement('pre'); el.textContent = block.input.command; return el; };
  const full = { id: 'q1', kind: 'approval', tool: 'Shell', input: { command: 'rm <b>a.md' }, message: 'Delete it', answers: { once: 'A', refuse: 'R' } };
  h.activity = { waits: true, ask: full, question: '', said: '', since: 1, text: '' };
  h.run = { ...RUN, state: 'applying', accepted: ['F1'] };
  await h.changed('/p');
  const card = h.host.querySelector('.conversation-approval');
  assert.match(card.textContent, /wants to run Shellrm <b>a\.mdDelete itAllow onceRefuse/);
  assert.equal(h.button('Go to the question'), undefined);
  assert.match(h.host.querySelector('.pc-run-state').textContent, /waits for your answer/);
  h.button('Allow once').focus();
  h.activity = { ...h.activity, ask: { id: 'q1' } };
  await h.changed('/p');
  assert.deepEqual([h.host.querySelector('.conversation-approval') === card, h.document.activeElement.textContent], [true, 'Allow once'], 'the same card after a redraw');
  h.calls.length = 0;
  h.window.api.projectCheck.answer = async () => ({ ok: false, reason: 'Gone.' });
  h.button('Allow once').click();
  await settle();
  assert.deepEqual([h.host.querySelector('.pc-error').textContent, h.button('Allow once').disabled], ['Gone.', false]);
  h.button('Allow once').focus();
  h.activity = { ...h.activity, ask: { ...full, id: 'q2' } };
  await h.changed('/p');
  assert.notEqual(h.host.querySelector('.conversation-approval'), card);
  assert.equal(h.document.activeElement.dataset.give, undefined, 'the keyboard is not put on the answer to another question');
  h.activity = { ...h.activity, ask: { id: 'q1' } };
  await h.changed('/p');
  assert.equal(h.host.querySelectorAll('.conversation-approval [data-give]').length, 2, 'a late word about one that is gone changes nothing');

  h.activity = { waits: false, ask: null, question: '', said: 'I shorten <b>it. All right?', turn: 7, since: 0, text: 'Reading a.md' };
  h.run = { ...h.run, state: 'waiting' };
  await h.changed('/p');
  assert.equal(h.host.querySelector('.conversation-approval'), null);
  assert.deepEqual([h.host.querySelector('.pc-said').textContent, h.host.querySelector('.pc-work').textContent], ['I shorten <b>it. All right?', '']);
  const given = [];
  h.window.api.projectCheck.answer = async (p, a) => { given.push(JSON.parse(JSON.stringify(a))); return { ok: true }; };
  const field = () => h.host.querySelector('[data-answer="reply"]');
  field().value = 'Yes';
  field().dispatchEvent(new h.window.Event('input'));
  field().dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'Enter' }));
  await settle();
  assert.deepEqual([given, field().value], [[{ text: 'Yes', to: 7 }], '']);
  field().value = 'half';
  field().dispatchEvent(new h.window.Event('input'));
  await h.changed('/p');
  assert.equal(field().value, 'half');
  h.activity = { ...h.activity, turn: 8 };
  await h.changed('/p');
  assert.equal(field().value, '', 'the next question starts empty');
});

test('a result is discarded after a question, and the page starts over with the same choice', async () => {
  const h = await setup({ ...RUN, state: 'applying', accepted: ['F1'] });
  assert.equal(h.button('Discard the result'), undefined, 'not while it is under way');
  h.run = { ...RUN, at: 2 };
  await h.changed('/p');
  h.calls.length = 0;
  const press = (text) => { h.button(text).focus(); h.button(text).click(); };
  press('Discard the result');
  assert.match(h.host.querySelector('.pc-ask').textContent, /Gone then: the findings, the defects that were not filed\. The project's files stay as they are now\./);
  press('Keep it');
  assert.deepEqual([h.host.querySelector('.pc-question').textContent, h.document.activeElement.dataset.action], ['Keep?', 'discard']);
  press('Discard the result');
  const go = h.host.querySelector('[data-action="discard-go"]');
  h.slow = 10; // the notice and the answer cross
  go.focus();
  go.click();
  for (let i = 0; i < 100 && h.document.activeElement.dataset.action !== 'start'; i++) await new Promise((res) => setTimeout(res, 20));
  assert.deepEqual(h.calls, [['discard', '/p']]);
  assert.equal(h.host.querySelector('.pc-finding'), null);
  assert.equal(h.document.activeElement.dataset.action, 'start');
  assert.equal(h.host.querySelector('.pc-start').tagName, 'DIV', 'unfolded, in the place of the result');
  assert.deepEqual([...h.host.querySelectorAll('[data-area]')].filter((a) => a.checked).map((a) => a.dataset.area), ['size', 'process']);
  assert.equal(h.host.querySelector('[data-action="issues"]').checked, false);
});

test('findings that arrive on the open page are ticked; by the recommendations no answer is asked for', async () => {
  const h = await setup({ ...RUN, state: 'running', findings: [], other: [] });
  assert.match(h.host.textContent, /is reading the project/);
  assert.equal(h.button('Start check'), undefined);
  h.run = RUN;
  await h.changed('/p');
  const way = h.host.querySelector('[data-action="way"]');
  way.value = 'recommended';
  way.dispatchEvent(new h.window.Event('change'));
  assert.equal(h.host.querySelector('.pc-finding input[type=text]'), null);
  assert.equal(h.host.querySelector('[data-action="apply"]').disabled, false);
});

test('what changed is listed with its change and the way back; a file changed since is asked about', async () => {
  const done = { ...RUN, other: [], state: 'done', accepted: ['F1'], results: [{ id: 'F1', done: true, note: '' }] };
  const h = await setup({ ...done, state: 'applying' });
  const row = (id, name, kind, state) => ({ id, name, kind, state });
  h.changes = { finished: true, files: [row('1', 'A".md', 'changed', 'applied'), row('2', 'gone.md', 'deleted', 'back'), row('3', 'new.md', 'new', 'edited')], lost: ['x.json'] };
  await h.changed('/p');
  assert.equal(h.host.querySelector('.pc-changes'), null, 'not while it is applied');
  h.run = done;
  await h.changed('/p');
  assert.deepEqual(titles(h), ['What was done', 'What changed', 'Not accepted', 'Outside the project']);
  assert.deepEqual([...h.host.querySelectorAll('.pc-change-line')].map((l) => l.textContent), ['ChangedA".mdTake back', 'Deletedgone.mdTaken backPut the change back', 'Newnew.mdChanged again sinceTake back']);
  assert.match(h.host.querySelector('.pc-lost').textContent, /no copy from before.*x\.json/);

  const name = () => h.host.querySelector('.pc-change-name');
  name().focus();
  name().click();
  await settle();
  assert.deepEqual([h.host.querySelector('.pc-diff .d-hunk').textContent, name().getAttribute('aria-expanded'), h.document.activeElement], ['@@ 1 @@', 'true', name()]);
  name().click();
  assert.equal(h.host.querySelector('.pc-diff'), null);

  h.calls.length = 0;
  h.button('Put the change back').focus();
  h.button('Put the change back').click();
  await settle();
  assert.equal(h.document.activeElement.dataset.take, 'gone.md', 'the keyboard stays, although the button was off meanwhile');
  assert.deepEqual(h.calls, [['take', '/p', { ids: ['2'], back: false }]]);
  h.calls.length = 0;
  let answer = { ok: false, conflicts: ['new.md'], token: 'T' };
  h.window.api.projectCheck.take = async (p, choice) => { h.calls.push(JSON.parse(JSON.stringify(choice))); return answer; };
  h.button('Take back all').click();
  await settle();
  assert.match(h.host.querySelector('.pc-ask').textContent, /new\.md may hold changes made after the check/);
  assert.equal(h.host.querySelector('.pc-error'), null);
  h.button('Leave everything as it is').focus();
  h.button('Leave everything as it is').click();
  assert.equal(h.document.activeElement.dataset.take, 'all');
  assert.equal(h.host.querySelector('.pc-ask'), null);
  h.button('Take back all').click();
  await settle();
  answer = { ok: true };
  h.button('Go on and overwrite').click();
  await settle();
  assert.deepEqual(h.calls, [{ ids: null, back: true }, { ids: null, back: true }, { ids: null, back: true, token: 'T' }]);
  assert.equal(h.host.querySelector('.pc-ask'), null);
});

test('defects are offered once at the end, the severe ones ticked', async () => {
  const h = await setup({ ...RUN, state: 'done', accepted: ['F1'], results: [{ id: 'F1', done: true, note: 'cut' }], before: [{ key: 'a', label: 'A', always: 1000 }], after: [{ key: 'a', label: 'A', always: 900 }] });
  assert.match(h.host.textContent, /1 finding applied, 0 skipped\. Nothing was committed\./);
  assert.deepEqual(titles(h), ['What was done', 'What changed', 'Not accepted', 'Outside the project', 'Possible defects found on the way']);
  assert.equal(h.host.querySelector('[data-action="apply"]'), null);
  assert.deepEqual([...h.host.querySelectorAll('.pc-other input')].map((c) => c.checked), [true, false]);
  h.button('File 1 defect').click();
  await settle();
  assert.deepEqual(h.calls, [['record', '/p', ['D1']]]);

  const on = await setup({ ...h.run, choice: { ...RUN.choice, issues: 'on' }, other: [{ ...RUN.other[0], due: true }, { ...RUN.other[1], severity: 'medium', due: true }, { ...RUN.other[1], id: 'D3', due: false }] });
  assert.deepEqual([...on.host.querySelectorAll('.pc-other input')].map((c) => c.checked), [true, true, false]);
  assert.match(on.host.querySelector('.pc-other').textContent, /filed as you chose.*Below the level you chose they are only listed/);
});

test('without a backend the page says what to switch on, and follows when it is', async () => {
  const h = await setup(null);
  const X = { label: 'X (GUI)', owner: 'X', ownerOff: false, mode: 'GUI', missing: false, reason: '' };
  let off = [X];
  let target = null;
  h.window.api.projectCheck.state = async () => ({ ok: true, target, off, run: null });
  const calls = [];
  h.window.api.openSettingsWindow = (...args) => calls.push(args);
  h.window.refreshCheckRun();
  await settle();
  assert.match(h.host.textContent, /The check runs on X \(GUI\), and that is switched off\. Set the mode of X so that it includes GUI, then save\./);
  h.button('Open the backend settings').click();
  assert.equal(JSON.stringify(calls), '[["global",null,{"cat":"backends"}]]');
  for (const [now, words] of [
    [{ ...X, ownerOff: true }, /Switch on X and set its mode so that it includes GUI, then save\./],
    [{ ...X, owner: '', mode: '' }, /that is switched off\. Switch it on, then save\./],
    [{ ...X, missing: true }, /cannot be started here\. Its command line tool was not found/],
    [{ ...X, missing: true, reason: 'Only a shim.' }, /cannot be started here\. Only a shim\./],
  ]) {
    off = [now];
    h.window.refreshCheckRun();
    await settle();
    assert.match(h.host.textContent, words);
  }
  target = TARGET;
  h.window.refreshCheckRun();
  await settle();
  assert.ok(h.button('Start check'), 'without opening the page again');
  h.host.querySelector('[data-field="level"]').value = '';
  h.window.refreshCheckRun();
  await settle();
  assert.equal(h.host.querySelector('[data-field="level"]').value, '', 'another setting leaves the form alone');
});

test('switching to another project during a start leaves its page usable and is not undone', async () => {
  const h = await setup(null);
  let go;
  h.window.api.projectCheck.prepare = () => new Promise((r) => { go = r; });
  h.button('Start check').click();
  h.show('/q');
  await settle();
  go({ ok: true, prompt: 'P', options: {} });
  await settle();
  assert.equal(h.button('Start check').disabled, false);
  assert.ok(!h.calls.some(([name]) => name === 'page'));
});

test('two notices before the page has read its first state do no harm', async () => {
  const h = await setup(RUN);
  Object.defineProperty(h.window.HTMLElement.prototype, 'offsetParent', { get() { return this.parentNode; } });
  h.show('/p');
  const answers = [];
  h.window.api.projectCheck.state = () => new Promise((r) => { answers.push(() => r({ ok: true, target: TARGET, run: RUN })); });
  const [first, second] = [h.changed('/p'), h.changed('/p')];
  answers[0]();
  await first; // overtaken by the second one, which has no answer yet
  answers[1]();
  await second;
  assert.equal(h.host.querySelectorAll('.pc-finding').length, 3);
});

test('no findings is said, a refusal too, and a report elsewhere brings a notice', async () => {
  const h = await setup({ ...RUN, findings: [], other: [] });
  assert.match(h.host.textContent, /Nothing to do\. The setup fits\./);
  h.window.api.projectCheck.prepare = async () => ({ ok: false, reason: 'No.' });
  h.button('Check again').click();
  await settle();
  assert.equal(h.document.querySelector('[role="alert"]').textContent, 'No.');
  h.run = RUN;
  await h.changed('/q');
  assert.deepEqual(h.calls.at(-1), ['toast', 'Project check · /q: 3 findings.']);
});

test('a run that did not finish says so, and nothing is taken for done', async () => {
  const tried = (f) => (f.id === 'F3' ? f : { ...f, tried: { how: 'unsure' } });
  const h = await setup({ ...RUN, state: 'stopped', accepted: ['F1', 'F2'], findings: RUN.findings.map(tried) });
  const text = () => h.document.body.textContent;
  assert.match(text(), /This run did not finish\. The session stopped before it said what became of the 2 findings you picked: some may be done/);
  assert.ok(h.document.querySelector('.pc-run-head.pc-ask'), 'it stands out');
  assert.match(h.host.steps.querySelector('[aria-current]').textContent, /Not finished/);
  assert.match(text(), /Picked, but not confirmed/);
  assert.match(text(), /The app knows of no changed file/);
  assert.equal(h.document.querySelectorAll('.pc-finding input:checked').length, 0, 'none is ticked by itself');
  assert.doesNotMatch(text(), /What was done/);

  h.run = { ...RUN, state: 'stopped', findings: [], other: [] };
  h.changed('/p');
  await settle();
  assert.match(text(), /The check did not finish\. .* no result, and nothing was changed/);
  assert.equal(h.button('Keep the changes'), undefined);

  h.run = { ...h.run, at: 9 };
  h.show('/q');
  await settle();
  h.calls.length = 0;
  h.changed('/p');
  h.changed('/p');
  await settle();
  assert.deepEqual(h.calls.filter(([n]) => n === 'toast'), [['toast', 'Project check · /p: did not finish.']], 'said once');
});

test('the changes are kept after a look at what that means; what the session left open is the user\'s to say', async () => {
  const h = await setup({ ...RUN, state: 'done', accepted: ['F1'], results: [{ id: 'F1', done: true, note: 'ok' }], other: [] });
  const of = (id, more) => ({ id, changed: [], back: [], lost: [], ...more });
  h.changes = { files: [{ id: 'c1', name: 'A.md', kind: 'changed', state: 'applied' }], lost: ['B.md'], touched: [of('F1', { changed: ['A.md'] }), of('F2', { lost: ['B.md'] })] };
  h.changed('/p');
  await settle();
  const text = () => h.document.body.textContent;
  h.pending = true;
  h.changed('/p');
  await settle();
  assert.equal(h.button('Keep the changes'), undefined, 'not while the app still notes them');
  h.pending = false;
  h.changed('/p');
  await settle();
  h.button('Keep the changes').click();
  assert.match(text(), /1 finding is done and leaves the list, 1 stays open to be ticked again\. After this the files cannot be taken back here/);
  assert.equal(h.calls.some(([n]) => n === 'keep'), false, 'asked first');
  const { touched } = h.changes;
  h.changes = { ...h.changes, touched: [of('F1', { back: ['A.md'] })] };
  h.changed('/p');
  await settle();
  assert.match(text(), /0 findings are done and leave the list, 2 stay open to be ticked again\. A finding whose file you took back stays open/);
  h.changes = { ...h.changes, touched };
  h.changed('/p');
  await settle();
  h.document.querySelector('[data-action="keep-not"]').click();
  assert.equal(h.document.querySelector('[data-action="keep-go"]'), null);

  h.run = { ...RUN, state: 'stopped', accepted: ['F1', 'F2'], other: [], findings: RUN.findings.map((f) => (f.id === 'F3' ? f : { ...f, tried: { how: 'unsure' } })) };
  h.changed('/p');
  await settle();
  h.button('Keep the changes').click();
  const ticks = [...h.document.querySelectorAll('.pc-changes .pc-ask input')];
  assert.deepEqual(ticks.map((t) => [t.dataset.id, t.checked]), [['keep-F1', false], ['keep-F2', false]], 'the app does not guess');
  assert.deepEqual([...h.document.querySelectorAll('.pc-changes .pc-row .pc-hint')].map((e) => e.textContent), ['Changed: A.md', 'Changed, or possibly so: B.md']);
  ticks[0].click();
  assert.match(text(), /1 finding is done and leaves the list, 1 stays open/);
  h.run = { ...RUN, closed: [{ id: 'F1', title: 'Plans' }], other: [], findings: [{ ...RUN.findings[1], tried: { how: 'unsure' } }, RUN.findings[2]] };
  h.changes = null;
  h.document.querySelector('[data-action="keep-go"]').click();
  await settle();
  assert.deepEqual(h.calls.filter(([n]) => n === 'keep'), [['keep', '/p', { done: ['F1'] }]]);
  assert.match(text(), /1 done, 1 still open\. Tick what you want/);
  assert.match(text(), /Not confirmed/);
  assert.match(h.host.steps.querySelector('[aria-current]').textContent, /Your pick/);
  assert.equal(h.document.querySelectorAll('.pc-finding input:checked').length, 0);
  assert.match(h.document.querySelector('[data-action="closed"]').textContent, /1 done/);

  h.run = { ...h.run, closed: [{ id: 'F1', title: 'Plans' }, { id: 'F2', title: 'p' }], findings: [] };
  h.changed('/p');
  await settle();
  assert.match(text(), /2 findings are done\. Nothing is left open/);
  assert.equal(h.host.steps.querySelectorAll('.pc-step-done').length, 4);
});

test('every round starts with nothing ticked and a closed panel; a refused one keeps the ticks', async () => {
  const open = { ...RUN, other: [], at: 5, closed: [{ id: 'F9', title: 'x' }], round: 1, findings: RUN.findings.map((f) => (f.id === 'F1' ? { ...f, tried: { how: 'unsure' } } : f)) };
  const h = await setup(open);
  const show = async (run) => { h.run = run; h.changed('/p'); await settle(); };
  const ticked = () => [...h.document.querySelectorAll('.pc-finding input:checked')].map((b) => b.dataset.id);
  assert.deepEqual(ticked(), []);
  h.document.querySelector('.pc-finding [data-id="F1"]').click();
  const applying = { ...open, state: 'applying', accepted: ['F1'], round: 2 };
  await show(applying);
  await show(open);
  assert.deepEqual(ticked(), ['F1'], 'the session did not take it');
  await show(applying);
  h.calls.length = 0;
  await show({ ...applying, state: 'stopped' });
  assert.deepEqual(ticked(), []);
  h.button('Go on with the findings').click();
  await show({ ...applying, round: 3 });
  await show({ ...applying, state: 'stopped', round: 3 });
  assert.equal(h.document.querySelector('[data-action="keep-go"]'), null, 'opened by the user alone');
  await show(open);
  assert.deepEqual(h.calls.filter(([n]) => n === 'toast').map(([, m]) => m), ['Project check · /p: did not finish.', 'Project check · /p: did not finish.'], 'once a round, and none for what the user kept');
});
