'use strict';
// The path-scoped rule files (#965). Claude Code cuts one that loads by its `paths:` above 40,000 characters on a model with a 200K
// window, so the rules at its end are missing in a session and nothing says which. The three largest areas are therefore split,
// and a split has two ways to go wrong in silence: a pattern that matches no file any more, and a file nobody is sent to.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const RULES = path.join(ROOT, '.claude', 'rules');
const LIMIT = 40000;
const rules = fs.readdirSync(RULES).filter((f) => f.endsWith('.md')).map((name) => {
  const text = fs.readFileSync(path.join(RULES, name), 'utf8').replace(/\r\n/g, '\n');
  const head = /^---\n([\s\S]*?)\n---\n/.exec(text);
  return { name, text, scoped: !!head && /^paths:/m.test(head[1]), paths: head ? [...head[1].matchAll(/^ {2}- "(.+)"$/gm)].map((m) => m[1]) : [] };
});

/** The two wildcards the rule files use: `**` at the end, and `*` within one name. */
function matcher(pattern) {
  const source = pattern.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
  return new RegExp(`^${source}$`);
}

test('no rule file is longer than Claude Code reads', () => {
  const over = rules.filter((r) => r.text.length > LIMIT).map((r) => `${r.name}: ${r.text.length}`);
  assert.deepEqual(over, [], 'move whole sections into a file with narrower paths (.claude/rules/docs.md)');
});

test('every pattern of a rule file matches a file', () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (!e.isDirectory()) files.push(rel);
      else if (dir || ['src', 'test', 'scripts', 'docs'].includes(e.name)) walk(rel);
    }
  };
  walk('');
  const dead = rules.flatMap((r) => r.paths.filter((p) => { const m = matcher(p); return !files.some((f) => m.test(f)); }).map((p) => `${r.name}: ${p}`));
  assert.deepEqual(dead, []);
  const unread = rules.filter((r) => r.scoped !== r.paths.length > 0).map((r) => r.name);
  assert.deepEqual(unread, [], 'write each pattern as `  - "pattern"`, or this test does not see it');
  assert.ok(rules.some((r) => r.scoped));
});

test('every path-scoped rule file is named in CLAUDE.md or in the table of its area', () => {
  const claude = fs.readFileSync(path.join(ROOT, 'CLAUDE.md'), 'utf8');
  const lost = rules.filter((r) => r.paths.length).filter((r) => {
    const link = `\`.claude/rules/${r.name}\``;
    const area = rules.find((o) => o !== r && r.name.startsWith(`${o.name.slice(0, -3)}-`));
    return !claude.includes(link) && !(area && area.text.includes(`| ${link} |`));
  }).map((r) => r.name);
  assert.deepEqual(lost, []);
});
