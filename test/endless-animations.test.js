// An animation that runs for as long as a session works must not be painted on the main thread (#999): each of its
// frames also makes the browser check every entry of the open conversation. `transform` and `opacity` run on the
// compositor; anything else in an endless animation costs up to a third of a core.
//
// It reads the `@keyframes`, not the rules that use them: whether an animation is endless can be said in a shorthand,
// in a list or in a property of its own, and a rule can swap only the name.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CSS = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'style.css'), 'utf8');

// May paint, because they end: the placeholder lines of a list that is not drawn yet, and the flash of an entry that
// was jumped to.
const ENDS_SOON = new Set(['sk-shimmer', 'bm-flash']);

test('keyframes move by transform and opacity only', () => {
  const keyframes = [...CSS.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
  assert.equal(keyframes.length, (CSS.match(/^\s*@keyframes\s/gm) || []).length, 'every block is read');
  const painted = keyframes.filter(([, name, body]) => !ENDS_SOON.has(name)
    && [...body.matchAll(/([\w-]+)\s*:/g)].some(([, prop]) => prop !== 'transform' && prop !== 'opacity')).map((m) => m[1]);
  assert.deepEqual(painted, [], 'an animation that ends by itself belongs in ENDS_SOON, any other needs another property');
});

test('the pause of a row out of view wins over the shorthand that starts the animation, pseudo-elements included', () => {
  const rule = CSS.match(/([^{}]*\.session-item\.offscreen[^{}]*)\{([^}]*)\}/);
  assert.match(rule[2], /animation-play-state:\s*paused\s*!important/);
  for (const part of ['*', '*::before', '*::after']) {
    assert.ok(rule[1].split(',').some((sel) => sel.trim() === `.session-item.offscreen > .session-row ${part}`), part);
  }
});
