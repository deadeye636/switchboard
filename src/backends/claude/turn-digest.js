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
const { isUsersPrompt, shellPreface } = require('./session-reader');

// What a user line says in words: a string, or its text blocks. A tool result, an image or any other block is not
// the user's words and is left out.
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n\n');
}

// What a `!` command printed is tool output and not the user's words (#951). The terminal writes it as a line of its own, the app puts it in
// front of the next prompt (`shellPreface`), where the commands stay.
const PRINTED = /^\s*<bash-(?:stdout|stderr)>[\s\S]*<\/bash-(?:stdout|stderr)>\s*$/;
function userTextOf(content) {
  const shell = shellPreface(content);
  if (shell) return [...shell.lines.map((l) => l.cmd), textOf(shell.rest)].filter(Boolean).join('\n\n');
  const text = textOf(content);
  return PRINTED.test(text) ? '' : text;
}

// The same in the search text from before #951, which was the first 500 characters of every message in a row. A block that was cut there has no
// end, so it ends with its message.
const OLD_MESSAGE_CHARS = 500;
function dropPrinted(text) {
  const open = /<bash-(stdout|stderr)>/g;
  let kept = '';
  let from = 0;      // what is kept goes on here
  let message = 0;   // where the message of the last block began: a stderr stands right behind its stdout
  for (let m; (m = open.exec(text));) {
    if (m.index !== from || !from) message = m.index;
    const close = `</bash-${m[1]}>`;
    const at = text.indexOf(close, m.index);
    const cut = message + OLD_MESSAGE_CHARS;
    kept += text.slice(from, m.index);
    from = at >= 0 && at + close.length <= cut ? at + close.length : Math.min(cut, text.length);
    open.lastIndex = from;
  }
  return kept + text.slice(from);
}

// `subagent`: the line comes from a subagent's own transcript, where every line is a sidechain line and the parent's prompt is
// what the user's is elsewhere (measured on 600 transcripts: 581 open with it, the others hold no such line at all).
function messageOf(line, { subagent = false } = {}) {
  if (!line || typeof line !== 'object' || (line.isSidechain && !subagent) || line.isMeta) return null;
  if (line.type === 'user') {
    if (isTaskNotification(line) || isPeerMessage(line)) return null;
    const shown = displayedLine(line);
    const text = shown ? userTextOf(shown.message && shown.message.content).trim() : '';
    if (!text) return null;
    // Whether the user wrote it is asked where the row's own count asks it (#706).
    const wrote = isUsersPrompt(subagent ? { ...line, isSidechain: false } : line);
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

module.exports = { dropPrinted, readTurnDigest, messagesFromTail, messageOf };
