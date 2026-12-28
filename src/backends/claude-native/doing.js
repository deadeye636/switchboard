// claude-native/doing.js — what an entry of the stream says the session is doing, in words for a page that shows no conversation (#964, spec 57).
'use strict';

const FILE_WORK = { Read: 'Reading', Edit: 'Editing', MultiEdit: 'Editing', Write: 'Writing' };
const short = (text) => { const s = String(text).replace(/\s+/g, ' ').trim(); return s.length > 80 ? `${s.slice(0, 79)}…` : s; };

/** `{ text, file? }` for the last tool the entry calls, or null for one that calls none. A command shows by its description, never its text. */
function doing(entry) {
  const content = entry && entry.type === 'assistant' && entry.message && Array.isArray(entry.message.content) ? entry.message.content : [];
  const call = content.filter((block) => block && block.type === 'tool_use').at(-1);
  if (!call) return null;
  const name = String(call.name || '');
  const input = call.input && typeof call.input === 'object' ? call.input : {};
  if (FILE_WORK[name]) return typeof input.file_path === 'string' && input.file_path ? { text: FILE_WORK[name], file: input.file_path } : { text: `${FILE_WORK[name]} a file` };
  if (name === 'Grep') return { text: typeof input.pattern === 'string' ? `Searching for “${short(input.pattern)}”` : 'Searching' };
  if (name === 'Glob') return { text: 'Looking for files' };
  if (name === 'Bash' || name === 'PowerShell') return { text: typeof input.description === 'string' && input.description ? short(input.description) : 'Running a command' };
  if (/^mcp__/.test(name)) return { text: `Using ${name.split('__').at(-1)}` };
  return null;
}

module.exports = { doing };
