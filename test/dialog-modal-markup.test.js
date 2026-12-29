// Every dialog of the renderer says that it is one (#966).
//
// The sidebar gives the focus back to the terminal after a render unless a dialog is open, and it knows a dialog by `aria-modal`. The
// rule once named a class no element carried, so it never applied and nothing said so. This walks the source instead of listing the
// dialogs: whatever is built as `overlay` and hung on the page is one, the next one included.
//
// Its limit: a dialog that names its layer something else is not seen here. The one that stays open for typing only, the command
// palette, keeps the focus in its own text field.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const stripComments = require('./helpers/strip-comments');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer');
const strip = typeof stripComments === 'function' ? stripComments : stripComments.stripComments;
const NOT_A_DIALOG = new Map([
  ['jsonl-screenshot-fullscreen', 'a picture without any control: a click removes it, and it never has the focus'],
]);

/** Each piece of `source` from where an `overlay` is made to where it is hung on the page. */
function dialogsIn(source) {
  const out = [];
  const append = /document\.body\.append(?:Child)?\(\s*overlay\s*\)/g;
  for (let hit; (hit = append.exec(source));) {
    const made = source.lastIndexOf('overlay = document.createElement(', hit.index);
    assert.ok(made >= 0, 'an overlay hung on the page is made in the same file');
    out.push(source.slice(made, hit.index));
  }
  return out;
}
const saysModal = (piece) => /setAttribute\('aria-modal', 'true'\)|aria-modal="true"/.test(piece);
const hasRole = (piece) => /setAttribute\('role', 'dialog'\)|role="dialog"/.test(piece);
// On the dialog itself: a close button has a label too.
const hasName = (piece) => /(\w+)\.setAttribute\('aria-modal'[\s\S]*\1\.setAttribute\('aria-label(?:ledby)?'/.test(piece)
  || /<[^>]*aria-modal="true"[^>]*aria-label(?:ledby)?=/.test(piece);

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return files(full);
    return e.name.endsWith('.js') && !/-bundle\.js$|pdf-worker\.js$/.test(e.name) ? [full] : [];
  });
}

test('every overlay hung on the page is a named modal dialog', () => {
  const missing = [];
  const excused = new Set();
  let seen = 0;
  for (const file of files(RENDERER)) {
    for (const piece of dialogsIn(strip(fs.readFileSync(file, 'utf8')))) {
      seen += 1;
      const excuse = [...NOT_A_DIALOG.keys()].find((name) => piece.includes(`'${name}'`));
      if (excuse) { excused.add(excuse); continue; }
      if (!saysModal(piece) || !hasRole(piece) || !hasName(piece)) missing.push(`${path.relative(RENDERER, file)}: ${(/className = '([^']+)'/.exec(piece) || [])[1]}`);
    }
  }
  assert.ok(seen > 15, `the scan found only ${seen} dialogs`);
  assert.deepEqual(missing, [], 'give the dialog role="dialog", aria-modal="true" and an aria-label: without them a sidebar render takes its focus to the terminal');
  assert.deepEqual([...excused], [...NOT_A_DIALOG.keys()], 'an exemption nothing needs any more');
});

test('the scan sees a dialog that does not say so', () => {
  const [bad, good] = dialogsIn(`
    const overlay = document.createElement('div'); overlay.className = 'x-overlay'; document.body.appendChild(overlay);
    overlay = document.createElement('div'); d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true'); document.body.append(overlay);`);
  assert.deepEqual([saysModal(bad), saysModal(good), hasRole(good), hasName(good)], [false, true, true, false]);
  assert.equal(hasName('<div role="dialog" aria-modal="true"><button aria-label="Close">'), false, 'the name of its button is not its own');
  assert.equal(hasName('<div role="dialog" aria-modal="true" aria-label="New">'), true);
});
