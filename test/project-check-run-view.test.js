'use strict';
// #964 (spec 57): the page's judging half over jsdom with a stubbed main.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const FILE = path.join(__dirname, '..', 'src', 'renderer', 'views', 'project-check-run.js');
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const TARGET = { id: 'x', label: 'X', options: { gate: 'read' }, fields: ['level'] };
const RUN = {
  at: 1, sessionId: 's1', state: 'reported', up: true, before: [], after: [], results: [], choice: { areas: ['size', 'process'], defects: 'ask' },
  findings: [
    { id: 'F1', check: 'process', title: '<img src=y> Plans', effort: 'small', file: 'A.md', line: 4, problem: '<img src=x>', proposal: 'Shorter.', tokens: 1200, question: '', recommendation: '', outside: false },
    { id: 'F2', check: 'size', file: 'B.md', line: null, problem: 'p', proposal: 'q', tokens: null, question: 'Keep?', recommendation: 'Yes.', outside: false },
    { id: 'F3', check: 'size', file: '/home/A.md', line: 1, problem: 'p', proposal: 'q', tokens: null, question: '', recommendation: '', outside: true },
  ],
  other: [{ id: 'D1', file: 'x.js', line: 2, problem: 'wrong sum', severe: true }, { id: 'D2', file: '', line: null, problem: 'typo', severe: false }],
};

async function setup(run) {
  const dom = new JSDOM('<!DOCTYPE html><body></body>', { url: 'http://localhost/', runScripts: 'outside-only' });
  const { window } = dom;
  const h = { calls: [], run, window, document: window.document };
  const log = (name, answer) => async (...args) => { h.calls.push([name, ...JSON.parse(JSON.stringify(args))]); return answer; };
  Object.assign(window, {
    api: {
      getEffectiveSettings: async () => ({}),
      projectCheck: {
        state: async () => ({ ok: true, target: TARGET, run: h.run }), prepare: log('prepare', { ok: true, prompt: 'P', options: { gate: 'read', projectCheck: true } }),
        apply: log('apply', { ok: true }), record: log('record', { ok: true }), onChanged: (cb) => { h.changed = cb; },
      },
    },
    getBackend: () => ({ id: 'x', configFields: [{ id: 'level', label: 'Level', type: 'select', choices: ['', 'low'], default: '' }] }),
    storedDefaultsFor: () => ({ level: 'low' }), modelChoices: { selectAttrs: () => '', bind() {} }, sessionMap: new window.Map([['s1', { sessionId: 's1' }]]),
    openSession: log('open'), launchNewSession: log('launch', undefined), openProjectCheck: log('page'), showControlToast: (t) => h.calls.push(['toast', t.message]),
    sidebarShortName: (p) => p, findProjectGroup: () => null,
  });
  vm.runInContext(fs.readFileSync(FILE, 'utf8'), dom.getInternalVMContext(), { filename: FILE });
  h.host = window.document.body.appendChild(window.openCheckRun({ path: '/p', label: 'P' }));
  h.button = (text) => [...h.host.querySelectorAll('button')].find((b) => b.textContent.startsWith(text));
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
  h.host.querySelector('[data-action="defects"]').value = 'collect';
  h.button('Start check').click();
  await settle();
  assert.deepEqual(h.calls, [['prepare', '/p', { areas: ['size', 'process'], defects: 'collect' }], ['launch', { projectPath: '/p' }, { level: 'low', gate: 'read', projectCheck: true, backendId: 'x' }, 'P'], ['page', '/p', 'P']]);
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
  assert.deepEqual(h.calls, [['apply', '/p', { ids: ['F2'], answers: { F2: 'No' }, mode: 'clarify-first' }]]);
});

test('a larger rework is marked and not ticked, and what is to do by hand is said', async () => {
  const h = await setup({ ...RUN, findings: [{ ...RUN.findings[0], effort: 'small', files: ['docs/b.md', 'c.md'], byHand: 'The memory file.' }, { ...RUN.findings[1], effort: 'large' }] });
  assert.deepEqual([...h.host.querySelectorAll('.pc-finding input[type=checkbox]')].map((c) => c.checked), [true, false]);
  assert.deepEqual(titles(h), ['Small changes', 'Larger rework']);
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

const titles = (h) => [...h.host.querySelectorAll('.pc-card-title')].filter((t) => t.tagName === 'H2').map((t) => t.textContent);
const step = (h) => [...h.host.steps.children].map((s) => (s.hasAttribute('aria-current') ? 'now' : s.classList.contains('pc-step-done') ? 'done' : '-')).join(' ');

test('what the ticked findings save follows the ticks', async () => {
  const h = await setup({ ...RUN, before: [{ key: 'b', label: 'B', always: 0 }, { key: 'a', label: 'A', always: 1500 }] });
  const saved = () => /stays ≈ ([\d,]+)goes with the ticked findings ≈ ([\d,]+)/.exec(h.host.textContent).slice(1);
  assert.match(h.host.textContent, /≈ 1,500 tokens in every session of A/);
  const open = () => [...h.host.querySelectorAll('[aria-expanded="true"]')].map((b) => b.dataset.open);
  assert.deepEqual(open(), ['F2'], 'the one with a question');
  const marked = () => [...h.host.querySelectorAll('.pc-level')].filter((e) => e.textContent === 'Question').length;
  assert.equal(marked(), 0);
  h.host.querySelector('[data-open="F2"]').click();
  assert.equal(marked(), 1, 'folded, it says that it waits for an answer');
  assert.deepEqual(saved(), ['300', '1,200']);
  h.host.querySelector('[data-id="F1"]').click();
  assert.deepEqual(saved(), ['1,500', '0']);
  h.run = { ...h.run, state: 'done', accepted: ['F2'], results: [{ id: 'F2', done: true, note: 'Moved.' }] };
  await h.changed('/p');
  assert.deepEqual(open(), [], 'the results in one line each');
  assert.match(h.host.textContent, /DoneSizeB\.mdMoved\./);
});

test('the saving counts for the CLI that loads the files, and is left out where that is not known', async () => {
  const before = [{ key: 'a', label: 'A', always: 3000 }, { key: 'b', label: 'B', always: 8000 }];
  const [one, two, three] = RUN.findings;
  const h = await setup({ ...RUN, before, findings: [{ ...one, loadedBy: ['a'] }, { ...two, tokens: 500, loadedBy: [] }, three] });
  assert.match(h.host.textContent, /≈ 3,000 tokens in every session of A.*stays ≈ 1,800goes with the ticked findings ≈ 1,200/);
  assert.match(h.host.textContent, /≈ 1,200 tokens less/);
  const old = await setup({ ...RUN, before });
  assert.doesNotMatch(old.host.textContent, /stays/);
});

test('text that is new to a CLI is shown without a share', async () => {
  const h = await setup({ ...RUN, state: 'done', accepted: ['F1'], before: [{ key: 'a', label: 'A', always: 0 }], after: [{ key: 'a', label: 'A', always: 300 }] });
  assert.match(h.host.textContent, /≈ 300 tokens more text in every session of A.*Before≈ 0After≈ 300/);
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
  h.host.querySelector('[data-field="level"]').focus();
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
    h.host.replaceWith(h.window.openCheckRun({ path: p, label: p }));
    h.host = h.document.querySelector('.pc-run');
    await settle();
    assert.equal(h.host.querySelector('[data-id="F1"]').checked, p === '/q', p);
  }
});

test('the steps say where the check stands, and the part leads only when there is something to read', async () => {
  const h = await setup(null);
  const at = async (run) => { h.run = run && { ...RUN, ...run }; await h.changed('/p'); return `${step(h)} ${h.host.dataset.leads}`; };
  assert.equal(`${step(h)} ${h.host.dataset.leads}`, 'done now - - false');
  assert.equal(await at({ state: 'running', findings: [], other: [] }), 'done now - - true');
  assert.equal(await at({}), 'done done now - true');
  assert.equal(await at({ state: 'waiting', accepted: ['F1'] }), 'done done done now true');
  assert.equal(await at({ state: 'done', accepted: ['F1'], results: [{ id: 'F1', done: true, note: '' }] }), 'done done done done true');
  assert.equal(await at({ findings: [], other: [] }), 'done done - - false');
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

test('defects are offered once at the end, the severe ones ticked', async () => {
  const h = await setup({ ...RUN, state: 'done', accepted: ['F1'], results: [{ id: 'F1', done: true, note: 'cut' }], before: [{ key: 'a', label: 'A', always: 1000 }], after: [{ key: 'a', label: 'A', always: 900 }] });
  assert.match(h.host.textContent, /1 finding applied, 0 skipped\. Nothing was committed\..*10 % less text in every session of A.*Before≈ 1,000After≈ 900/);
  assert.deepEqual(titles(h), ['What was done', 'Not accepted', 'Outside the project', 'Possible defects found on the way']);
  assert.equal(h.host.querySelector('[data-action="apply"]'), null);
  assert.deepEqual([...h.host.querySelectorAll('.pc-other input')].map((c) => c.checked), [true, false]);
  h.button('Record 1 defect').click();
  await settle();
  assert.deepEqual(h.calls, [['record', '/p', ['D1']]]);
});

test('switching to another project during a start leaves its page usable and is not undone', async () => {
  const h = await setup(null);
  let go;
  h.window.api.projectCheck.prepare = () => new Promise((r) => { go = r; });
  h.button('Start check').click();
  h.host.replaceWith(h.window.openCheckRun({ path: '/q', label: 'Q' }));
  h.host = h.document.querySelector('.pc-run');
  await settle();
  go({ ok: true, prompt: 'P', options: {} });
  await settle();
  assert.equal(h.button('Start check').disabled, false);
  assert.ok(!h.calls.some(([name]) => name === 'page'));
});

test('two notices before the page has read its first state do no harm', async () => {
  const h = await setup(RUN);
  Object.defineProperty(h.window.HTMLElement.prototype, 'offsetParent', { get() { return this.parentNode; } });
  h.host.replaceWith(h.window.openCheckRun({ path: '/p', label: 'P' }));
  h.host = h.document.querySelector('.pc-run');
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
  assert.equal(h.host.querySelector('[role="alert"]').textContent, 'No.');
  h.run = RUN;
  await h.changed('/q');
  assert.deepEqual(h.calls.at(-1), ['toast', 'Project check · /q: 3 findings.']);
});
