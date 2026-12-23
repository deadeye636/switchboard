// backends/claude/turn-queue.js — "does this CLI still owe a turn?" (#495).
//
// WHY THIS EXISTS. Claude fires `UserPromptSubmit` when a prompt is ENQUEUED, not when it is sent. Type
// while the agent is working and the hook arrives at once — Switchboard marks the session busy, the
// prompt waits its turn, and everything lines up. But if the agent finishes BEFORE the queue is drained,
// the order becomes the one measured on a real session:
//
//   19:19:54.369  enqueue                → UserPromptSubmit → busy
//   19:20:35.093  Stop (the OLD turn)    → ready            ← wins, 72 ms too early
//   19:20:35.131  dequeue                → no hook fires
//   19:20:35.165  the queued prompt runs, and announces nothing
//
// The session then worked for another fifteen minutes while its row said "Ready". No later hook could
// heal it: the only event that would have announced that turn had already fired 41 seconds earlier and
// been overwritten by the `Stop` of the turn before it.
//
// SO THE TRANSCRIPT IS ASKED INSTEAD. Claude records the queue in the transcript, one line per movement,
// and it is exactly regular enough to count — measured over 116 transcripts carrying 1625 enqueues:
//
//   {"type":"queue-operation","operation":"enqueue","sessionId":"…","content":"<the prompt>"}
//   {"type":"queue-operation","operation":"remove","sessionId":"…","content":"<the prompt>"}   consumed
//   {"type":"queue-operation","operation":"dequeue","sessionId":"…"}                           flushed
//   {"type":"queue-operation","operation":"popAll","sessionId":"…"}                            emptied
//
// Every `enqueue` is followed by exactly one of the other three (1625 against 1617, the difference being
// prompts still queued when the file was read). So the depth is countable, and a `Stop` that arrives with
// a depth above zero is a `Stop` with another turn behind it.
//
// The second question this answers is what releases a held `Stop`. A queue can also be emptied WITHOUT
// running — the user changes their mind — and no further hook would ever arrive to say so. `turnStarted`
// is the evidence that the queued prompt actually ran: an entry newer than the `Stop` that is a turn
// rather than a tool result.
'use strict';

const fs = require('fs');

// THE WHOLE HISTORY COUNTS, and a tail alone cannot answer this: the depth is enqueues minus closures, and a window can cut that
// history in two places that both mislead. An `enqueue` that is still open can be pushed out of view by the very turn that is still
// running (measured over 1570 real enqueue/closure pairs, 7 are more than 128 KB apart and the widest is 985 KB), and because the queue is
// FIFO, a closure seen in the window takes the OLDEST queued prompt rather than the one beside it. So the file is read in full ONCE, and
// after that only what was appended (#937): this runs on the main process at the end of a turn, and a transcript of 70 MB took more than a
// second to parse.

// Is this entry a TURN, as opposed to the machinery inside one?
//
// Three things wear `type: 'user'` and are not the user starting a turn. A tool result is one, and
// reading those as a turn would report one on every tool call. A subagent's line belongs to its own
// transcript's conversation, not to this one. And an INJECTED entry — a skill's body, a system reminder —
// is written as a user message with an ordinary text block: 452 of them in the store this was measured
// against, each of which would have counted as a turn starting. That one matters more than it looks: a
// false `turnStarted` releases a held signal WITHOUT delivering it, betting on a turn that never began,
// and the timeout that would otherwise have rescued the session is gone with the hold.
const INTERRUPT_PREFIX = '[Request interrupted by user';

/** The line an interrupt leaves behind: it ends a turn (#937). */
function isInterruptLine(entry) {
  const content = entry && entry.type === 'user' && !entry.isSidechain && entry.message && entry.message.content;
  return Array.isArray(content) && content.some(block => block && block.type === 'text' && String(block.text || '').startsWith(INTERRUPT_PREFIX));
}

function isTurnEntry(entry) {
  if (!entry || entry.isSidechain || entry.isMeta) return false;
  if (entry.type === 'assistant') return true;
  if (entry.type !== 'user') return false;
  const content = entry.message && entry.message.content;
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  if (isInterruptLine(entry)) return false;
  return content.some(block => block && block.type !== 'tool_result');
}

const START = Object.freeze({ queued: 0, lastTurnAt: 0, lastDequeueAt: 0, lastInterruptAt: 0 });

const parsed = (line) => { try { return JSON.parse(line); } catch { return null; } };
const timeOf = (entry) => Date.parse(entry.timestamp || '') || 0;

/**
 * What `text`, whole lines of a transcript, adds to `before`. Nothing in the answer depends on who is asking: `lastTurnAt` is the newest
 * instant at which a turn began, and the caller's own `sinceMs` is compared against it afterwards.
 *
 * Only the lines that can matter are parsed: the queue's, wherever they are, and from the end back to the newest turn.
 */
function scanTranscript(text, before = START) {
  const out = { ...before };
  const lineAt = (pos) => {
    const from = text.lastIndexOf('\n', pos) + 1;
    const to = text.indexOf('\n', pos);
    return { line: text.slice(from, to === -1 ? text.length : to), next: to === -1 ? text.length : to + 1 };
  };
  for (let pos = text.indexOf('"queue-operation"'); pos !== -1;) {
    const { line, next } = lineAt(pos);
    const entry = parsed(line);
    if (entry && entry.type === 'queue-operation') {
      if (entry.operation === 'enqueue') out.queued++;
      else if (entry.operation === 'popAll') out.queued = 0;
      // `dequeue` and `remove` each take one. The clamp keeps a rotated file from driving the total negative, which would hide a
      // real enqueue. `dequeue` sends the prompt as a turn of its own; `remove` takes it into the running one.
      else out.queued = Math.max(0, out.queued - 1);
      if (entry.operation === 'dequeue') out.lastDequeueAt = Math.max(out.lastDequeueAt, timeOf(entry));
    }
    pos = text.indexOf('"queue-operation"', next);
  }
  for (let end = text.length; end > 0;) {
    const from = text.lastIndexOf('\n', end - 1) + 1;
    const entry = from < end ? parsed(text.slice(from, end)) : null;
    if (entry && isTurnEntry(entry) && timeOf(entry)) { out.lastTurnAt = Math.max(out.lastTurnAt, timeOf(entry)); break; }
    if (entry && isInterruptLine(entry)) out.lastInterruptAt = Math.max(out.lastInterruptAt, timeOf(entry));
    end = from - 1;
  }
  return out;
}

// Per file: the counts, and how far they reach. A file that only grew is read from there; one that shrank, or whose bytes before that
// place are not the ones that were read (a rewrite), is read again in full.
const MAX_MEMO_ENTRIES = 32;
const CHECK_BYTES = 64;
const memo = new Map();

function readBytes(fd, from, to) {
  const buf = Buffer.allocUnsafe(Math.max(0, to - from));
  const read = buf.length ? fs.readSync(fd, buf, 0, buf.length, from) : 0;
  return buf.subarray(0, read);
}

/** The counts for the file as it is now, or null when it cannot be read. */
function countsOf(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    let known = memo.get(file);
    if (known && (size < known.offset || !readBytes(fd, Math.max(0, known.offset - CHECK_BYTES), known.offset).equals(known.check))) known = null;
    if (!known) known = { offset: 0, check: Buffer.alloc(0), counts: START };
    if (size > known.offset) {
      const bytes = readBytes(fd, known.offset, size);
      const whole = bytes.lastIndexOf(10) + 1;   // a half-written last line is read next time: the CLI is mid-append
      if (whole > 0) {
        const offset = known.offset + whole;
        known = { offset, check: readBytes(fd, Math.max(0, offset - CHECK_BYTES), offset), counts: scanTranscript(bytes.toString('utf8', 0, whole), known.counts) };
      }
    }
    memo.delete(file);   // re-insert so eviction is by LAST USE, not by age
    if (memo.size >= MAX_MEMO_ENTRIES) memo.delete(memo.keys().next().value);
    memo.set(file, known);
    return known.counts;
  } catch { return null; } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* nothing to do about it */ } }
  }
}

// Claude writes the line of the interrupt that let the queued prompt go 60 to 80 ms AFTER its `dequeue` (measured). One that comes later
// than this stopped the queued prompt itself.
const SAME_STOP_MS = 300;

/**
 * `{ queued, turnStarted }` for one transcript, or null when it cannot be read. `dequeuedAt` beside them: when a queued prompt was sent as
 * a turn of its own, if that was after `sinceMs` and it was not stopped itself.
 *
 * @param {string} transcriptPath  the session's own .jsonl
 * @param {number} sinceMs         epoch ms; `turnStarted` answers about entries NEWER than this. Zero
 *                                 (the default) asks nothing and always answers false.
 */
function readTurnQueue(transcriptPath, sinceMs = 0) {
  const c = transcriptPath ? countsOf(transcriptPath) : null;
  if (!c) return null;
  const runsOn = sinceMs > 0 && c.lastDequeueAt > sinceMs && c.lastInterruptAt <= c.lastDequeueAt + SAME_STOP_MS;
  return { queued: c.queued, turnStarted: sinceMs > 0 && c.lastTurnAt > sinceMs, ...(runsOn ? { dequeuedAt: c.lastDequeueAt } : {}) };
}

module.exports = { readTurnQueue, isTurnEntry, scanTranscript, INTERRUPT_PREFIX };
