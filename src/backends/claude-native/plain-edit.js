// claude-native/plain-edit.js — does an edit of a Markdown file change nothing but text? (#964, spec 57)
//
// A project check applies findings the user accepted, and the app answers Claude's question about the files they name. A skill, a command
// or an agent is such a file, and more than text: its header can hold hooks, tool permissions and servers, and Claude runs a command in
// it (`!` before a backtick, or a ```! block) while it loads the file. Accepting a finding does not answer for those. So the file is judged as
// it would be AFTER the edit, never the new text alone: a header can be changed in pieces, and a hook that is there can get another command.
//
// Pure: the caller reads the file. Whatever cannot be worked out is not plain.
'use strict';

const yaml = require('js-yaml');
const { isDeepStrictEqual } = require('util');

// The header fields that only say what the file is about. Any other one may be there, but must stay as it is.
const TEXT_FIELDS = ['name', 'description', 'when_to_use', 'argument-hint', 'paths'];
const RUNS_ON_LOAD = /!`|```!|~~~!/;

const lf = (text) => text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');

/** The text after the call, or null when it cannot be told. */
function after(input, text) {
  if (typeof input.content === 'string') return lf(input.content);
  const edits = Array.isArray(input.edits) ? input.edits : [input];
  let now = text;
  for (const e of edits) {
    if (!e || typeof e.old_string !== 'string' || typeof e.new_string !== 'string') return null;
    const [from, to] = [lf(e.old_string), lf(e.new_string)];
    if (from ? !now.includes(from) : now) return null;
    // More than one place without a clear "all": which one is changed is not ours to guess.
    if (from && e.replace_all !== true && now.indexOf(from) !== now.lastIndexOf(from)) return null;
    now = e.replace_all === true && from ? now.replaceAll(from, () => to) : now.replace(from, () => to);
  }
  return now;
}

/** The header without its text fields: `{}` without one, null when something looks like a header and cannot be read as one. */
function restOfHeader(text) {
  if (!/^\s*---/.test(text)) return {};
  const m = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/.exec(text);
  let fields = null;
  try { fields = m && (yaml.load(m[1] || '') ?? {}); } catch { /* not readable */ }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return null;
  return Object.fromEntries(Object.entries(fields).filter(([key]) => !TEXT_FIELDS.includes(key)));
}

/** `input` is the edit tool's own, `text` the file as it is now ('' when there is none). */
function plainEdit(input, text) {
  const before = lf(text);
  const now = after(input && typeof input === 'object' ? input : {}, before);
  if (now == null || RUNS_ON_LOAD.test(now)) return false;
  const [was, is] = [restOfHeader(before), restOfHeader(now)];
  return !!was && !!is && isDeepStrictEqual(was, is);
}

module.exports = { plainEdit };
