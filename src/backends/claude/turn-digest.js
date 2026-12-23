'use strict';
// backends/claude/turn-digest.js — Claude's transcript as NEUTRAL messages (#507, the `readTurnDigest` hook).
//
// The hook reads the grammar and nothing else: it answers `{ messages: [{ role, text, at?, tools? }], partial }`
// and the core (`src/session/turn-view.js`) groups the messages into turns and applies every cap, so the bounds
// are the same for every backend. Claude's format stays in this folder.
//
// PERFORMANCE (binding): asked on a click, in the main process. One async read of at most MAX_TAIL_BYTES from the
// END of the transcript through `readFileTailAsync`, never the whole file and never a synchronous fs call.
// `partial` is the tail's: true when the window did not start at byte 0 (its cut first line is already dropped).
const fileStore = require('../file-store');
const { displayedLine, isTaskNotification, isPeerMessage } = require('./transcript-view');
const { isUsersPrompt } = require('./session-reader');
const { INTERRUPT_PREFIX } = require('./turn-queue');

// What a user line says in words: a string, or its text blocks. A tool result, an image or any other block is not
// the user's words and is left out.
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n\n');
}

// Lines in the user's role that `isUsersPrompt` takes for a prompt and the user did not write: the line an interrupt leaves (on
// 2.1.352 and 2.1.355 it carries no `interruptedMessageId`, only its text), and what a `!` command printed. The row's
// `userMessageCount` still counts them: changing that means reading every session again, which #951 does once, in its T7.
const notWritten = (text) => text.startsWith(INTERRUPT_PREFIX) || /^<bash-(stdout|stderr)>/.test(text);

// `subagent`: the line comes from a subagent's own transcript, where every line is a sidechain line and the parent's prompt is
// what the user's is elsewhere (measured on 600 transcripts: 581 open with it, the others hold no such line at all).
function messageOf(line, { subagent = false } = {}) {
  if (!line || typeof line !== 'object' || (line.isSidechain && !subagent) || line.isMeta) return null;
  if (line.type === 'user') {
    if (isTaskNotification(line) || isPeerMessage(line)) return null;
    const shown = displayedLine(line);
    const text = shown ? textOf(shown.message && shown.message.content).trim() : '';
    if (!text) return null;
    // Whether the user wrote it is asked where the row's own count asks it (#706).
    const wrote = isUsersPrompt(subagent ? { ...line, isSidechain: false } : line) && !notWritten(text);
    return { role: 'user', text, at: line.timestamp, ...(wrote ? {} : { opens: false }) };
  }
  if (line.type === 'assistant' && line.message && Array.isArray(line.message.content)) {
    const blocks = line.message.content;
    const text = textOf(blocks).trim();
    const tools = blocks.filter(b => b && b.type === 'tool_use' && typeof b.name === 'string').map(b => b.name);
    if (!text && !tools.length) return null;
    return { role: 'assistant', text, at: line.timestamp, ...(tools.length ? { tools } : {}) };
  }
  return null;
}

/** The neutral messages of a tail window, oldest first. Lines that are not JSON are skipped. */
function messagesFromTail(text, opts) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    if (!raw.trim()) continue;
    let line;
    try { line = JSON.parse(raw); } catch { continue; }
    const m = messageOf(line, opts);
    if (m) out.push(m);
  }
  return out;
}

/**
 * @param {string|null} file the transcript's path
 * @param {{ maxMessages?: number, signal?: AbortSignal, subagent?: boolean }} [opts]
 * @returns {Promise<{ messages: Array, partial: boolean }|null>} null when the file is missing or unreadable
 */
async function readTurnDigest(file, opts = {}) {
  const { maxMessages, signal, subagent = false } = opts || {};
  if (!file || (signal && signal.aborted)) return null;
  let tail;
  try { tail = await fileStore.readFileTailAsync(file, fileStore.MAX_TAIL_BYTES); } catch { return null; }
  if (signal && signal.aborted) return null;
  let messages = messagesFromTail(tail.text, { subagent });
  const cap = Math.floor(Number(maxMessages));
  let partial = tail.partial === true;
  if (Number.isFinite(cap) && cap > 0 && messages.length > cap) {
    messages = messages.slice(messages.length - cap);
    partial = true;   // older messages were left out here, whatever the window held
  }
  return { messages, partial };
}

module.exports = { readTurnDigest, messagesFromTail, messageOf };
