'use strict';
// backends/hermes/turn-digest.js — a Hermes session as NEUTRAL messages (#507, the `readTurnDigest` hook).
//
// Hermes keeps its history in SQLite, not in a tail-readable file, so this reuses the reader the viewer and the
// handoff already use (`reader.readMessages`) instead of a second grammar. That reader keeps only the `user` and
// `assistant` rows with content, so tool results, reasoning and tool scaffolding never reach `text`. A tool-call
// row has no content and is dropped with them, which means `tools` stays empty for Hermes: its tool names live
// in a JSON column this reader does not decode, and a second decoder is not worth it for a name list.
//
// Cost guard (R1): `readMessages` takes a SQL `LIMIT` on the newest rows, so the work is bounded by the number
// of rows asked for, never by the store. One more row than wanted is read, which is how `partial` is known. Only then the prompts in front of
// them are read too, to count the turns (`promptsBefore`, #951).
// Measured 2026-10-21 over a local store: a 14-message session read in under 10 ms. MAX_READ_MESSAGES is
// provisional and is checked at G2 of the #507 plan.
const reader = require('./reader');
const { opensTurn } = require('../../session/turn-view');

const MAX_READ_MESSAGES = 500;

// A compaction writes its summary as a live row, often in the user's role (#951; the markers are those of Hermes' own
// `agent/context_compressor.py`). It joins the turn it stands in. Where no role was free for a row of its own, Hermes merges the
// summary into the next message, in front of it (up to SUMMARY_END) or behind it (from SUMMARY_BEHIND on). In the user's role that
// message is a prompt and opens its turn, with the user's words alone: what the summary retells stands in the archived rows.
// `[STILL IN PROGRESS` heads a prompt Hermes repeats behind the summary, which has its turn already.
// UNMEASURED: read in the source, no compacted session was in the store this was written against.
const SUMMARY_HEAD = /^\[(?:CONTEXT COMPACTION|CONTEXT SUMMARY\]:|PRIOR CONTEXT )/;   // a store older than the flag column
const SUMMARY_END = '--- END OF CONTEXT SUMMARY';
const SUMMARY_BEHIND = '[END OF PRIOR CONTEXT';
const PRIOR_HEAD = /^\[PRIOR CONTEXT [^\]]*\]\s*/;
// What else the runtime writes in the user's role and stores without a `display_kind`. The first five are Hermes'
// `_SYNTHETIC_USER_PREFIXES` (`agent/conversation_compression_scaffolding.py`), the others the texts its compressor knows beside them
// (`_is_synthetic_compression_user_turn`). They join.
const RUNTIME_HEADS = [
  '[System: Your previous response was truncated', '[System: The previous response was cut off', '[System: Your previous tool call',
  '[Your active task list was preserved across context compression]', '[IMPORTANT: Background process ',
  'Continue from the compressed conversation context above. This marker exists because',
  "You've reached the maximum number of tool-calling iterations allowed. Please provide a final response",
  '[System: Your previous response contained only internal reasoning', '[System: Continue now. Execute the required tool calls',
  '[System: Your previous message ended the turn with a fragment', 'Your previous turn indicated a tool call but none was included.',
  'You just executed tool calls but returned an empty response.',
  '[STILL IN PROGRESS',
];
// The task list also stands beside what the user wrote: Hermes appends it to a last prompt, and joins a prompt that follows it to the
// same row. Only the block goes: the header, its items and the notice about pruned skills, each up to an empty line. Asked with its
// first item, so that a prompt that names the header stays whole.
const TASK_LIST = new RegExp(String.raw`(?:^|\n\n)\[Your active task list was preserved across context compression\]\n- \[[\s\S]*?(?=\n\n|$)`
  + String.raw`(?:\n\n\[Skills pruned during compression [^\]]*\][\s\S]*?(?=\n\n|$))?`, 'g');

/** What the user wrote in a row that holds a summary, '' when nothing. */
function promptBesideSummary(text) {
  const behind = text.indexOf(SUMMARY_BEHIND);
  if (behind >= 0) return text.slice(0, behind).replace(PRIOR_HEAD, '').trim();
  const end = text.indexOf(SUMMARY_END);
  const line = end < 0 ? -1 : text.indexOf('\n', end);
  return line < 0 ? '' : text.slice(line).trim();
}

/** One entry of the reader as a neutral message, or null. */
function messageOf(e) {
  const m = e && e.message;
  if (!m || (m.role !== 'user' && m.role !== 'assistant')) return null;
  const text = typeof m.content === 'string' ? m.content.trim() : '';
  if (!text) return null;
  const message = e.timestamp ? { role: m.role, text, at: e.timestamp } : { role: m.role, text };
  if (m.role !== 'user') return message;
  const prompt = (e.summary || SUMMARY_HEAD.test(text) ? promptBesideSummary(text) : text).replace(TASK_LIST, '').trim();
  if (!prompt || RUNTIME_HEADS.some((head) => prompt.startsWith(head))) return { ...message, opens: false };
  return { ...message, text: prompt };
}

/**
 * @param {string|null} sessionId the Hermes session id (`sessions.id`)
 * @param {{ maxMessages?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ messages: Array, partial: boolean, opened: number|null }|null>} `opened`: how many turns open in front of the first
 *   message, null when the store changed in between. null when the session names nothing readable
 */
async function readTurnDigest(sessionId, opts = {}) {
  const { maxMessages, signal } = opts || {};
  if (!sessionId || (signal && signal.aborted)) return null;
  const asked = Math.floor(Number(maxMessages));
  const cap = Number.isFinite(asked) && asked > 0 ? Math.min(asked, MAX_READ_MESSAGES) : MAX_READ_MESSAGES;
  const entries = reader.readMessages(String(sessionId), { limit: cap + 1, turns: true });
  if (!entries.length) return null;
  const partial = entries.length > cap;
  const kept = entries.slice(-cap);
  const messages = kept.map(messageOf).filter(Boolean);
  if (!partial) return { messages, partial, opened: 0 };
  const older = reader.promptsBefore(String(sessionId), kept[0].id);
  return { messages, partial, opened: older && older.map(messageOf).filter((m) => m && opensTurn(m)).length };
}

module.exports = { readTurnDigest, messageOf, MAX_READ_MESSAGES };
