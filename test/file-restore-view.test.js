'use strict';
// The question, the restore and the undo as the conversation view offers them (#924): src/renderer/session/file-restore.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createFileRestore, restoreMessage, restoreDetails } = require('../src/renderer/session/file-restore.js');

const PREVIEW = { ok: true, token: 't1', files: [{ name: 'a.txt', state: 'file', changedSince: true }, { name: 'b.txt', state: 'missing', changedSince: null }], insertions: 1, deletions: 3, conversation: { possible: true, reason: null } };
const wait = () => new Promise((r) => setTimeout(r, 5));

function mount(t, { answers = [], api = {} }) {
  const { window } = new JSDOM('<div id="p">hello</div>');
  const calls = []; const dialogs = []; const messages = []; const notices = []; const forks = [];
  const door = (name, fallback) => async (...args) => { calls.push([name, ...args]); const a = api[name] || fallback; return typeof a === 'function' ? a(...args) : a; };
  window.api = { agent: { restorePreview: door('preview', PREVIEW), restoreFiles: door('restore', { ok: true, id: 'r1', restored: 2, left: 0, forkAt: 'a1', forkFrom: 'parent' }), restoreUndo: door('undo', { ok: true, files: 2 }), restorePending: door('pending', { ok: true, restore: null }) } };
  const globals = { window, setIcon: (el, svg) => { el.innerHTML = svg; }, showControlDialog: async (o) => { dialogs.push(o); return answers.shift(); }, showControlMessage: (o) => { messages.push(o); }, forkSessionBefore: async (s, o) => { forks.push([s.sessionId, o]); } };
  const before = Object.fromEntries(Object.keys(globals).map((k) => [k, global[k]]));
  Object.assign(global, globals);
  t.after(() => Object.assign(global, before));
  const view = createFileRestore({ session: () => ({ sessionId: 's1', projectPath: '/p' }), promptText: () => 'hello', notice: (level, text, actions) => notices.push({ level, text, actions }) });
  const el = window.document.getElementById('p');
  view.decorate(el, { restorePoint: 'u2' });
  return { view, press: async () => { el.querySelector('.conversation-restore-btn').click(); await wait(); }, calls, dialogs, messages, notices, forks, button: el.querySelector('button') };
}

test('the question says what goes, whose changes go with it, and what stays', () => {
  const text = restoreMessage(PREVIEW);
  assert.match(text, /2 files go back to before this prompt: 1 line added, 3 removed/);
  assert.match(text, /One of them was changed after the session's last edit/);
  assert.match(text, /Changes you or another session made to these files since then go too/);
  assert.match(text, /only a shell command or a subagent changed stay/);
  assert.deepEqual(restoreDetails(PREVIEW), [{ label: 'a.txt', value: 'changed after the session\'s last edit' }, { label: 'b.txt', value: 'not there now' }]);
  const many = { files: Array.from({ length: 15 }, (_, i) => ({ name: `${i}`, state: 'file' })) };
  assert.deepEqual(restoreDetails(many).at(-1), { label: '3 more files', value: '' });
});

test('Cancel changes nothing; the button is named and the caret starts on Cancel', async (t) => {
  const m = mount(t, { answers: [false] });
  assert.equal(m.button.getAttribute('aria-label'), 'Restore files to before this prompt');
  await m.press();
  assert.equal(m.dialogs[0].initialFocus, 'cancel');
  assert.deepEqual(m.calls.map((c) => c[0]), ['preview']);
});

test('Files only restores the confirmed list and offers the undo; the undo takes its button away', async (t) => {
  const m = mount(t, { answers: [true] });
  await m.press();
  assert.deepEqual(m.calls, [['preview', 's1', 'u2'], ['restore', 's1', 'u2', 't1']]);
  assert.deepEqual(m.forks, []);
  assert.equal(m.notices[0].actions[0].label, 'Undo restore');
  assert.equal(await m.notices[0].actions[0].run(), true);
  assert.match(m.notices[1].text, /undone: 2 files are as before it/);
});

test('Files and conversation opens the copy that ends before the prompt, with its words', async (t) => {
  const m = mount(t, { answers: ['secondary'] });
  await m.press();
  assert.deepEqual(m.forks, [['s1', { forkAt: 'a1', forkFrom: 'parent', text: 'hello' }]]);
  const no = mount(t, { answers: [false], api: { preview: { ...PREVIEW, conversation: { possible: false, reason: 'It was compacted.' } } } });
  await no.press();
  assert.equal(no.dialogs[0].secondaryLabel, undefined);
  assert.match(no.dialogs[0].message, /It was compacted\.$/);
});

test('a list that moved is asked about again, on the new token', async (t) => {
  let n = 0;
  const m = mount(t, { answers: [true, true], api: { restore: () => (n++ ? { ok: true, id: 'r1', restored: 1, left: 0 } : { ok: false, changed: true, error: 'The files changed.', preview: { ...PREVIEW, token: 't2' } }) } });
  await m.press();
  assert.match(m.dialogs[1].message, /^The files changed\./);
  assert.deepEqual(m.calls.filter((c) => c[0] === 'restore').map((c) => c[3]), ['t1', 't2']);
});

test('an undo over later work asks first, and again when the files moved meanwhile', async (t) => {
  let n = 0;
  const undo = (id, restoreId, token) => (token === 'k2' ? { ok: true, files: 1 } : { ok: false, conflicts: n++ ? ['a.txt', 'b.txt'] : ['a.txt'], token: `k${n}` });
  const m = mount(t, { answers: [true, false], api: { undo } });
  await m.press();
  const { run } = m.notices[0].actions[0];
  assert.equal(await run(), false);
  assert.deepEqual(m.dialogs[1].details, [{ label: 'a.txt', value: 'changed since' }]);
  n = 0;
  const two = mount(t, { answers: [true, true, true], api: { undo } });
  await two.press();
  assert.equal(await two.notices[0].actions[0].run(), true);
  assert.deepEqual(two.dialogs.slice(1).map((d) => d.details.length), [1, 2]);
  assert.deepEqual(two.calls.filter((c) => c[0] === 'undo').map((c) => c.slice(2)), [['r1'], ['r1', 'k1'], ['r1', 'k2']], 'each names its restore and the list it answers');
});

test('no answer is said as such and offers the copies; what the session holds back is named', async (t) => {
  const m = mount(t, { answers: [true], api: { restore: { ok: false, unknown: true, id: 'r9', error: 'No answer yet.' }, undo: { ok: true, files: 1, kept: true } } });
  await m.press();
  assert.deepEqual([m.notices[0].level, m.notices[0].text, m.messages.length], ['warning', 'No answer yet.', 0]);
  assert.equal(await m.notices[0].actions[0].run(), false, 'the offer stays while the copies do');
  assert.match(restoreMessage({ ...PREVIEW, skipped: 1, tasks: 1 }), /1 more file has no usable copy and stays as it is\. A background task/);
  assert.match(restoreMessage({ ...PREVIEW, files: PREVIEW.files.slice(0, 1) }), /1 file goes back.*It was changed after/);
});

test('a refusal and an empty list are said, and a restore from before the mount can still be undone', async (t) => {
  const m = mount(t, { api: { preview: { ok: false, error: 'Wait for the current turn.' }, pending: { ok: true, restore: { id: 'r1', at: 0, files: 2, unknown: false } } } });
  await m.press();
  assert.equal(m.messages[0].message, 'Wait for the current turn.');
  await m.view.offerPending();
  assert.match(m.notices[0].text, /2 files were restored to an earlier prompt/);
  const none = mount(t, { api: { preview: { ...PREVIEW, files: [] } } });
  await none.press();
  assert.equal(none.messages[0].title, 'Nothing to restore');
});
