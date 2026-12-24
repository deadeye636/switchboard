'use strict';
// backends/claude/turn-digest.js — Claude's transcript as NEUTRAL messages (#507, the `readTurnDigest` hook).
//
// The hook reads the grammar and nothing else: it answers `{ messages: [{ role, text, at?, tools? }], partial }`
// and the core (`src/session/turn-view.js`) groups the messages into turns and applies every cap, so the bounds
// are the same for every backend. Claude's format stays in this folder.
//
// PERFORMANCE (binding): asked on a click, in the main process. One async read of at most MAX_TAIL_BYTES from the
// END of the transcript through `readFileTailAsync`, never the whole file and never a synchronous fs call.
// `partial` is the tail's: true when the window did not start at byte 0 (its cut first line is already dropped), and true as well when
// `maxMessages` left older messages out.
const fileStore = require('../file-store');
const { displayedLine, isTaskNotification, isPeerMessage } = require('./transcript-view');
const { isUsersPrompt, shellPreface } = require('./session-reader');
const { digestOfTail, entriesOf } = require('../turn-text');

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
// The command itself is a line of its own there as well, inside its tags (#960). Only a line that is nothing but one whole pair with a command
// in it is taken out of them: anything else is kept as it is, a prompt that mentions the tag included.
const TYPED = /^\s*<bash-input>([\s\S]*)<\/bash-input>\s*$/;
function userTextOf(content) {
  const shell = shellPreface(content);
  if (shell) return [...shell.lines.map((l) => l.cmd), textOf(shell.rest)].filter(Boolean).join('\n\n');
  const text = textOf(content);
  if (PRINTED.test(text)) return '';
  const typed = TYPED.exec(text);
  return typed && typed[1].trim() && !/<\/?bash-input>/.test(typed[1]) ? typed[1].trim() : text;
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

// The neutral messages of a tail window with the place of their lines, oldest first. Lines that are not JSON are skipped.
const saidIn = (text, opts) => entriesOf(text).map(({ entry, place }) => ({ message: messageOf(entry, opts), place })).filter((s) => s.message);
const messagesFromTail = (text, opts) => saidIn(text, opts).map((s) => s.message);

/**
 * @param {string|null} file the transcript's path
 * @param {{ maxMessages?: number, signal?: AbortSignal, subagent?: boolean }} [opts]
 * @returns {Promise<{ messages: Array, partial: boolean, opened: number|null, since?: object }|null>} `digestOf` in `../turn-text.js`; null when the file is missing or unreadable
 */
async function readTurnDigest(file, opts = {}) {
  const { maxMessages, signal, subagent = false } = opts || {};
  if (!file || (signal && signal.aborted)) return null;
  let tail;
  try { tail = await fileStore.readFileTailAsync(file, fileStore.MAX_TAIL_BYTES); } catch { return null; }
  if (signal && signal.aborted) return null;
  return digestOfTail(tail, saidIn(tail.text, { subagent }), maxMessages);
}

module.exports = { dropPrinted, readTurnDigest, messagesFromTail, messageOf };
