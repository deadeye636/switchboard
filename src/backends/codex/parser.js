// backends/codex/parser.js — parse a Codex "rollout" JSONL into our normalised session row.
//
// Codex writes a two-layer JSONL (research/codex-cli-recon.md §2): every line is
//   { timestamp, type, payload }
// where `type` is one of:
//   session_meta   line 1 only — the header: { id, cwd, timestamp, cli_version, git, base_instructions }
//   turn_context   per turn — carries the per-turn `model` (take the LAST one)
//   response_item  the conversation items; payload.type == 'message' has role + content[].text
//   event_msg      lifecycle/telemetry; payload.type == 'token_count' carries the running usage
//                  (emitted many times — take the LAST total_token_usage), plus task_started/task_complete
//
// Notes that bite:
//   - `base_instructions` is a huge system-prompt blob in the header — never let it into the text the search indexes.
//   - The file is appended LIVE, so the final line can be truncated mid-write: tolerate it and do NOT
//     consume it (the next read re-reads that line once it is complete).
//   - The filename UUID == the session id, but we take the id from session_meta (authoritative).
//
// Incremental-parse contract (invariant §5.10): the state is serializable and the read is re-enterable
// from a saved byte offset + tail fingerprint. PARSER_SCHEMA_VERSION is bumped whenever this parser
// changes, so any persisted cold-start state (T-4.7 / #127) keyed on backendId+version is dropped.
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const { bucketFromIso, bucketKey } = require('../metrics-bucket');
const { threadName } = require('./thread-names');
const { isTurnEvent } = require('./state');
const { transportFromHeader } = require('./transport-marker');
const { createCodexChangeExtractor } = require('./change-events');
const { createLineCursor } = require('../change-events');
const { createTurnText } = require('../turn-text');

// The one reading of a line as a neutral message is the digest's (#951). Required on first use: it requires this file.
let _messageOf = null;
const messageOf = (entry) => (_messageOf ||= require('./turn-digest').messageOf)(entry);

// Bump on ANY behavioural change to this parser — persisted parse-state keyed on it is then dropped,
// and (since #152) every session this parser already wrote is re-read, so a change like v3 below
// actually reaches the charts instead of waiting for someone to press Rebuild.
//   v2: the parse state carries per-(date, model) metrics (#154)
//   v3: per-(date, HOUR, model), bucketed in LOCAL time, with the two cost columns (#159)
//   v4: the title prefers the user's thread name from session_index.jsonl, where there is one (#153)
//   v5: a rollout written by an internal subagent (guardian review) is not a session at all (#492)
//   v6: a forked rollout carries its parent (`forked_from_id`), read for lineage (#229)
//   v7: the row carries the last request's context (lastInputTokens, lastModel) and the stored window (#620)
//   v8: injected context no longer counts as a user turn or prompt, and four more injected kinds are known
//       — a stopped turn, a skill's text, a subagent's result, a plugin list (#713)
//   v9: the row says whether a compaction came after the last usage report (#703), as Claude's does (#698)
//   v10: emits the session changes aggregate (#870)
//   v11: push events carry the pushed SHA (#870)
//   v12: the row says whether the thread was started over app-server (`transport`, #734)
//   v13: the session's text goes to the search index turn by turn (`searchTurns`, #951)
//   v14: the row says when the usage report behind `lastInputTokens` was written (`lastInputAt`, #963)
const PARSER_SCHEMA_VERSION = 14;

// Bytes of the already-consumed tail we fingerprint to detect a rewritten/truncated file.
const FINGERPRINT_BYTES = 64;

function createParseState() {
  return {
    sessionId: null,
    cwd: null,
    startedAt: null,
    lastEntryAt: null,
    model: null,
    cliVersion: null,
    gitBranch: null,
    messageCount: 0,
    userMessageCount: 0,
    largestUserPromptWords: 0,
    summary: '',
    fallbackSummary: '',   // first user message, even if it's injected context (better than nothing)
    // last token_count wins (Codex re-emits the running total)
    usageTotals: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
    reasoningTokens: 0,
    totalTokens: 0,
    contextWindow: 0,
    // The context the LAST request sent, and the model current when it was reported (#620). Codex's
    // `input_tokens` already includes the cached part (`cached_input_tokens` is a subset of it). A report
    // whose input is zero is skipped: the first `token_count` after a compaction carries 0 and the real
    // figure follows (measured), so taking it would read a full window as an empty one.
    lastInputTokens: 0,
    lastModel: null,
    // …and the window reported WITH that same request. `contextWindow` above is simply the latest report,
    // and a zero-input report skipped for the fill still updates it — after a model change the two could
    // then describe different requests.
    lastContextWindow: 0,
    // Whether a compaction came AFTER that report (#703, measured on cli 0.166.0, spec 28). Codex writes a
    // top-level `compacted` line, then a `token_count` with input 0, and only the next one carries the new
    // window's figure, so until then `lastInputTokens` is the fill from before. The `compacted` line's own
    // `latest_token_usage_record` is the summarising call, not the fill. The next non-zero report clears it.
    compactedSinceLastTurn: false,
    // When that report was written (#963).
    lastInputAt: null,
    // rollout tail state for busy/idle (deriveState reads these)
    lastTaskEvent: null, // 'task_started' | one of state.js's TURN_END_EVENTS | null

    // This rollout was written by one of Codex's own internal subagents, not by a user session (#492).
    // Set from the header; a rollout that never carries one stays false and is a session like any other.
    internal: false,

    // The session this rollout was forked from, verbatim from the header (#229). The descriptor's
    // `resolveLineage` turns it into lineageParentId at the neutral sink.
    lineageParentRef: null,

    // How the thread was started (#734, transport-marker.js): 'rpc' over app-server by this app, else null.
    transport: null,

    // Per-(date, hour, model) metrics — what the Stats charts are built from (#154, #159). Codex
    // re-emits RUNNING totals, so a bucket gets the DELTA since the previous token_count, attributed to
    // the bucket and model that were current when it arrived. Serializable (a plain object), because
    // the incremental parse state is persisted.
    dailyMetrics: {},                                   // "date|hour|model" -> bucket
    lastCumulative: { input: 0, output: 0, cacheRead: 0 },
    lastBucket: null,                                   // {date, hour} of the last entry seen (LOCAL)

    // The session's edits, commits and pushes (#870, spec 47). NOT a plain object: the state is retained in memory between
    // reads (backends/parse.js), never written out, and an incremental read carries this accumulator on. `changesSent` is
    // the revision the last emitted row carried (-1: none yet).
    changes: createCodexChangeExtractor(),
    changesSent: -1,

    // The session's text per turn, for the search index (#951, ../turn-text.js). An incremental read works on a copy. `readTo`
    // is the byte offset behind the last complete line read, null while no file was read.
    turns: createTurnText(),
    readTo: null,
  };
}

function metricBucket(st, at, model) {
  const key = bucketKey(at.date, at.hour, model);
  let b = st.dailyMetrics[key];
  if (!b) {
    b = {
      date: at.date, hour: at.hour, model: model || '',
      messageCount: 0, toolCallCount: 0,
      inputTokens: 0, outputTokens: 0,
      cacheReadTokens: 0, cacheCreationTokens: 0,
      // Codex reports no USD. NULL = "no figure", which the cost chart skips — not a free day.
      estimatedCostUsd: null, actualCostUsd: null,
    };
    st.dailyMetrics[key] = b;
  }
  return b;
}

function countWords(text) {
  return text ? text.trim().split(/\s+/).filter(Boolean).length : 0;
}

// Pull the plain text out of a response_item message payload: content[] entries with a .text.
// Codex's FIRST "user" message is usually not the user's prompt at all: it's injected context —
// the project's AGENTS.md, an <INSTRUCTIONS>/<environment_context> block. Taking it as the session
// title puts "# AGENTS.md instructions for D:\..." in the sidebar for every Codex session. Skip
// those and use the first REAL prompt; if a session only ever has injected turns, fall back to it
// rather than showing nothing.
// The same holds for the lines Codex writes under the user's role later in a session (#713, measured over a
// real store): a turn the user stopped (`<turn_aborted>`), a skill's text (`<skill>`), a subagent's result
// (`<subagent_notification>`) and a plugin list (`<recommended_plugins>`). Those are asked for at the very
// start of the text, where Codex puts them, so a prompt that merely mentions such a tag still counts. Like the
// context above, they are no title and stay out of the search body — a subagent's result included, so a word
// only that result used is not found in the session that received it.
// `<image …>` is not one of them: it wraps a picture the user attached to a prompt of their own.
function looksLikeInjectedContext(text) {
  const head = text.slice(0, 300);
  if (/<\/?(INSTRUCTIONS|user_instructions|environment_context|system_context)>/i.test(head)) return true;
  if (/^\s*#.*\b(AGENTS\.md|instructions)\b/i.test(head)) return true;
  if (/^\s*<(turn_aborted|skill|subagent_notification|recommended_plugins)>/.test(head)) return true;
  return false;
}

function messageText(payload) {
  const content = payload && payload.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const c of content) {
    if (c && typeof c.text === 'string') parts.push(c.text);
  }
  return parts.join(' ');
}

/** Fold one parsed rollout line into the state. Unknown types are ignored. */
function applyEntry(st, entry) {
  if (!entry || typeof entry !== 'object') return;
  const { type, payload, timestamp } = entry;
  if (typeof timestamp === 'string' && timestamp) {
    if (!st.startedAt) st.startedAt = timestamp;
    st.lastEntryAt = timestamp;
    const at = bucketFromIso(timestamp, null);
    if (at.date) st.lastBucket = at;
  }
  // Read before the payload check: the line alone says a compaction took place, whatever it carries.
  if (type === 'compacted') {
    if (st.lastInputTokens > 0) st.compactedSinceLastTurn = true;
    return;
  }
  if (!payload || typeof payload !== 'object') return;

  switch (type) {
    case 'session_meta': {
      // Authoritative identity. NOTE: skip payload.base_instructions (huge system prompt).
      st.sessionId = payload.id || payload.session_id || st.sessionId;
      // Codex spawns internal review subagents of its own (cli 0.151.0+): the guardian that judges a
      // planned action gets a rollout file next to the real ones, in the same directory, with the same
      // name shape. Its header is the only thing that says so — `thread_source` names the kind of
      // subagent, `source.subagent` says there was one at all, and `parent_thread_id` points back at the
      // session it was spawned for. Whatever internal kind Codex adds next declares itself the same way,
      // so read the presence of a subagent source rather than a list of names. Such a rollout is not a
      // session the user ever started, so it must not be one in the sidebar (#492).
      if (payload.thread_source === 'guardian_review'
          || (payload.source && typeof payload.source === 'object' && payload.source.subagent)) {
        st.internal = true;
      }
      // `codex fork` stamps the session it was forked from. MEASURED against cli 0.153.2: it names the
      // IMMEDIATE parent, not the root of the chain (a fork of a fork points at the fork), and a
      // `codex resume` writes no new rollout at all, so a resumed session is the same row and not a
      // lineage link.
      //
      // The `!st.internal` gate is load-bearing, not a belt-and-braces repeat of buildRow's. The field is
      // NOT fork-exclusive: a SPAWNED SUBAGENT thread carries it too — half the occurrences in a real
      // store were `source.subagent.thread_spawn` headers where `forked_from_id` equals the
      // `parent_thread_id` beside it, i.e. the spawner. Reading it there would fold a subagent under the
      // session it was spawned for and call the link a recorded fork. Today buildRow drops those rollouts
      // anyway, so this gate changes nothing that is observable — it is here so that the day a spawned
      // thread stops being internal (a string `source`, an unfamiliar `thread_source`), it does not
      // silently arrive with a parent. Lineage means "the user forked this", so ask that question first.
      if (!st.internal && typeof payload.forked_from_id === 'string' && payload.forked_from_id) {
        st.lineageParentRef = payload.forked_from_id;
      }
      st.transport = transportFromHeader(payload);
      if (typeof payload.cwd === 'string') st.cwd = payload.cwd;
      if (typeof payload.timestamp === 'string') st.startedAt = payload.timestamp;
      if (typeof payload.cli_version === 'string') st.cliVersion = payload.cli_version;
      if (payload.git && typeof payload.git.branch === 'string') st.gitBranch = payload.git.branch;
      break;
    }
    case 'turn_context': {
      // Per-turn config snapshot — the LAST one wins (the session's effective model).
      if (typeof payload.model === 'string' && payload.model) st.model = payload.model;
      break;
    }
    case 'response_item': {
      if (payload.type !== 'message') break;
      const text = messageText(payload);
      st.messageCount++;
      const injected = payload.role === 'user' && looksLikeInjectedContext(text);
      if (payload.role === 'user') {
        // Only what the user wrote counts as a turn or a prompt (#713, as #706 did for Claude): injected
        // context is not the user's, and its size says nothing about the session's prompts.
        if (!injected) {
          st.userMessageCount++;
          const words = countWords(text);
          if (words > st.largestUserPromptWords) st.largestUserPromptWords = words;
        }
        // The session title = the first REAL user prompt, not Codex's injected AGENTS.md context.
        if (text) {
          if (!st.fallbackSummary) st.fallbackSummary = text.slice(0, 500);
          if (!st.summary && !injected) st.summary = text.slice(0, 500);
        }
      }
      if (st.lastBucket) metricBucket(st, st.lastBucket, st.model).messageCount++;
      break;
    }
    case 'event_msg': {
      if (payload.type === 'token_count') {
        const info = payload.info || {};
        const t = info.total_token_usage;
        if (t && typeof t === 'object') {
          // Codex re-emits the RUNNING total, so assign (don't accumulate) — last wins.
          st.usageTotals.inputTokens = Number(t.input_tokens || 0);
          st.usageTotals.outputTokens = Number(t.output_tokens || 0);
          // Codex's "cached_input_tokens" is a cache READ (no cache-creation concept).
          st.usageTotals.cacheReadTokens = Number(t.cached_input_tokens || 0);
          st.reasoningTokens = Number(t.reasoning_output_tokens || 0);
          st.totalTokens = Number(t.total_tokens || 0);

          // The per-day bucket needs what was spent SINCE the last report, not the running total —
          // otherwise a session spanning midnight would book its whole history onto its last day.
          if (st.lastBucket) {
            const b = metricBucket(st, st.lastBucket, st.model);
            b.inputTokens += Math.max(0, st.usageTotals.inputTokens - st.lastCumulative.input);
            b.outputTokens += Math.max(0, st.usageTotals.outputTokens - st.lastCumulative.output);
            b.cacheReadTokens += Math.max(0, st.usageTotals.cacheReadTokens - st.lastCumulative.cacheRead);
          }
          st.lastCumulative = {
            input: st.usageTotals.inputTokens,
            output: st.usageTotals.outputTokens,
            cacheRead: st.usageTotals.cacheReadTokens,
          };
        }
        if (typeof info.model_context_window === 'number') st.contextWindow = info.model_context_window;
        const last = info.last_token_usage;
        const lastInput = last && typeof last === 'object' ? Number(last.input_tokens || 0) : 0;
        if (lastInput > 0) {
          st.lastInputTokens = lastInput;
          st.lastInputAt = typeof timestamp === 'string' && timestamp ? timestamp : null;
          st.compactedSinceLastTurn = false;
          st.lastModel = st.model;
          // A report without a window of its own falls back to the last one seen, rather than to none.
          st.lastContextWindow = typeof info.model_context_window === 'number' ? info.model_context_window : st.contextWindow;
        }
      } else if (isTurnEvent(payload.type)) {
        // Busy/idle signal for deriveState (rollout tail). Which events those are is state.js's to say —
        // this used to spell them out, and that is how `turn_aborted` got past it (#511).
        st.lastTaskEvent = payload.type;
      }
      break;
    }
    default:
      break;
  }
}

/** Fold a raw line. A malformed line (truncated live write) is skipped, not fatal. */
function applyLine(st, line, cursor) {
  const s = line.trim();
  if (!s) return;
  let entry;
  try { entry = JSON.parse(s); } catch { return; }
  applyEntry(st, entry);
  // With a `cursor` (the byte offsets of the lines being read) the line also feeds the change extractor (#870).
  if (cursor && entry && typeof entry === 'object') {
    st.changes.feed(entry, cursor);
    // An internal rollout never becomes a row (below), so its text would only pile up here.
    const message = st.internal ? null : messageOf(entry);
    if (message) st.turns.add(message, cursor.offset());
  }
}

function fingerprintAt(fd, offset) {
  if (offset <= 0) return '';
  const len = Math.min(FINGERPRINT_BYTES, offset);
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, offset - len);
  return crypto.createHash('sha1').update(buf).digest('hex');
}

/**
 * Read a rollout file from `startOffset`, folding complete lines into `st`.
 * Returns the offset AFTER the last COMPLETE line — a truncated tail line is left unconsumed so the
 * next read picks it up whole.
 */
function readFrom(filePath, st, startOffset) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (startOffset >= size) return { offset: startOffset, fingerprint: fingerprintAt(fd, startOffset), size };
    const len = size - startOffset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, startOffset);
    // Only consume up to the last newline; anything after it is an incomplete line. Found on the raw bytes, so the
    // consumed length is the file's own and the change extractor's byte offsets (#870) need no re-encoding.
    const consumedBytes = buf.lastIndexOf(0x0A) + 1;
    const consumed = buf.subarray(0, consumedBytes);
    const lines = consumed.toString('utf8').split('\n').filter(Boolean);
    const cursor = createLineCursor(consumed, startOffset);
    st.readTo = startOffset + consumedBytes;
    for (let i = 0; i < lines.length; i++) { cursor.index = i; applyLine(st, lines[i], cursor); }

    const offset = startOffset + consumedBytes;
    return { offset, fingerprint: fingerprintAt(fd, offset), size };
  } finally {
    fs.closeSync(fd);
  }
}

/** Build the normalised row session-cache consumes (same shape as read-session-file's). */
function buildRow(st, filePath, opts = {}, fullParse = true) {
  // An internal subagent's rollout is a transcript, but never a session: it has an id, a cwd and
  // messages, so everything downstream would happily list it beside the session it was spawned for (#492).
  if (st.internal) return null;
  if (!st.sessionId || st.messageCount < 1) return null;

  // The title: the name the user gave the thread, if they gave it one — otherwise their first real
  // prompt, which is what it always was. Codex keeps thread names in a side file, not in the rollout
  // (see thread-names.js), and on a real install only a minority of sessions have one. So this is an
  // OVERLAY on the prompt, never a replacement for it: no name, no change.
  //
  // It deliberately does NOT go through `customTitle`. That field is promoted into `session_meta.name`
  // by the scan, where a new title replaces a rename the user made in Switchboard (#961). A Codex
  // thread name is a label, not a claim on the name column.
  const prompt = st.summary || st.fallbackSummary || '';
  const summary = threadName(st.sessionId) || prompt;
  let stat;
  try { stat = fs.statSync(filePath); } catch { return null; }
  // The cumulative changes aggregate (#870): always on a full parse (empty included, so a session that lost its edits is
  // replaced), on an incremental one when something new was found, or when the caller has no stored row (`forceChanges`).
  const changes = fullParse || opts.forceChanges === true || st.changes.revision !== st.changesSent ? st.changes.toRow() : undefined;
  if (changes) st.changesSent = st.changes.revision;
  const searchTurns = st.readTo === null ? undefined : st.turns.report(st.readTo);
  const activeMinutes = st.startedAt && st.lastEntryAt
    ? Math.max(0, Math.round((new Date(st.lastEntryAt) - new Date(st.startedAt)) / 60000))
    : 0;
  return {
    sessionId: st.sessionId,
    backendId: 'codex',
    cwd: st.cwd,                       // the scanner buckets by this via the central derive-project-path
    folder: opts.folder != null ? opts.folder : null,
    projectPath: opts.projectPath != null ? opts.projectPath : null,
    summary,
    firstPrompt: prompt,   // the prompt stays the prompt — the thread name only titles it
    created: st.startedAt || stat.birthtime.toISOString(),
    modified: st.lastEntryAt || stat.mtime.toISOString(),
    messageCount: st.messageCount,
    userMessageCount: st.userMessageCount,
    largestUserPromptWords: st.largestUserPromptWords,
    slug: null, customTitle: null, aiTitle: null,
    lineageParentRef: st.lineageParentRef || null,
    transport: st.transport || null,
    startedAt: st.startedAt,
    lastEntryAt: st.lastEntryAt,
    activeMinutes,
    model: st.model,
    ...st.usageTotals,
    reasoningTokens: st.reasoningTokens,
    totalTokens: st.totalTokens,
    contextWindow: st.contextWindow,
    // The last request's context and the model it ran on (#620).
    lastInputTokens: st.lastInputTokens || 0,
    lastModel: st.lastModel || null,
    lastContextWindow: st.lastContextWindow || 0,
    // That figure is from before a compaction (#703); `contextFillFor` marks the fill.
    compactedSinceLastTurn: !!st.compactedSinceLastTurn,
    lastInputAt: st.lastInputAt || null,
    // Feeds session_metrics -> the Stats heatmap / daily bars / per-model tokens (#154).
    dailyMetrics: Object.values(st.dailyMetrics),
    ...(changes ? { changes } : {}),
    ...(searchTurns ? { searchTurns } : {}),
  };
}

/** Full parse of a {kind:'file'} handle -> normalised row (or null). */
function parseSession(handle, opts = {}) {
  if (!handle || handle.kind !== 'file' || !handle.path) return null;
  const st = createParseState();
  try { readFrom(handle.path, st, 0); } catch { return null; }
  return buildRow(st, handle.path, opts, true);
}

/**
 * Incremental re-entry (§5.10). `prev` = { offset, fingerprint, state, version } from a previous call.
 * A version/fingerprint mismatch, or a file that SHRANK, forces a full re-read (a wrong cached row is
 * worse than a slow scan). So does `opts.forceChanges` once turns were reported: the state holds no closed turn (#951), and the
 * caller has no stored row; `opts.turnsAsDelta` is its word that it was told before (`createFullReadGate`). Returns { row, parseState } where parseState is serializable.
 */
function parseSessionIncremental(handle, opts = {}, prev = null) {
  if (!handle || handle.kind !== 'file' || !handle.path) return { row: null, parseState: null };
  const filePath = handle.path;

  let st;
  let startOffset = 0;
  const canResume = prev
    && prev.version === PARSER_SCHEMA_VERSION
    && prev.state
    && typeof prev.offset === 'number'
    && prev.offset > 0
    && !(opts.forceChanges === true && opts.turnsAsDelta !== true && prev.state.turns.reported);

  if (canResume) {
    let ok = false;
    try {
      const size = fs.statSync(filePath).size;
      if (size >= prev.offset) {
        const fd = fs.openSync(filePath, 'r');
        try { ok = fingerprintAt(fd, prev.offset) === prev.fingerprint; } finally { fs.closeSync(fd); }
      }
      // size < prev.offset -> the file shrank/was rewritten -> full re-read
    } catch { ok = false; }
    if (ok) {
      st = { ...prev.state };
      st.usageTotals = { ...prev.state.usageTotals };
      st.turns = prev.state.turns.clone();
      // `changes` stays the accumulator the previous state held: it is this file's retained state.
      startOffset = prev.offset;
    }
  }
  const resumed = !!st;
  if (!st) { st = createParseState(); startOffset = 0; }

  let res;
  try { res = readFrom(filePath, st, startOffset); } catch { return { row: null, parseState: null }; }

  return {
    row: buildRow(st, filePath, opts, !resumed),
    // "There is no session here, and there never will be" — told apart from a row that is merely not
    // ready yet (a header-only file still being written), because the scan may only forget a file it
    // has already indexed on the first answer. See the `internal` note in backends/parse.js.
    internal: st.internal === true,
    parseState: { version: PARSER_SCHEMA_VERSION, offset: res.offset, fingerprint: res.fingerprint, state: st },
  };
}

module.exports = {
  PARSER_SCHEMA_VERSION,
  parseSession,
  parseSessionIncremental,
  createParseState,
  applyLine,
  buildRow,
  messageText,
  looksLikeInjectedContext,
};
