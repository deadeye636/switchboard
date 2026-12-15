// The cross-project access question as the renderer draws it (#918, spec 51 O4, O16, T7b): the app's own dialog kit,
// Deny as the default, Escape = Deny, a click beside the box does nothing, a cancel push closes it without an answer.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const DIR = path.join(__dirname, '..', 'src', 'renderer', 'dialogs');

function setup() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const ctx = dom.getInternalVMContext();
  window.escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  for (const f of ['control-dialogs.js', 'project-access-ask.js']) vm.runInContext(fs.readFileSync(path.join(DIR, f), 'utf8'), ctx, { filename: f });
  const doc = window.document;
  const handlers = {};
  const answers = [];
  const api = {
    onProjectAccessAsk: (cb) => { handlers.ask = cb; return () => { handlers.ask = null; }; },
    onProjectAccessAskCancel: (cb) => { handlers.cancel = cb; return () => { handlers.cancel = null; }; },
    answerProjectAccessAsk: async (id, response) => { answers.push([id, response]); return { ok: true }; },
  };
  const unbind = vm.runInContext('bindProjectAccessAsk', ctx)(api, vm.runInContext('(o) => showControlDialog(o)', ctx));
  const tick = () => new Promise(r => window.setTimeout(r, 0));
  const ask = { id: 'a1', message: 'Let sessions of A read B?', detail: 'Their text goes to the vendor.', buttons: ['Allow for this session', 'Allow always', 'Deny'] };
  const key = (k) => doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  return { window, doc, handlers, answers, api, unbind, tick, ask, key, overlay: () => doc.querySelector('.control-dialog-overlay[data-project-access-ask]') };
}

test('the box is the kit dialog with the three buttons, the wording, and opens on Deny', async () => {
  const t = setup();
  try {
    t.handlers.ask(t.ask);
    await t.tick();
    const o = t.overlay();
    assert.equal(o.getAttribute('data-project-access-ask'), 'a1');
    assert.equal(o.querySelector('.control-dialog-confirm').textContent, 'Allow for this session');
    assert.equal(o.querySelector('.control-dialog-secondary').textContent, 'Allow always');
    assert.equal(o.querySelector('.control-dialog-cancel').textContent, 'Deny');
    assert.match(o.querySelector('.control-dialog p').textContent, /read B\? Their text goes to the vendor\./);
    assert.equal(t.doc.activeElement, o.querySelector('.control-dialog-cancel'), 'Enter lands on Deny');
  } finally { t.window.close(); }
});

test('each button answers with main\'s index, once, and closes the box', async () => {
  const t = setup();
  try {
    for (const [sel, index] of [['.control-dialog-confirm', 0], ['.control-dialog-secondary', 1], ['.control-dialog-cancel', 2]]) {
      t.handlers.ask({ ...t.ask, id: `id${index}` });
      t.overlay().querySelector(sel).click();
      await t.tick();
      assert.deepEqual(t.answers.at(-1), [`id${index}`, index]);
      assert.equal(t.overlay(), null);
    }
    assert.equal(t.answers.length, 3);
  } finally { t.window.close(); }
});

test('Escape is Deny; a click on the backdrop answers nothing and leaves the box open', async () => {
  const t = setup();
  try {
    t.handlers.ask(t.ask);
    t.overlay().dispatchEvent(new t.window.MouseEvent('click', { bubbles: true }));
    await t.tick();
    assert.ok(t.overlay(), 'still open after a backdrop click');
    assert.deepEqual(t.answers, []);
    t.key('Escape');
    await t.tick();
    assert.equal(t.overlay(), null);
    assert.deepEqual(t.answers, [['a1', 2]]);
  } finally { t.window.close(); }
});

test('the cancel push closes the box without an answer; an unknown id does nothing', async () => {
  const t = setup();
  try {
    t.handlers.ask(t.ask);
    t.handlers.cancel('other');
    await t.tick();
    assert.ok(t.overlay());
    t.handlers.cancel('a1');
    await t.tick();
    assert.equal(t.overlay(), null);
    assert.deepEqual(t.answers, []);
    t.handlers.cancel('a1');
  } finally { t.window.close(); }
});

test('a malformed ask is ignored, a repeated id opens no second box, unbind closes what is open', async () => {
  const t = setup();
  try {
    t.handlers.ask(null);
    t.handlers.ask({ id: 'x', message: 'm', buttons: ['a', 'b'] });
    t.handlers.ask({ message: 'm', buttons: ['a', 'b', 'c'] });
    assert.equal(t.doc.querySelectorAll('.control-dialog-overlay').length, 0);
    t.handlers.ask(t.ask);
    t.handlers.ask(t.ask);
    assert.equal(t.doc.querySelectorAll('.control-dialog-overlay').length, 1);
    t.unbind();
    await t.tick();
    assert.equal(t.doc.querySelectorAll('.control-dialog-overlay').length, 0);
    assert.deepEqual(t.answers, []);
    assert.equal(t.handlers.ask, null);
  } finally { t.window.close(); }
});

test('Enter with the focus on the page (after a click beside the box) answers nothing; Enter on Deny denies (G1)', async () => {
  const t = setup();
  try {
    t.handlers.ask(t.ask);
    t.overlay().dispatchEvent(new t.window.MouseEvent('click', { bubbles: true }));
    t.doc.activeElement.blur();
    t.key('Enter');
    await t.tick();
    assert.ok(t.overlay());
    assert.deepEqual(t.answers, []);
    const deny = t.overlay().querySelector('.control-dialog-cancel');
    deny.focus();
    deny.dispatchEvent(new t.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    deny.click();
    await t.tick();
    assert.deepEqual(t.answers, [['a1', 2]]);
  } finally { t.window.close(); }
});

test('a dialog stacked over the ask takes Escape and Enter, one at a time; the ask stays open (G1b)', async () => {
  const t = setup();
  try {
    t.handlers.ask(t.ask);
    t.window.showControlDialog({ title: 'Other', message: 'x' });
    await t.tick();
    assert.equal(t.doc.querySelectorAll('.control-dialog-overlay').length, 2);
    t.key('Escape');
    await t.tick();
    assert.equal(t.doc.querySelectorAll('.control-dialog-overlay').length, 1, 'only the top one closed');
    assert.ok(t.overlay());
    assert.deepEqual(t.answers, []);
    t.window.showControlDialog({ title: 'Other', message: 'x' });
    await t.tick();
    t.doc.activeElement.dispatchEvent(new t.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await t.tick();
    assert.equal(t.doc.querySelectorAll('.control-dialog-overlay').length, 1, 'Enter closed only the top one');
    assert.ok(t.overlay());
    assert.deepEqual(t.answers, [], 'the ask was not answered by the keys meant for the dialog above it');
  } finally { t.window.close(); }
});
