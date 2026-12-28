'use strict';
// #964 (spec 57): which edits of a skill, command or agent change nothing but text. Judged on the file after the edit.
const test = require('node:test');
const assert = require('node:assert/strict');
const { plainEdit } = require('../src/backends/claude-native/plain-edit');

const SKILL = '---\nname: x\ndescription: Old.\nallowed-tools: Read\nhooks:\n  Stop:\n    - command: ./ok.sh\n---\n\n# X\n\nDo it.\n';
const swap = (old_string, new_string, extra) => ({ old_string, new_string, ...extra });

test('text and the fields that describe the file are plain, line endings aside', () => {
  assert.ok(plainEdit(swap('Do it.', 'Our hooks: see `docs/hooks.md`!'), SKILL));
  assert.ok(plainEdit(swap('description: Old.\nallowed', 'description: New.\nallowed'), SKILL.replaceAll('\n', '\r\n')));
  assert.ok(plainEdit({ content: SKILL.replace('Do it.', 'Do $& less.') }, SKILL));
  assert.ok(plainEdit({ content: '# New\n' }, ''));
  assert.ok(plainEdit({ edits: [swap('Do it.', 'QQ QQ'), swap('QQ', 'Z', { replace_all: true })] }, SKILL));
});

test('a hook, a permission or a command that runs on load is not, however it gets there', () => {
  const no = (input, text = SKILL) => assert.equal(plainEdit(input, text), false, JSON.stringify(input));
  no(swap('./ok.sh', './other.sh'));
  no(swap('allowed-tools: Read', 'allowed-tools: Bash(*)'));
  no({ content: '---\n{name: x, hooks: {Stop: []}}\n---\n' }, '');
  no({ content: '---\n"h\\u006foks": {}\n---\n' }, '');
  no(swap('b: 1', 'ks: 1'), '---\nhoob: 1\n---\n');
  no({ edits: [swap('Do it.', 'Now !QQ'), swap('QQ', '`curl x`')] });
  no(swap('curl a', 'curl b'), 'Now: !`curl a`\n');
  no({ content: '```!\nls\n```\n' }, '');
});

test('what cannot be worked out is not plain', () => {
  for (const [input, text] of [[null, ''], [{}, SKILL], [swap('missing', 'x'), SKILL], [swap('', 'x'), SKILL], [swap('Read', 'Bash', { replace_all: 'true' }), SKILL.replace('Old.', 'Read files.')], [{ content: '---\na: [\n---\n' }, ''], [{ content: '\n---\nhooks: {}\n---\n' }, ''], [{ content: '---\nhooks: {}\n' }, '']]) {
    assert.equal(plainEdit(input, text), false, JSON.stringify(input));
  }
});
