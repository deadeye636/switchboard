const path = require('path');
const fs = require('fs');
const { bucketFromIso, bucketKey } = require('../metrics-bucket');
const { sessionProjectPath } = require('../../session/derive-project-path');
const { specNamesModel } = require('./model-windows');
const { transportFromEntry } = require('./transport-marker');
const { createClaudeChangeExtractor, createLineCursor } = require('./change-events');
const { createTurnText } = require('../turn-text');
const { INTERRUPT_PREFIX } = require('./turn-queue');

// The one reading of a line as a neutral message is the digest's (#951). Required on first use, because `./turn-digest`
// requires `./transcript-view` and that requires this file.
let _messageOf = null;
const messageOf = (entry, opts) => (_messageOf ||= require('./turn-digest').messageOf)(entry, opts);

// Bump on ANY change to what this parser writes into a session row or its metrics. The scan compares
// this to the version recorded on the cached row (#152) and re-reads the session when they differ —
// which is the only reason a schema change ever reaches an existing user's charts without them being
// told to press Rebuild. Every backend carries one; Claude's lives here, next to the parser it versions.
//   v1: the original per-(date, model) metrics.
//   v2: per-(date, HOUR, model), bucketed in LOCAL time, with the two cost columns (#159).
//   v3: projectPath is decided PER SESSION, from the project root of the cwd it is working in (#157).
//       Without this bump the fix would land in an empty table: a session that moved wrote its last cwd
//       long ago, so its mtime never moves again and the scan would skip it forever.
//   v4: a session that moved DEEPER into its own project stays with it — a nested repository is not a
//       new project (#182). Same reason for the bump: the sessions v3 scattered into phantom projects
//       have long-settled mtimes, so only the version marker brings them home.
//   v5: fork lineage — lineageParentId/lineageKind (#193).
//   v6: a session that OPENED with a slash command is no longer titled after it (#229) — the summary is
//       the first real prompt, and a session that has run nothing else falls back to the command alone.
//       Without the bump every already-indexed row keeps the raw `<command-name>` markup, because
//       folder-parse skips a file whose mtime, size and parser version all match — and a stale row lends that
//       markup to the session that continues it.
//   v7: the row carries the LAST turn's context — lastInputTokens, lastModel, lastModelSpec (#620). A
//       finished session never moves its mtime again, so without the bump it would never get them.
//   v8: a `/model` spec expires once a later turn ran on a model it does not name (#622). A stored row
//       from v7 can still carry a stale spec that picks the wrong window, and only the bump re-reads it.
//   v9: a `/model` the CLI held back until a turn ended is read too. It is written as a `system` entry
//       (`subtype: 'local_command'`), not as a user message, and v8 never saw it (measured on CLI 2.1.272).
//   v10: nothing inside the turn `/model` was typed in expires the switch. With a prompt queued the CLI
//       writes the switch at once, and the running request's entries land after it.
//   v11: the row carries `transport` — whether the session was ever driven over the stream pipe, from the
//        `entrypoint` the driver sets (./transport-marker.js, #658). Existing rows were read without it.
//   v12: the row says whether a compaction came after the last usage record (#698), so the fill it carries is
//        the one from before. A finished session that ended on a compaction would never say so without it.
//   v13: userMessageCount and largestUserPromptWords count only the user's own lines (`isUsersPrompt`, #706).
//        They counted every `user` line — tool results, subagent reports, task notifications, skill text.
//        The older `type: 'message'` user shape no longer counts either: `isUsersPrompt` knows only `user`
//        lines, and none of that shape was found in a real store.
//   v14: the row emits the session changes aggregate (#870).
//   v15: push events carry the pushed SHA (#870).
//   v16: the session's text goes to the search index turn by turn (`searchTurns`, #951). The line an interruption leaves and what a
//        `!` command printed no longer count as the user's.
//   v17: a `!` command is in `searchTurns` without its `<bash-input>` tags (#960).
//   v18: the row says when the usage record behind `lastInputTokens` was written (`lastInputAt`, #963).
const PARSER_SCHEMA_VERSION = 18;

// A `!` LINE THE APP RAN, CARRIED INTO THE NEXT PROMPT (#786). Claude's terminal interface writes a shell escape
// as user lines of their own — a caveat (`isMeta`), `<bash-input>`, then `<bash-stdout>` + `<bash-stderr>`
// (measured on 2.1.285) — and the model reads them with the next turn. Over the stream-json pipe every user line
// IS a turn, so claude-native runs the line itself and sends those same three pieces as the FIRST text blocks of
// the next prompt's content, one block each, with the caveat once in front. One user line, then, whose leading
// blocks are shell markup and whose rest is what the user typed. Nothing else writes that shape: a line the
// terminal writes holds its markup as a plain string. So no reader of an older transcript changes, and the
// parser version stays.
//
// The grammar lives here, beside the tags this reader already skips, and every reader asks `shellPreface`: the
// session's own counters and summary (`contentToText`), the live decoder and the attach (claude-native), the
// history viewer's entries.
const SHELL_CAVEAT = "The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user. It's recorded here as context for later messages.";
const SHELL_OPEN = /^\s*<(?:local-command-caveat|bash-input|bash-stdout)>/;
const SHELL_CLOSE = /<\/(?:local-command-caveat|bash-input|bash-stderr)>\s*$/;
const isShellBlock = (b) => !!(b && b.type === 'text' && typeof b.text === 'string' && SHELL_OPEN.test(b.text) && SHELL_CLOSE.test(b.text));

// The content blocks for `lines` (`[{ command, stdout, stderr }]`), in the order the terminal interface writes
// them. What goes into stdout and stderr — a cut, an exit code — is the caller's.
function shellPrefaceBlocks(lines) {
  const out = [{ type: 'text', text: `<local-command-caveat>${SHELL_CAVEAT}</local-command-caveat>` }];
  for (const l of lines || []) {
    out.push({ type: 'text', text: `<bash-input>${String(l.command == null ? '' : l.command)}</bash-input>` });
    out.push({ type: 'text', text: `<bash-stdout>${String(l.stdout == null ? '' : l.stdout)}</bash-stdout><bash-stderr>${String(l.stderr == null ? '' : l.stderr)}</bash-stderr>` });
  }
  return out;
}

// What a shell line shows: its output, then its errors — the joining the history viewer has always used for a
// line the terminal wrote, so a carried line reads the same live, re-read, and in the viewer.
function shellOutputText(stdout, stderr) {
  return [String(stdout == null ? '' : stdout).trim(), String(stderr == null ? '' : stderr).trim()].filter(Boolean).join('\n');
}

// A user line's content split into the carried shell lines and the rest: `{ lines: [{ cmd, output }], rest }`,
// or null for content that does not open with shell markup — every line the terminal interface writes included,
// since its content is a string.
function shellPreface(content) {
  if (!Array.isArray(content)) return null;
  let n = 0;
  while (n < content.length && isShellBlock(content[n])) n++;
  if (!n) return null;
  const lines = [];
  for (const b of content.slice(0, n)) {
    const input = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(b.text);
    if (input) lines.push({ cmd: input[1].trim(), stdout: '', stderr: '' });
    const last = lines[lines.length - 1];
    if (!last) continue;
    const out = /<bash-stdout>([\s\S]*?)<\/bash-stdout>/.exec(b.text);
    const err = /<bash-stderr>([\s\S]*?)<\/bash-stderr>/.exec(b.text);
    if (out) last.stdout = out[1];
    if (err) last.stderr = err[1];
  }
  return { lines: lines.map(l => ({ cmd: l.cmd, output: shellOutputText(l.stdout, l.stderr) })), rest: content.slice(n) };
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    // A prompt carrying shell lines (#786) is read as the prompt: its summary, its words and whether it starts a
    // turn are the user's, not the shell's.
    const preface = shellPreface(content);
    if (preface && preface.rest.length) content = preface.rest;
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (typeof part?.text === 'string') return part.text;
      return '';
    }).filter(Boolean).join('\n');
  }
  if (typeof content?.text === 'string') return content.text;
  return '';
}

function countWords(text) {
  const matches = String(text || '').trim().match(/\S+/g);
  return matches ? matches.length : 0;
}

function addUsageTotals(totals, usage) {
  if (!usage || typeof usage !== 'object') return;
  totals.inputTokens += Number(usage.input_tokens || usage.inputTokens || 0);
  totals.outputTokens += Number(usage.output_tokens || usage.outputTokens || 0);
  totals.cacheCreationTokens += Number(usage.cache_creation_input_tokens || usage.cacheCreationInputTokens || usage.cacheCreationTokens || 0);
  totals.cacheReadTokens += Number(usage.cache_read_input_tokens || usage.cacheReadInputTokens || usage.cacheReadTokens || 0);
}

/** Subagent transcripts land under <folder>/<parentSessionId>/subagents/agent-<agentId>.jsonl.
 *  We surface them as first-class rows with a synthetic sessionId so they're addressable
 *  exactly like top-level sessions (search, archive, rename, etc).
 */
function subagentSessionId(parentSessionId, agentId) {
  if (parentSessionId.includes(':')) throw new TypeError(`parentSessionId must not contain ':': ${parentSessionId}`);
  if (agentId.includes(':')) throw new TypeError(`agentId must not contain ':': ${agentId}`);
  return `sub:${parentSessionId}:${agentId}`;
}

/** Resolve the absolute jsonl path for a row from session_cache.
 *  Works for both top-level sessions and subagents. */
function resolveJsonlPath(projectsDir, row) {
  if (!row || !row.folder) return null;
  if (row.parentSessionId && row.agentId) {
    return path.join(projectsDir, row.folder, row.parentSessionId, 'subagents', `agent-${row.agentId}.jsonl`);
  }
  return path.join(projectsDir, row.folder, row.sessionId + '.jsonl');
}

/** Read sidecar { agentType, description } if present. */
function readSubagentMeta(jsonlPath) {
  const metaPath = jsonlPath.replace(/\.jsonl$/, '.meta.json');
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    return null;
  }
}

/** A user turn that contains ONLY tool_result blocks isn't a real message —
 *  it's the harness feeding tool output back to the model. Counting these
 *  inflates per-day message counts dramatically (observed 116991 msg/day).
 *  Returns true only when content is a non-empty array whose every item is a
 *  {type:'tool_result'} block. */
function isToolResultOnly(content) {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(c => c && c.type === 'tool_result');
}

/** Pure helper: given an array of raw JSONL lines (strings) and a fallback date
 *  (YYYY-MM-DD, used when a line has no usable timestamp), accumulate per-(date,
 *  model) metrics. Returns an array of:
 *    { date, model, messageCount, toolCallCount, inputTokens, outputTokens,
 *      cacheReadTokens, cacheCreationTokens }
 *  Tokens and tool calls are only attributed to assistant lines; synthetic /
 *  model-less assistant lines bucket under model '' (counted as a message but
 *  with zero tokens). User turns that are purely tool_result aren't counted as
 *  messages. Non-message line types are ignored entirely.
 */
function extractDailyMetrics(lines, fallbackDate) {
  const map = new Map();
  const bucket = (date, hour, model) => {
    const key = bucketKey(date, hour, model);
    let m = map.get(key);
    if (!m) {
      m = {
        date, hour, model,
        messageCount: 0, toolCallCount: 0,
        inputTokens: 0, outputTokens: 0,
        cacheReadTokens: 0, cacheCreationTokens: 0,
        // Claude reports no USD at all — not a zero, an absence. NULL keeps it out of the cost chart
        // instead of drawing a free day.
        estimatedCostUsd: null, actualCostUsd: null,
      };
      map.set(key, m);
    }
    return m;
  };

  for (const line of lines) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }

    // LOCAL date + hour. This used to slice the ISO string, i.e. bucket by the UTC day — which put the
    // same evening's work a column away from Hermes' localtime buckets in a chart that stacks both.
    const { date, hour } = bucketFromIso(entry.timestamp, fallbackDate);

    const isAssistant = entry.type === 'assistant' ||
      (entry.type === 'message' && entry.role === 'assistant');
    const isUser = entry.type === 'user' ||
      (entry.type === 'message' && entry.role === 'user');

    if (isAssistant) {
      let model = entry.message?.model || '';
      if (model === '<synthetic>') model = '';
      const m = bucket(date, hour, model);
      m.messageCount += 1;
      if (model) {
        const usage = entry.message?.usage || {};
        m.inputTokens += usage.input_tokens | 0;
        m.outputTokens += usage.output_tokens | 0;
        m.cacheReadTokens += usage.cache_read_input_tokens | 0;
        m.cacheCreationTokens += usage.cache_creation_input_tokens | 0;
      }
      const content = entry.message?.content;
      if (Array.isArray(content)) {
        for (const c of content) {
          if (c && c.type === 'tool_use') m.toolCallCount += 1;
        }
      }
    } else if (isUser) {
      if (isToolResultOnly(entry.message?.content)) continue;
      bucket(date, hour, '').messageCount += 1;
    }
  }

  return Array.from(map.values());
}

// ── What a session that has only run a slash command is called (#229) ────────
//
// Claude writes an invoked command as its own user message — `<command-name>/clear</command-name>` with a
// `<command-message>` and an empty `<command-args>`, and nothing else — so it is not a prompt and the next
// message is the summary. Stripping the tags (what the renderer's cleanDisplayName does) left "/clear
// clear": the command that ENDED the previous session, on the row that had just replaced it.
//
// This is Claude's transcript grammar and it stays in Claude's folder. The renderer needs an ANSWER, not
// the grammar — `openedWithCommand` on the descriptor is where the core asks for it, and every other
// backend answers for its own format or declines.

// The command's own tags, paired or self-closing. Claude writes the paired form today; a self-closing
// `<command-args />` would otherwise leave text behind and turn the whole markup back into a title.
const COMMAND_TAGS = /<command-(?:name|message|args)\s*\/>|<command-(?:name|message|args)>[\s\S]*?<\/command-(?:name|message|args)>/g;
const STDOUT_TAGS = /<local-command-stdout\s*\/>|<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g;
const COMMAND_NAME = /<command-name>\s*([^<]+?)\s*<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;

/**
 * The command a user message consists of, or '' when the message carries anything else.
 *
 * A message with markup AND prose is a real prompt — a skill invocation expands into one. So is a command
 * the user gave ARGUMENTS to (`/mcp reconnect all`): the arguments are the part they typed, and reducing
 * that to `/mcp` would throw away the only words in it.
 */
function commandOnlyText(text) {
  const named = COMMAND_NAME.exec(String(text || ''));
  if (!named) return '';
  const args = COMMAND_ARGS.exec(String(text));
  if (args && args[1].trim()) return '';
  const rest = String(text)
    .replace(COMMAND_TAGS, ' ')
    .replace(STDOUT_TAGS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (rest) return '';
  const cmd = named[1].trim();
  if (!cmd || /\s/.test(cmd)) return '';
  return cmd.startsWith('/') ? cmd : '/' + cmd;
}

/**
 * The command a user message consists of AS TYPED — `/model opus` — or '' when it carries anything else
 * (#680). Unlike `commandOnlyText`, which answers what a session may be NAMED after and therefore refuses a
 * command with arguments, this answers what the user wrote, arguments included, for a view that draws it.
 */
function typedCommand(text) {
  const s = String(text || '');
  const named = COMMAND_NAME.exec(s);
  if (!named) return '';
  if (s.replace(COMMAND_TAGS, ' ').replace(OUTPUT_TAGS, ' ').trim()) return '';
  const cmd = named[1].trim();
  if (!cmd || /\s/.test(cmd)) return '';
  const args = COMMAND_ARGS.exec(s);
  const typed = cmd.startsWith('/') ? cmd : '/' + cmd;
  const line = args && args[1].trim() ? `${typed} ${args[1].trim()}` : typed;
  // A line that carries the command AND what it printed keeps both: the view shows what happened, which a
  // title helper like `commandOnlyText` has no use for.
  const output = outputOf(s);
  return output ? `${line}\n${output}` : line;
}

// A local command's printed text, stdout and stderr alike, paired or self-closing.
const OUTPUT_TAGS = /<local-command-(?:stdout|stderr)\s*\/>|<local-command-(?:stdout|stderr)>[\s\S]*?<\/local-command-(?:stdout|stderr)>/g;

// The terminal's colour and style sequences (CSI … final byte). The transcript keeps a local command's output
// with them — `/compact`'s "Compacted" is written dimmed — while the stream sends the same output without
// (measured on 2.1.284, #714), so they are taken out here, where the output leaves its markup.
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;

function outputOf(s) {
  const inner = [];
  s.replace(/<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/g, (_, _kind, body) => { inner.push(body); return ''; });
  return inner.join('\n').replace(ANSI_CSI, '').trim();
}

/**
 * The output of a local command, when a user message is nothing but that output (#680), else `null`.
 *
 * Claude records what a local command printed as its own user line wrapped in `<local-command-stdout>`
 * (or `<local-command-stderr>` for an error), empty when it printed nothing. `''` means "such a line, with
 * nothing in it"; `null` means the message is something else and is shown as it is.
 */
function localCommandOutput(text) {
  const s = String(text || '');
  if (!/<local-command-(?:stdout|stderr)[\s>/]/.test(s)) return null;
  if (s.replace(OUTPUT_TAGS, ' ').trim()) return null;
  return outputOf(s);
}

// Text the CLI writes under the user's role without a field that says so: an interruption, and what a `!` command printed.
const notWritten = (text) => text.startsWith(INTERRUPT_PREFIX) || /^<bash-(stdout|stderr)>/.test(text);

/**
 * Whether a transcript line is something the user wrote (#709), as opposed to a line the CLI put into the
 * conversation under the user's role.
 *
 * Measured over this app's own store on 2.1.x: a prompt carries `promptSource` (`typed`, `queued`,
 * `suggestion_accepted`, `sdk`), and a line the CLI injects carries `system` there — a task's end, a skill's
 * text — or `isMeta`. A compaction summary carries `isCompactSummary`, the line a Stop leaves behind carries
 * `interruptedMessageId`, and a subagent's report an `origin` of its own; none of them has `promptSource`. A
 * slash command the user typed carries no `promptSource` either, and is counted: it is the user's own line,
 * including a local one that starts no turn. A local command's OUTPUT is not, nor what a `!` command printed, nor the line an
 * interruption leaves when it carries no `interruptedMessageId` (2.1.352 and 2.1.355 write only its text) (#951).
 *
 * Three callers ask it and must keep asking the same function: the conversation view's pinned prompt (#709), the row's
 * userMessageCount / largestUserPromptWords (#706), and where a turn opens (`turn-digest.js`, #951).
 */
function isUsersPrompt(line) {
  if (!line || line.type !== 'user' || line.isMeta || line.isSidechain) return false;
  if (line.isCompactSummary || line.isVisibleInTranscriptOnly || line.interruptedMessageId) return false;
  if (line.origin && typeof line.origin === 'object' && line.origin.kind && line.origin.kind !== 'human') return false;
  const content = line.message && line.message.content;
  if (Array.isArray(content) && content.some(c => c && c.type === 'tool_result')) return false;
  // A turn that carries shell lines and nothing the user typed (#788) — claude-native sends one when a `!` line
  // finished with no prompt to ride on. Asked before `promptSource`, which Claude stamps on it as on any prompt.
  if (Array.isArray(content)) {
    const preface = shellPreface(content);
    if (preface && !preface.rest.length) return false;
  }
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.filter(c => c && c.type === 'text').map(c => c.text).join('\n') : null;
  if (text != null && notWritten(text.trim())) return false;
  if (typeof line.promptSource === 'string') return line.promptSource !== 'system';
  return text != null && localCommandOutput(text) == null;
}

/**
 * The command a STORED row opened with, or '' when it opened with something a user wrote.
 *
 * This is what the descriptor hands the core, and through it the renderer: a row whose summary is nothing
 * but its opening command has no name of its own yet. It recognises what this parser writes now (`/clear`)
 * AND the raw markup a row indexed by an older parser still holds until the v6 re-read reaches it — a
 * stale row has no name to lend, and saying it has is how "↳ /clear clear" would appear.
 */
function openedWithCommand(summary) {
  const s = String(summary || '').trim();
  if (!s) return '';
  // What this parser writes: one token, one leading slash. The second-slash refusal is not decoration —
  // a first prompt that is nothing but a pasted POSIX path (`/usr/local/bin/foo`) would otherwise be read
  // as a command, and the session would be named after its parent while its own words went unseen.
  if (/^\/[^\s<\/]+$/.test(s)) return s;
  const whole = commandOnlyText(s);
  if (whole) return whole;
  // A row indexed by an older parser holds the raw markup — SLICED AT 120 CHARACTERS, so anything past a
  // short command name arrives with its tail cut off and never closes. Recognising only the intact form
  // left such a row lending its markup to the session that continues it, which renders as
  // "↳ /it-admin:project_init it-admin:project_init". The name is in the first tag either way.
  const named = /^<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(s);
  if (!named) return '';
  const rest = s.slice(named[0].length).replace(COMMAND_TAGS, ' ').replace(STDOUT_TAGS, ' ').trim();
  // Whatever is left must be a tag that the slice cut in half, never prose the user wrote.
  if (rest && !/^<[^>]*$/.test(rest)) return '';
  const cmd = named[1].trim();
  if (!cmd || /\s/.test(cmd)) return '';
  return cmd.startsWith('/') ? cmd : '/' + cmd;
}

// ── Shared per-line parse state ──────────────────────────────────────────────
// One mutable accumulator holds everything a single pass over JSONL lines
// derives. readSessionFile() runs it over the whole file in one go; the
// incremental path (readSessionFileIncremental) retains it between calls and
// feeds it only the newly-appended lines.
function createParseState() {
  return {
    summary: '',
    // The slash command a session OPENED with, when its first user message is nothing but the CLI's
    // command markup (#229). It is not the summary — the real prompt is the next message — but it is
    // what a row falls back to in the seconds between `/clear` and the user typing, which is exactly
    // when a re-keyed session appears. Without it that row has no summary at all and is not built.
    commandSummary: '',
    messageCount: 0,
    slug: null,
    customTitle: null,
    aiTitle: null,
    userMessageCount: 0,
    largestUserPromptWords: 0,
    startedAt: null,
    lastEntryAt: null,
    usageTotals: {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
    agentId: null,
    // A forked session names its origin in the head (#193). Captured on the first (full) read and kept in
    // the incremental memo, so it survives later appends.
    forkedFrom: null,
    sidechainSeen: false,
    // The last cwd seen — where this session is working NOW, which is not necessarily where it started
    // (#157). Tracked in the parse, so it costs no extra read, and it keeps working on the incremental
    // path: the appended lines are the newest ones.
    lastCwd: null,
    // The context the LAST turn sent, and the model it ran on (#620). Not a sum: every turn re-sends the
    // whole cached context, so the totals above grow by the window's contents on each turn and say nothing
    // about how full the window is. A record whose input is zero is skipped — measured on Codex and Pi
    // after a compaction and on an aborted turn — or one empty record would read as an empty window.
    lastInputTokens: 0,
    // Whether a compaction came AFTER that record (#698). A compaction writes a `compact_boundary` line and no
    // usage line, so until the next API call the record above is the fill from before it. The boundary's own
    // `postTokens` is not the fill either: it counts only the kept conversation, 44k to 80k below the next
    // call's input (measured, spec 28). The next usage record clears it.
    compactedSinceLastTurn: false,
    // When that record was written (#963).
    lastInputAt: null,
    lastModel: null,
    // The argument of the last `/model <spec>` the user typed (#620). `message.model` never carries the
    // `[1m]` variant, and whether a model runs at 200k or 1M can depend on it; the argument does carry it.
    // A `/model` WITHOUT an argument opens a picker whose choice this transcript does not spell out, so it
    // CLEARS the value: an older argument would otherwise outlive the switch and still claim `[1m]` for a
    // model the user just picked without it. The CLI saves the picker's choice into its settings, which is
    // where the window is asked once this is null.
    // It also EXPIRES once a later turn ran on a model it does not name (#622). The CLI applies a switch at
    // once, so a turn on another model means something changed the model after it: a resume with another
    // `--model`, changed settings. Kept, the spec would go on picking its own model's window for every later
    // turn. Measured: two of 331 transcripts changed model between turns with no `/model` in them.
    lastModelSpec: null,
    // Whether a turn is running — opened by a prompt, a slash command or a request, closed by the CLI's
    // `turn_duration` entry (an interrupted turn writes none, and the next prompt stands in for it) — and
    // whether the spec was set inside one. A spec set during a turn does not expire before that turn is over:
    // with a prompt queued the CLI writes `/model` while a request is still streaming, and that request's
    // last entry, still on the old model, lands AFTER the switch (measured on CLI 2.1.272). Its first entry
    // can land after it too, and so can any further request of the same turn. None of those is a change of
    // model. The next prompt or command also ends the wait, for a turn that wrote no `turn_duration`.
    turnOpen: false,
    specWaitsForTurnEnd: false,
    // How the session was driven, once any line carried the driver's marker (./transport-marker.js). Kept in
    // the parse state so the incremental path keeps it: the marker is on the lines already consumed.
    transport: null,
    // What the session edited, committed and pushed (#870, spec 47). Retained across incremental reads with the rest of
    // the state; `changesSent` is the revision the last emitted row carried (-1: none yet).
    changes: createClaudeChangeExtractor(),
    changesSent: -1,
    // The session's text per turn, for the search index (#951, ../turn-text.js). `readTo` is the byte offset behind the last
    // complete line read, null where no file is read by offsets (`readModelFromTail`) and no turns are collected.
    turns: createTurnText(),
    readTo: null,
    subagent: false,
  };
}

// The model a transcript can name without a real API call behind it — a CLI-side message, not a turn.
const SYNTHETIC_MODEL = '<synthetic>';

/** What a turn's usage says it SENT: fresh input plus both halves of the prompt cache. */
function turnInputTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return Number(usage.input_tokens || 0)
    + Number(usage.cache_read_input_tokens || 0)
    + Number(usage.cache_creation_input_tokens || 0);
}

/**
 * What a `/model` message says about the spec: the argument, '' for `/model` with no argument (the picker),
 * or null when the message is not a bare `/model` command at all — prose beside the markup makes it a
 * prompt, and an argument with whitespace in it is not a model spec.
 */
function modelCommandSpec(text) {
  const named = COMMAND_NAME.exec(String(text || ''));
  if (!named || named[1].trim().replace(/^\//, '') !== 'model') return null;
  // Markup only. The stdout tags go too, the way `commandOnlyText` strips them, in case a CLI writes the
  // command and its output into one message.
  const rest = String(text).replace(COMMAND_TAGS, ' ').replace(STDOUT_TAGS, ' ').replace(/\s+/g, ' ').trim();
  if (rest) return null;
  const args = COMMAND_ARGS.exec(String(text));
  const spec = args ? args[1].trim() : '';
  return /\s/.test(spec) ? null : spec;
}

/**
 * Does this user entry START a turn? A prompt somebody typed, or a slash command — a command with no
 * arguments starts one too (`/review` expands into an `isMeta` prompt the check below skips), and a local
 * one like `/cost` that starts nothing only ends a wait early, which changes no window. Nothing else the CLI
 * writes in the user's name counts: not a tool result, not a subagent's line, not injected text, not what a
 * command printed, not a shell escape. `/model` itself never reaches this — it is the spec, handled first.
 */
function startsTurn(entry, text) {
  if (entry.isSidechain || entry.isMeta || !text) return false;
  if (isToolResultOnly(entry.message && entry.message.content)) return false;
  return !/<bash-input>|<bash-stdout>|<local-command-caveat>|<local-command-stdout>/.test(text);
}

/** Fold one raw JSONL line into the parse state. Malformed lines are skipped:
 *  a JSONL file being written concurrently by a live Claude CLI session can
 *  have its tail captured mid-write — one truncated line should not invalidate
 *  the whole file. */
function applyEntryLine(st, line, cursor) {
  let entry;
  try { entry = JSON.parse(line); } catch { return; }
  if (cursor) {
    st.changes.feed(entry, cursor);
    const message = messageOf(entry, { subagent: st.subagent });
    // A last line without its line feed may still be growing: `readSessionFile` parses it, the turns wait for the rest.
    if (message && cursor.offset() < st.readTo) st.turns.add(message, cursor.offset());
  }
  if (entry.timestamp) {
    const timestamp = new Date(entry.timestamp);
    if (!Number.isNaN(timestamp.getTime())) {
      const iso = timestamp.toISOString();
      if (!st.startedAt || timestamp < new Date(st.startedAt)) st.startedAt = iso;
      if (!st.lastEntryAt || timestamp > new Date(st.lastEntryAt)) st.lastEntryAt = iso;
    }
  }
  if (entry.cwd) st.lastCwd = entry.cwd;
  if (!st.transport) st.transport = transportFromEntry(entry);
  if (entry.slug && !st.slug) st.slug = entry.slug;
  if (entry.forkedFrom && entry.forkedFrom.sessionId && !st.forkedFrom) st.forkedFrom = entry.forkedFrom.sessionId;
  if (entry.agentId && !st.agentId) st.agentId = entry.agentId;
  if (entry.isSidechain) st.sidechainSeen = true;
  if (entry.type === 'custom-title' && entry.customTitle) {
    st.customTitle = entry.customTitle;
  }
  if (entry.type === 'ai-title' && entry.aiTitle) {
    st.aiTitle = entry.aiTitle;
  }
  addUsageTotals(st.usageTotals, entry.usage);
  addUsageTotals(st.usageTotals, entry.message?.usage);
  if (entry.type === 'assistant' && entry.message && entry.message.model !== SYNTHETIC_MODEL) {
    const input = turnInputTokens(entry.message.usage);
    if (input > 0) {
      st.lastInputTokens = input;
      st.lastInputAt = typeof entry.timestamp === 'string' && entry.timestamp ? entry.timestamp : null;
      // Cleared by whichever record `lastInputTokens` takes, a sidechain one included: the mark describes that
      // figure, so it follows the figure. Which records the figure should take is a question of its own.
      st.compactedSinceLastTurn = false;
      st.lastModel = entry.message.model || null;
      // A sidechain entry in the main transcript is a subagent's request, not a change of the session's model,
      // and nothing inside the turn the switch was typed in is one either.
      if (st.lastModelSpec && st.lastModel && !entry.isSidechain && !st.specWaitsForTurnEnd
        && !specNamesModel(st.lastModelSpec, st.lastModel)) st.lastModelSpec = null;
      // A request runs inside a turn whatever started it — a prompt this reader did not count as one is still
      // a running turn, and a `/model` typed during it has to wait like any other.
      if (!entry.isSidechain) st.turnOpen = true;
    }
  }
  if (entry.type === 'system' && entry.subtype === 'turn_duration') {
    st.turnOpen = false;
    st.specWaitsForTurnEnd = false;
  }
  // Manual and automatic compactions write the same line (measured on 2.1.251–2.1.283). A sidechain's compaction
  // is a subagent's and says nothing about the session's window.
  if (entry.type === 'system' && entry.subtype === 'compact_boundary' && !entry.isSidechain && st.lastInputTokens > 0) {
    st.compactedSinceLastTurn = true;
  }
  if (entry.type === 'user' || entry.type === 'assistant' ||
      (entry.type === 'message' && (entry.role === 'user' || entry.role === 'assistant'))) {
    st.messageCount++;
  }
  const msg = entry.message;
  const text = typeof msg === 'string' ? msg : contentToText(msg?.content);
  if (entry.type === 'user' || (entry.type === 'message' && entry.role === 'user')) {
    // Only what the user wrote counts as a turn or a prompt (#706) — the same answer the conversation view's
    // pinned prompt asks for (#709), so the two cannot disagree about which line is the user's. Every `user`
    // line used to count: tool results (most of them), a subagent's report, a task's end, a skill's text.
    if (isUsersPrompt(entry)) {
      st.userMessageCount++;
      st.largestUserPromptWords = Math.max(st.largestUserPromptWords, countWords(text));
    }
    const spec = modelCommandSpec(text);
    if (spec !== null) { st.lastModelSpec = spec || null; st.specWaitsForTurnEnd = st.turnOpen; }
    else if (startsTurn(entry, text)) { st.turnOpen = true; st.specWaitsForTurnEnd = false; }
  }
  // The same command in its other form. A `/model` typed while a turn runs is written as a system entry
  // carrying the same markup — measured on CLI 2.1.272, where the same switch typed at an idle prompt is
  // still a user message. With nothing queued it was held back until the turn ended; with a prompt queued
  // it was written at once, inside the running turn, which is why it waits for that turn's end.
  if (entry.type === 'system' && entry.subtype === 'local_command' && typeof entry.content === 'string') {
    const spec = modelCommandSpec(entry.content);
    if (spec !== null) { st.lastModelSpec = spec || null; st.specWaitsForTurnEnd = st.turnOpen; }
  }
  if (!st.summary && (entry.type === 'user' || (entry.type === 'message' && entry.role === 'user'))) {
    // Skip local command messages (! prefix) — use the next real user message
    // `<local-command-stdout>` joined the list with the command rule below: a command that PRINTS writes
    // its output as the next user message, and taking that as the summary titles the session with the
    // CLI's own output — which a handoff heading would then present as what the user said.
    if (text && !/<bash-input>|<bash-stdout>|<local-command-caveat>|<local-command-stdout>/.test(text)) {
      // A slash command is not a prompt either (#229). The CLI writes `/clear` as its own user message,
      // one line of markup and nothing else, so a session that was just cleared was titled "/clear clear"
      // — the markup with its tags stripped — while its real first prompt sat in the very next message.
      // Measured against a live transcript: the caveat block and the command block are SEPARATE messages,
      // so the existing caveat test never saw this one.
      const cmd = commandOnlyText(text);
      if (cmd) {
        if (!st.commandSummary) st.commandSummary = cmd;
      } else {
        st.summary = text.slice(0, 120);
      }
    }
  }
}

/**
 * What a slice of a transcript's END says about the model (#754): the same fold `readSessionFile` runs, over
 * lines already read, so `<synthetic>` turns, zero-input turns and the `/model` forms are skipped and parsed
 * exactly as the row's `lastModel` / `lastModelSpec` are. On top of that, for a resume: a failed API call
 * (`isApiErrorMessage`) never names a model that ran, and a subagent's line (`isSidechain`) is not the
 * session's. Pure — it reads nothing; the caller hands it the text of a bounded tail.
 * Returns `{ lastModel, lastModelSpec, lastInputTokens }`.
 */
function readModelFromTail(text) {
  const st = createParseState();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== 'object' || entry.isSidechain || entry.isApiErrorMessage) continue;
    applyEntryLine(st, line);
  }
  return { lastModel: st.lastModel, lastModelSpec: st.lastModelSpec, lastInputTokens: st.lastInputTokens };
}

/** Assemble the session row from an accumulated parse state + fresh stat.
 *  Returns null when the state doesn't (yet) describe a valid session. */
function buildSessionRow(st, stat, filePath, folder, projectPath, opts, dailyMetrics, fullParse) {
  const fileBase = path.basename(filePath, '.jsonl');
  const isSubagent = Boolean(opts.parentSessionId);
  // A session whose only user message so far is the slash command that opened it still gets a row: it is
  // the one a `/clear` has just re-keyed onto, and a row that is not built is a row the sidebar drops on
  // the very event that created it (#229). The command stands in until the first real prompt arrives.
  const summary = st.summary || st.commandSummary;
  if (!summary || st.messageCount < 1) return null;

  // Which project this SESSION belongs to — not which project its folder stands for (#157). A session
  // that moved into a git worktree (or into another repo) follows the tree it is working in; one that
  // merely `cd`-ed into a subdirectory does not move at all, because the subdirectory's project root is
  // the same project. The folder keeps its own stable identity either way, so no sibling is dragged
  // along — which is what sank the first attempt at this.
  const rowProjectPath = sessionProjectPath(st.lastCwd, projectPath);
  // The cumulative changes aggregate (#870): always on a full parse (empty included, so a session that lost its edits
  // is replaced), on an incremental one only when something new was found.
  const changes = fullParse || st.changes.revision !== st.changesSent ? st.changes.toRow() : undefined;
  const activeMinutes = st.startedAt && st.lastEntryAt
    ? Math.max(0, Math.round((new Date(st.lastEntryAt) - new Date(st.startedAt)) / 60000))
    : 0;

  if (isSubagent) {
    // Sidechain marker must be present — otherwise the file lives under a
    // subagents/ directory but isn't actually a subagent transcript. Bail.
    if (!st.sidechainSeen) return null;
    let agentId = st.agentId;
    if (!agentId) {
      // Fall back to filename: agent-<id>.jsonl
      const m = fileBase.match(/^agent-(.+)$/);
      if (m) agentId = m[1];
    }
    if (!agentId) return null;
    const meta = readSubagentMeta(filePath) || {};
    const subagentType = meta.agentType || null;
    const description = meta.description || null;
    if (changes) st.changesSent = st.changes.revision;
    const searchTurns = st.turns.report(st.readTo);
    return {
      sessionId: subagentSessionId(opts.parentSessionId, agentId),
      source: filePath,
      folder, projectPath: rowProjectPath,
      summary: description || summary,
      firstPrompt: summary,
      created: stat.birthtime.toISOString(),
      modified: stat.mtime.toISOString(),
      fileSize: stat.size,
      messageCount: st.messageCount,
      slug: st.slug, customTitle: st.customTitle, aiTitle: st.aiTitle,
      parentSessionId: opts.parentSessionId,
      agentId,
      subagentType,
      description,
      dailyMetrics,
      ...(changes ? { changes } : {}),
      searchTurns,
    };
  }

  if (changes) st.changesSent = st.changes.revision;
  const searchTurns = st.turns.report(st.readTo);
  return {
    sessionId: fileBase, folder, projectPath: rowProjectPath,
    source: filePath,   // whose text the search index holds (#951); not stored in the row
    summary, firstPrompt: summary,
    created: stat.birthtime.toISOString(),
    modified: stat.mtime.toISOString(),
    fileSize: stat.size,
    messageCount: st.messageCount,
    slug: st.slug, customTitle: st.customTitle, aiTitle: st.aiTitle,
    userMessageCount: st.userMessageCount,
    largestUserPromptWords: st.largestUserPromptWords,
    startedAt: st.startedAt, lastEntryAt: st.lastEntryAt, activeMinutes,
    ...st.usageTotals,
    // The last turn's context and the model it ran on (#620).
    lastInputTokens: st.lastInputTokens || 0,
    compactedSinceLastTurn: !!st.compactedSinceLastTurn,
    lastInputAt: st.lastInputAt || null,
    lastModel: st.lastModel || null,
    lastModelSpec: st.lastModelSpec || null,
    // Fork lineage (#193): expose the RAW origin id. The Claude descriptor's resolveLineage turns it into
    // lineageParentId/lineageKind at the neutral sink — the parser does not stamp the shared field itself.
    // `parentSessionId` stays for Claude SUBAGENTS only.
    forkedFrom: st.forkedFrom || null,
    // Whether it was ever driven over the stream pipe (#658); `openerFor` decides who opens it.
    transport: st.transport || null,
    dailyMetrics,
    ...(changes ? { changes } : {}),
    searchTurns,
  };
}

/** Parse a single .jsonl file into a session object (or null if invalid).
 *  opts.parentSessionId — if set, treat as a subagent transcript and stamp the
 *  parent reference into the returned row.
 */
function readSessionFile(filePath, folder, projectPath, opts = {}) {
  try {
    const stat = fs.statSync(filePath);
    const buf = fs.readFileSync(filePath);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    const st = createParseState();
    st.subagent = Boolean(opts.parentSessionId);
    st.readTo = buf.lastIndexOf(0x0A) + 1;
    const cursor = createLineCursor(buf, 0);
    for (let i = 0; i < lines.length; i++) { cursor.index = i; applyEntryLine(st, lines[i], cursor); }
    // Same fallback as buildSessionRow's guard: a just-cleared session is only its command so far.
    if ((!st.summary && !st.commandSummary) || st.messageCount < 1) return null;

    const fallbackDate = stat.mtime.toISOString().slice(0, 10);
    const dailyMetrics = extractDailyMetrics(lines, fallbackDate);
    return buildSessionRow(st, stat, filePath, folder, projectPath, opts, dailyMetrics, true);
  } catch {
    return null;
  }
}

// ── When a session STARTED, without parsing it (#575) ────────────────────────
// The project register judges a tombstone by when a session BEGAN, not by when it last wrote: a CLI that
// was already running when its project was removed appends within seconds, and a recency would bring the
// project straight back. A removed project's folder is deliberately never parsed — its rows were purged
// and re-reading them would put them back — so that branch needs the start time WITHOUT a parse.
//
// A Claude transcript is appended in order, so the first line carrying a timestamp is when the session
// began. Only the HEAD is read, a fixed chunk rather than the whole file, because this runs against
// transcripts that reach hundreds of megabytes. Returns null when the head holds no timestamped entry —
// a header-only file is a session about to exist, not one that started at an unknown time.
const START_PROBE_BYTES = 64 * 1024;

function readSessionStartedAt(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(START_PROBE_BYTES);
    const n = fs.readSync(fd, buf, 0, START_PROBE_BYTES, 0);
    if (!n) return null;
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    // A head read of a file being written can land mid-line, and half a JSON object is not an entry. Only
    // a chunk that FILLED the buffer can have a truncated tail; a short read saw the file to its end.
    if (n === START_PROBE_BYTES) lines.pop();
    for (const line of lines) {
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || !entry.timestamp) continue;
      const t = new Date(entry.timestamp);
      if (!Number.isNaN(t.getTime())) return t.toISOString();
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

// ── Incremental read (perf #74) ──────────────────────────────────────────────
// Cost is NULL when the backend reports no money — an ABSENCE, not a zero (Claude never reports any).
// null+null must stay null, or a summed bucket draws a free day in the cost chart; a real number on
// either side sums, treating the missing side as 0.
function addCost(a, b) {
  if (a == null && b == null) return null;
  return (Number(a) || 0) + (Number(b) || 0);
}

// Merge a fresh extractDailyMetrics() result into a cumulative per-(date, HOUR, model) map so
// incremental chunks add onto previously-seen totals. The key MUST carry the hour (#200): keying on
// (date, model) alone collapsed every hour of a day into the first-seen one on the incremental path, so
// the #159 hourly grid got summed into the wrong bucket and the rest were lost. `bucketKey` is the same
// clock extractDailyMetrics buckets on, so a merged map is identical to one full extract of the same lines.
function mergeDailyMetrics(map, add) {
  for (const m of add) {
    const key = bucketKey(m.date, m.hour, m.model);
    const cur = map.get(key);
    if (!cur) {
      map.set(key, m);
      continue;
    }
    cur.messageCount += m.messageCount;
    cur.toolCallCount += m.toolCallCount;
    cur.inputTokens += m.inputTokens;
    cur.outputTokens += m.outputTokens;
    cur.cacheReadTokens += m.cacheReadTokens;
    cur.cacheCreationTokens += m.cacheCreationTokens;
    cur.estimatedCostUsd = addCost(cur.estimatedCostUsd, m.estimatedCostUsd);
    cur.actualCostUsd = addCost(cur.actualCostUsd, m.actualCostUsd);
  }
}

// Fingerprint length for rewrite detection: the last N consumed bytes are
// remembered and re-checked before every delta read.
const INCREMENTAL_TAIL_CHECK = 32;

/** Incremental variant of readSessionFile for the watcher hot path. Instead of
 *  re-reading the whole transcript on every append (catastrophic for a live
 *  200+ MB session), it retains the parse state + a byte offset between calls
 *  and only reads the newly-appended bytes. Offsets always land on line
 *  boundaries: a partial trailing line is left unconsumed and re-read on the
 *  next call, so mid-write captures can't corrupt the state.
 *
 *  Rewrite detection: a file that shrank, or whose last consumed bytes no
 *  longer match the remembered fingerprint (in-place rewrite, e.g. a title
 *  edit), is fully re-read. A rewrite that changes neither size direction nor
 *  those tail bytes goes undetected — vanishingly unlikely for JSONL.
 *
 *  `prev` is the opaque `{ offset, tail, state, metrics }` returned as `next`
 *  by an earlier call (or null for the first read → full read). Only
 *  divergence from a fresh full read: timestamp-less lines keep the fallback
 *  date of the chunk that first read them (rare, cosmetic).
 *
 *  `opts.forceChanges` puts the cumulative `changes` into the row even when nothing moved: the caller has no stored
 *  row for this file (it was dropped while this memo lived), and the memo's "already sent" says nothing about the DB (#870).
 *  The memo cannot give `searchTurns` again (#951: it holds no closed turn), so the file is read in full then, unless the
 *  caller says `turnsAsDelta`: it was told so before and still has no row (`createFullReadGate` in ../turn-text.js).
 *  Returns { session, next } or null when the file isn't (yet) a valid session.
 */
function readSessionFileIncremental(filePath, folder, projectPath, opts = {}, prev = null) {
  try {
    const stat = fs.statSync(filePath);
    const fallbackDate = stat.mtime.toISOString().slice(0, 10);

    const readAgain = opts.forceChanges === true && opts.turnsAsDelta !== true && prev && prev.state.turns.reported;
    if (prev && !readAgain && prev.offset > 0 && stat.size >= prev.offset) {
      const fd = fs.openSync(filePath, 'r');
      let tailOk = false;
      let buf = null;
      let n = 0;
      try {
        // Verify the remembered fingerprint before trusting the offset.
        const checkLen = Math.min(INCREMENTAL_TAIL_CHECK, prev.offset);
        const check = Buffer.alloc(checkLen);
        const cn = fs.readSync(fd, check, 0, checkLen, prev.offset - checkLen);
        tailOk = cn === checkLen && prev.tail && check.equals(prev.tail);
        if (tailOk && stat.size > prev.offset) {
          buf = Buffer.alloc(stat.size - prev.offset);
          n = fs.readSync(fd, buf, 0, buf.length, prev.offset);
        }
      } finally {
        fs.closeSync(fd);
      }

      if (tailOk) {
        const lastNl = n > 0 ? buf.lastIndexOf(0x0A, n - 1) : -1;
        if (lastNl === -1) {
          // No new bytes, or only a partial line so far — rebuild the row so
          // stat-derived fields stay fresh; the partial line is consumed next time.
          const session = buildSessionRow(prev.state, stat, filePath, folder, projectPath, opts, Array.from(prev.metrics.values()), opts.forceChanges === true);
          return session ? { session, next: prev } : null;
        }
        const consumed = buf.subarray(0, lastNl + 1);
        const lines = consumed.toString('utf8').split('\n').filter(Boolean);
        const cursor = createLineCursor(consumed, prev.offset);
        prev.state.readTo = prev.offset + lastNl + 1;
        for (let i = 0; i < lines.length; i++) { cursor.index = i; applyEntryLine(prev.state, lines[i], cursor); }
        mergeDailyMetrics(prev.metrics, extractDailyMetrics(lines, fallbackDate));
        const next = {
          offset: prev.offset + lastNl + 1,
          tail: incrementalTail(prev.tail, consumed),
          state: prev.state,
          metrics: prev.metrics,
        };
        const session = buildSessionRow(next.state, stat, filePath, folder, projectPath, opts, Array.from(next.metrics.values()), opts.forceChanges === true);
        return session ? { session, next } : null;
      }
      // Fingerprint mismatch: fall through to the full read below.
    }

    // Full (re)read: no prior state, file shrank, in-place rewrite detected, or a caller that lost the row.
    const fbuf = fs.readFileSync(filePath);
    const consumed = fbuf.lastIndexOf(0x0A) + 1; // 0 when no complete line exists yet
    const lines = fbuf.toString('utf8', 0, consumed).split('\n').filter(Boolean);
    const st = createParseState();
    st.subagent = Boolean(opts.parentSessionId);
    st.readTo = consumed;
    const cursor = createLineCursor(fbuf, 0);
    for (let i = 0; i < lines.length; i++) { cursor.index = i; applyEntryLine(st, lines[i], cursor); }
    const metrics = new Map();
    mergeDailyMetrics(metrics, extractDailyMetrics(lines, fallbackDate));
    const session = buildSessionRow(st, stat, filePath, folder, projectPath, opts, Array.from(metrics.values()), true);
    if (!session) return null;
    const next = {
      offset: consumed,
      tail: incrementalTail(null, fbuf.subarray(0, consumed)),
      state: st,
      metrics,
    };
    return { session, next };
  } catch {
    return null;
  }
}

/** New fingerprint after consuming `chunk`: the last INCREMENTAL_TAIL_CHECK
 *  bytes of prevTail+chunk, copied so no large parent buffer is retained. */
function incrementalTail(prevTail, chunk) {
  if (chunk.length >= INCREMENTAL_TAIL_CHECK || !prevTail) {
    return Buffer.from(chunk.subarray(Math.max(0, chunk.length - INCREMENTAL_TAIL_CHECK)));
  }
  const joined = Buffer.concat([prevTail, chunk]);
  return Buffer.from(joined.subarray(Math.max(0, joined.length - INCREMENTAL_TAIL_CHECK)));
}

/** Enumerate every jsonl in a project folder: top-level sessions plus any
 *  subagent transcripts under <folder>/<parentSessionId>/subagents/*.jsonl
 *  (or directly under <folder>/<parentSessionId>/*.jsonl for legacy layouts).
 *  Returns [{ filePath, sessionId, parentSessionId|null }]. */
function enumerateSessionFiles(folderPath) {
  const out = [];
  let topEntries;
  try {
    topEntries = fs.readdirSync(folderPath, { withFileTypes: true });
  } catch { return out; }

  // Top-level .jsonl files = ordinary sessions
  for (const e of topEntries) {
    if (e.isFile() && e.name.endsWith('.jsonl')) {
      out.push({
        filePath: path.join(folderPath, e.name),
        sessionId: path.basename(e.name, '.jsonl'),
        parentSessionId: null,
      });
    }
  }

  // UUID subdirs may hold subagent transcripts
  for (const e of topEntries) {
    if (!e.isDirectory()) continue;
    const parentSessionId = e.name;
    const subDir = path.join(folderPath, parentSessionId);
    // Preferred layout: subagents/ subfolder
    const subagentsDir = path.join(subDir, 'subagents');
    try {
      if (fs.statSync(subagentsDir).isDirectory()) {
        for (const f of fs.readdirSync(subagentsDir)) {
          if (!f.endsWith('.jsonl')) continue;
          out.push({
            filePath: path.join(subagentsDir, f),
            sessionId: path.basename(f, '.jsonl'),
            parentSessionId,
          });
        }
        continue;
      }
    } catch {}
    // Fallback: jsonl directly in the UUID dir (older CLI versions)
    try {
      for (const f of fs.readdirSync(subDir)) {
        if (!f.endsWith('.jsonl')) continue;
        out.push({
          filePath: path.join(subDir, f),
          sessionId: path.basename(f, '.jsonl'),
          parentSessionId,
        });
      }
    } catch {}
  }

  return out;
}

module.exports = { shellPreface, shellPrefaceBlocks, shellOutputText, PARSER_SCHEMA_VERSION, readSessionFile, readSessionStartedAt, readSessionFileIncremental, subagentSessionId, resolveJsonlPath, readSubagentMeta, enumerateSessionFiles, extractDailyMetrics, isToolResultOnly, commandOnlyText, typedCommand, localCommandOutput, isUsersPrompt, openedWithCommand, readModelFromTail, modelCommandSpec };
