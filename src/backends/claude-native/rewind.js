'use strict';
// Claude Code's own rewind over the pipe (#924, spec 55): files back to their state before a prompt, and the message a fork
// has to end at so that its conversation stops there too. Measured on 2.1.357 (docs/backend-formats.md, "Going back to a
// turn"); `scripts/measure-claude-rewind.js` repeats it.
//
//   - `{ subtype: 'rewind_files', user_message_id, dry_run }` answers `canRewind`, on a dry run with `filesChanged`,
//     `insertions` and `deletions`, on a real one with `skippedLinks`. It works only in a process started with
//     CHECKPOINT_ENV, and only for a prompt sent to such a process.
//   - `rewind_conversation` exists too and is not used: it cut the last prompt only, and it is not in the documentation read.
//     A fork that ends at a message (`--resume-session-at`) goes to any turn and leaves the original alone.

const fs = require('fs');
const { createClaudeChangeExtractor } = require('../claude/change-events');

const CHECKPOINT_ENV = 'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING';

// A prompt is a checkpoint, and its uuid names it. Anything else (a tool result, a local command) is none.
const restorePointOf = (entry) => (entry && entry.type === 'user' && entry.prompt === true && typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : null);

const restoreFilesCommand = (id, { point, dryRun }) => ({
  type: 'control_request',
  request_id: String(id),
  request: { subtype: 'rewind_files', user_message_id: String(point), ...(dryRun ? { dry_run: true } : {}) },
});

const count = (n) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

// Claude's sentences that say something the user can act on, in the app's words. Any other is not passed on: it can name a path.
function refusal(error) {
  const text = String(error || '');
  if (/no file checkpoint/i.test(text)) return 'Claude has no copy of the files for this prompt. It keeps one for each prompt that starts a turn, in sessions started here since this was added, for the last 100 prompts and about 30 days.';
  if (/not enabled|disabled/i.test(text)) return 'Claude keeps no copies of the files in this session. Restart the session, or ask your administrator if they turned it off.';
  return 'Claude could not put the files back.';
}

/** -> { ok, files, insertions, deletions, skipped } | { ok: false, error, detail } — `detail` is for the log. */
function restoreFilesResult(res) {
  const d = res && res.success !== false && res.data && typeof res.data === 'object' ? res.data : null;
  if (!d || d.canRewind !== true) {
    const detail = String((d && d.error) || (res && res.error) || 'no answer').slice(0, 300);
    return { ok: false, error: refusal(d && d.error), detail };
  }
  return {
    ok: true,
    files: Array.isArray(d.filesChanged) ? d.filesChanged : [], // as answered: the core refuses a list it cannot read whole
    insertions: count(d.insertions),
    deletions: count(d.deletions),
    skipped: Math.max(count(d.skippedLinks), count(d.skippedForFailedBackup)),
  };
}

/**
 * What the transcript says around a prompt: the message a fork that ends before it has to keep last, and when this session
 * last edited each file (the time its result was written).
 * -> { found, forkAt, forkBlocked, edits: [{ path, at }] }. `forkAt` is null for the first prompt: nothing is kept.
 */
async function readAround(text, point) {
  const lines = [];
  const extractor = createClaudeChangeExtractor();
  const cursor = { offset: () => lines.length }; // the place is not read here, only the time of each edit
  let seen = 0;
  for (const raw of String(text || '').split('\n')) {
    if (!raw.trim()) continue;
    // A long transcript takes hundreds of milliseconds, so the main process gets its turn in between.
    if (++seen % 500 === 0) await new Promise((r) => setImmediate(r));
    let line = null;
    try { line = JSON.parse(raw); } catch { continue; /* a line being written */ }
    if (!line || typeof line !== 'object') continue;
    lines.push(line);
    if (!line.isSidechain) extractor.feed(line, cursor);
  }
  const edits = (extractor.toRow().files || []).map((f) => ({ path: f.path, at: f.at }));
  const at = lines.findIndex((l) => l.type === 'user' && l.uuid === point);
  if (at < 0) return { found: false, forkAt: null, forkBlocked: null, edits };
  // A resume reads from the last compaction on, so a prompt before it is not in what a fork could be cut from.
  const compacted = lines.slice(at + 1).some((l) => l.type === 'system' && l.subtype === 'compact_boundary');
  if (compacted) return { found: true, forkAt: null, forkBlocked: 'The conversation was compacted after this prompt, so it cannot go back to it.', edits };
  const byId = new Map(lines.filter((l) => typeof l.uuid === 'string').map((l) => [l.uuid, l]));
  let up = byId.get(lines[at].parentUuid);
  for (let n = 0; up && up.type !== 'assistant' && up.type !== 'user' && n < lines.length; n++) up = byId.get(up.parentUuid);
  return { found: true, forkAt: up ? up.uuid : null, forkBlocked: null, edits };
}

/** `file` is the transcript, already found; a file that cannot be read says nothing. */
async function restoreContext(file, point) {
  let text = '';
  try { if (file) text = await fs.promises.readFile(file, 'utf8'); } catch { text = ''; }
  return readAround(text, point);
}

/** The lines of a parent's transcript a fork that ends at `forkAt` has: up to and with that message. */
function linesUpTo(lines, forkAt) {
  const at = lines.findIndex((l) => l && l.uuid === forkAt);
  return at < 0 ? lines : lines.slice(0, at + 1);
}

module.exports = { CHECKPOINT_ENV, restorePointOf, restoreFilesCommand, restoreFilesResult, readAround, restoreContext, linesUpTo };
