'use strict';
// backends/pi/turn-digest.js — a Pi session as NEUTRAL messages (#507, the `readTurnDigest` hook).
//
// Same contract as Claude's reader: the grammar stays here, grouping and caps are the core's
// (`src/session/turn-view.js`). One async read of at most MAX_TAIL_BYTES from the END of the session file
// through `readFileTailAsync`, never the whole file and never a synchronous fs call. `partial` is the tail's,
// and true as well when `maxMessages` left older messages out.
//
// Pi's file is a tree (`id` / `parentId`). The entries of the window go through the viewer's own
// `normalizeTranscriptEntries`, which keeps the active branch from the last entry back — inside the window,
// since the walk stops where a parent is outside it. Only a user or assistant message with text (or a tool
// call, whose NAME goes to `tools`) is a message here; tool results, thinking, bash executions, summaries,
// extension data and every unknown kind are skipped, never guessed.
const fileStore = require('../file-store');
const { normalizeTranscriptEntries, activeEntries } = require('./transcript-view');
const { digestOfTail, entriesOf } = require('../turn-text');

function messageOf(entry) {
  if (!entry || entry.type !== 'message' || !entry.message) return null;
  const { role, content } = entry.message;
  if (role !== 'user' && role !== 'assistant') return null;
  const blocks = Array.isArray(content) ? content : [];
  const text = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n\n').trim();
  const tools = role === 'assistant'
    ? blocks.filter(b => b && b.type === 'tool_use' && typeof b.name === 'string').map(b => b.name)
    : [];
  if (!text && !tools.length) return null;
  return { role, text, at: entry.timestamp, ...(tools.length ? { tools } : {}) };
}

/** The neutral messages of parsed entries, on the branch their last one stands on. */
function messagesOfEntries(entries) {
  return normalizeTranscriptEntries(entries).map(messageOf).filter(Boolean);
}

// The neutral messages of a tail window with the place of their lines, oldest first. Lines that are not JSON are skipped. Entry by entry on
// the active branch, as the parser takes them. An entry's ancestors never change, so its turn has one number on every branch it is on.
function saidIn(text) {
  const places = new Map(entriesOf(text).map(({ entry, place }) => [entry, place]));
  return activeEntries([...places.keys()]).flatMap((entry) => messagesOfEntries([entry]).map((message) => ({ message, place: places.get(entry) })));
}
const messagesFromTail = (text) => saidIn(text).map((s) => s.message);

/**
 * @param {string|null} file the session file's path
 * @param {{ maxMessages?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ messages: Array, partial: boolean, opened: number|null, since?: object }|null>} `digestOf` in `../turn-text.js`; null when the file is missing or unreadable
 */
async function readTurnDigest(file, opts = {}) {
  const { maxMessages, signal } = opts || {};
  if (!file || (signal && signal.aborted)) return null;
  let tail;
  try { tail = await fileStore.readFileTailAsync(file, fileStore.MAX_TAIL_BYTES); } catch { return null; }
  if (signal && signal.aborted) return null;
  return digestOfTail(tail, saidIn(tail.text), maxMessages);
}

module.exports = { readTurnDigest, messagesFromTail, messagesOfEntries, messageOf };
