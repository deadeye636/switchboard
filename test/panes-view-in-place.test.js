// DOM coverage for src/renderer/views/panes-view.js: when a render moves something and when it does not (#998).
//
// A render used to rebuild the pane tree and move every open session's container into it, so a tab switch
// cost more with every session open. It rebuilds only when a pane does not hold what it should. Both halves
// are held here: a switch moves nothing and still leaves the pane right, and every change of structure rebuilds.
// The rest of the file's coverage is in the other test/panes-view*.test.js files.

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { setupPanesDom, twoPanes } = require('./helpers/panes-dom');

const root = (h) => h.document.getElementById('terminals').firstElementChild;
const bodyOf = (h) => h.document.querySelector('.pane.pane-active .pane-body');
const el = (h, id) => h.openSessions.get(id).element;

// One pane holding the given sessions, the last one on top.
async function onePane(h, ids) {
  h.enable();
  for (const id of ids) { await h.open(id); h.panes.show(id); await h.settle(); }
}

// Run `change` and answer what the render did: whether #terminals got a new tree, and which elements were
// moved. The observer sees a move even when the element ends up in the same place.
async function watchRender(h, change) {
  const terminals = h.document.getElementById('terminals');
  const before = root(h);
  let replaced = 0;
  const real = terminals.replaceChildren;
  terminals.replaceChildren = (...args) => { replaced++; return real.apply(terminals, args); };
  const moved = new Set();
  const collect = (records) => {
    for (const r of records) {
      for (const n of [...r.addedNodes, ...r.removedNodes]) {
        if (n.classList && (n.classList.contains('terminal-container') || n.classList.contains('pane-hosted'))) moved.add(n);
      }
    }
  };
  const observer = new h.window.MutationObserver(collect);
  observer.observe(h.document.body, { childList: true, subtree: true });
  await change();
  await h.settle();
  collect(observer.takeRecords());
  observer.disconnect();
  terminals.replaceChildren = real;
  return { rebuilt: replaced > 0 || root(h) !== before, moved: [...moved] };
}

test('a tab switch in one pane moves no element and builds no tree (#998)', async () => {
  const h = setupPanesDom();
  try {
    await onePane(h, ['a', 'b', 'c']);
    const did = await watchRender(h, () => h.panes.show('a'));
    assert.equal(did.rebuilt, false);
    assert.deepEqual(did.moved, []);

    const active = h.document.querySelectorAll('.session-tab.active');
    assert.equal(active.length, 1);
    assert.equal(active[0].dataset.sessionId, 'a');
    assert.equal(bodyOf(h).getAttribute('aria-labelledby'), active[0].id, 'the body is named after the tab on top');
    assert.deepEqual(['a', 'b', 'c'].map((id) => el(h, id).classList.contains('visible')), [true, false, false]);
    assert.match(h.document.querySelector('.pane-actionbar-name').textContent, /a/, 'the bar is the shown session\'s');
    assert.equal(h.openSessions.get('a').focusCalls.length > 0, true, 'and it has the caret');
  } finally { h.destroy(); }
});

test('switching to a session in another pane moves nothing and marks that pane (#998)', async () => {
  const h = setupPanesDom();
  try {
    await twoPanes(h);
    const paneOfA = el(h, 'a').closest('.pane');
    assert.equal(paneOfA.classList.contains('pane-active'), false);
    const did = await watchRender(h, () => h.panes.show('a'));
    assert.equal(did.rebuilt, false);
    assert.deepEqual(did.moved, []);
    assert.equal(paneOfA.classList.contains('pane-active'), true);
    assert.equal(h.document.querySelectorAll('.pane-active').length, 1);
  } finally { h.destroy(); }
});

test('a switch between a session and a hosted view only hides and shows (#998)', async () => {
  const h = setupPanesDom();
  try {
    await onePane(h, ['a']);
    h.panes.openViewTab('plan');
    await h.settle();
    const plan = h.document.getElementById('plan-viewer');

    const away = await watchRender(h, () => h.panes.show('a'));
    assert.equal(away.rebuilt, false);
    assert.deepEqual(away.moved, []);
    assert.equal(plan.classList.contains('pane-hosted-hidden'), true);
    assert.ok(h.document.querySelector('.pane-actionbar'), 'the session brings its bar');

    const back = await watchRender(h, () => h.panes.openViewTab('plan'));
    assert.equal(back.rebuilt, false);
    assert.equal(plan.classList.contains('pane-hosted-hidden'), false);
    assert.equal(h.document.querySelector('.pane-actionbar'), null, 'a view has none');
  } finally { h.destroy(); }
});

test('the caret does not stay in a tab that went behind (#998)', async () => {
  const h = setupPanesDom();
  try {
    await onePane(h, ['a']);
    h.panes.openViewTab('plan');
    h.panes.show('a');
    await h.settle();
    const field = h.document.createElement('textarea');
    el(h, 'a').appendChild(field);
    field.focus();

    h.panes.render();
    assert.equal(h.document.activeElement, field, 'a render that leaves the tab on top leaves the caret');
    h.panes.openViewTab('plan');
    assert.notEqual(h.document.activeElement, field, 'typing would go to a session nobody sees');
  } finally { h.destroy(); }
});

test('a strip replaced without its pane still takes a tab dropped on its empty space (#998)', async () => {
  const h = setupPanesDom();
  try {
    await onePane(h, ['a', 'b']);
    const did = await watchRender(h, () => h.panes.show('a'));
    assert.equal(did.rebuilt, false);
    h.window.__sessionDragId = 'x';
    const over = new h.window.Event('dragover', { bubbles: true, cancelable: true });
    Object.defineProperty(over, 'dataTransfer', { value: { types: ['application/x-switchboard-session'], dropEffect: 'none' } });
    let bubbled = false;
    h.document.querySelector('.pane').addEventListener('dragover', () => { bubbled = true; });
    h.document.querySelector('.pane-strip').dispatchEvent(over);
    assert.equal(over.defaultPrevented, true, 'the strip is a drop target');
    assert.equal(bubbled, false, 'and it claims the drop from the band around it (#436)');
  } finally { h.destroy(); }
});

test('a session that mounts, or closes behind its tab, rebuilds (#998, #668)', async () => {
  const h = setupPanesDom();
  try {
    await onePane(h, ['a', 'b']);
    let did = await watchRender(h, () => h.open('c'));
    assert.equal(did.rebuilt, true);
    assert.ok(bodyOf(h).contains(el(h, 'c')));

    h.panes.show('b');
    await h.settle();
    // The terminal goes and the tab stays: the pane needs its hint, which is not there yet.
    did = await watchRender(h, () => { el(h, 'b').remove(); h.unmount('b'); h.panes.render(); });
    assert.equal(did.rebuilt, true);
    assert.equal(bodyOf(h).querySelectorAll('.pane-empty').length, 1);

    // Mounted again under the same tab: the hint goes and the new container is in the pane.
    did = await watchRender(h, () => h.open('b'));
    assert.equal(did.rebuilt, true);
    assert.equal(bodyOf(h).querySelector('.pane-empty'), null);
    assert.ok(bodyOf(h).contains(el(h, 'b')));
  } finally { h.destroy(); }
});

test('a switch between two tabs with nothing mounted redraws the hint for the one on top (#998)', async () => {
  const h = setupPanesDom();
  try {
    h.enable();
    for (const id of ['d1', 'd2']) {
      h.sessionMap.set(id, { sessionId: id, name: id, type: 'agent' });
      h.panes.openDormantTab(id);
    }
    await h.settle();
    const did = await watchRender(h, () => h.panes.openDormantTab('d1'));
    assert.equal(did.rebuilt, false);
    const hints = bodyOf(h).querySelectorAll('.pane-empty');
    assert.equal(hints.length, 1);
    assert.equal(hints[0].dataset.sessionId, 'd1');
  } finally { h.destroy(); }
});

test('a review that comes or goes rebuilds, over the pane and above a composer (#998, #398, #913)', async () => {
  const h = setupPanesDom();
  try {
    await onePane(h, ['a']);
    const review = h.document.createElement('div');
    let shown = null;
    h.window.filePanelReviewHostFor = () => shown;

    let did = await watchRender(h, () => { shown = review; h.panes.render(); });
    assert.equal(did.rebuilt, true);
    assert.equal(bodyOf(h).firstElementChild, review, 'above the terminal it is answered in');
    did = await watchRender(h, () => h.panes.render());
    assert.equal(did.rebuilt, false, 'and it stays put once it is there');
    did = await watchRender(h, () => { shown = null; h.panes.render(); });
    assert.equal(did.rebuilt, true);
    assert.equal(bodyOf(h).contains(review), false);

    const slot = h.document.createElement('div');
    el(h, 'a').appendChild(slot);
    h.openSessions.get('a').conversation = { reviewSlot: slot };
    did = await watchRender(h, () => { shown = review; h.panes.render(); });
    assert.equal(did.rebuilt, true);
    assert.equal(review.parentElement, slot);
    did = await watchRender(h, () => h.panes.render());
    assert.equal(did.rebuilt, false);
    const next = h.document.createElement('div');
    did = await watchRender(h, () => { shown = next; h.panes.render(); });
    assert.equal(did.rebuilt, true);
    assert.deepEqual([...slot.children], [next], 'the displaced review is out of the slot');
  } finally { h.destroy(); }
});

test('a size, a moved tab, a split and a closed pane rebuild (#998)', async () => {
  const h = setupPanesDom();
  try {
    await twoPanes(h);
    const sash = h.document.querySelector('.pane-sash');
    const grow = () => h.document.querySelector('.pane').style.flexGrow;
    const before = grow();
    let did = await watchRender(h, () => sash.dispatchEvent(
      new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })));
    assert.equal(did.rebuilt, true);
    assert.notEqual(grow(), before, 'the new share is on screen');

    const paneOfB = el(h, 'b').closest('.pane').dataset.paneId;
    await h.open('c');
    assert.equal(el(h, 'c').closest('.pane').dataset.paneId, paneOfB);
    did = await watchRender(h, () => h.panes.dropSessionInto('c', el(h, 'a').closest('.pane').dataset.paneId, 0));
    assert.equal(did.rebuilt, true);
    assert.equal(el(h, 'c').parentElement, el(h, 'a').parentElement);

    did = await watchRender(h, () => h.panes.splitActivePane('down'));
    assert.equal(did.rebuilt, true);
    assert.equal(h.document.querySelectorAll('.pane').length, 3);
    did = await watchRender(h, () => h.panes.closeActivePane());
    assert.equal(did.rebuilt, true);
    assert.equal(h.document.querySelectorAll('.pane').length, 2);
  } finally { h.destroy(); }
});

test('coming back from grid builds the panes again (#998)', async () => {
  const h = setupPanesDom();
  try {
    await onePane(h, ['a', 'b']);
    h.disable();
    assert.equal(el(h, 'a').parentElement.id, 'terminals');
    const did = await watchRender(h, () => h.enable());
    assert.equal(did.rebuilt, true);
    assert.ok(bodyOf(h).contains(el(h, 'a')) && bodyOf(h).contains(el(h, 'b')));
  } finally { h.destroy(); }
});

test('the render leaves a breadcrumb that says which of the two it was (#998)', async () => {
  const h = setupPanesDom();
  try {
    await onePane(h, ['a', 'b']);
    const notes = [];
    h.window.noteRendererWork = (label) => notes.push(label);
    h.panes.show('a');
    await h.settle();
    await h.open('c');
    assert.deepEqual(notes, ['panes-render:in-place', 'panes-render:rebuild']);
  } finally { h.destroy(); }
});
