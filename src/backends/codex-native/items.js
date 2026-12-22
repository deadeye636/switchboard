// backends/codex-native/items.js — a Codex `ThreadItem` as the entries the conversation view draws (#734, spec 49 P1).
//
// One mapping, for an item that happens now and for the same item listed afterwards, so a conversation reads the same
// live and reopened (measured: `thread/items/list` gives the items the notifications gave, `docs/backend-formats.md`).
// The entries are the shape the viewer already draws — text, a call, its result — in the viewer's own words for a command
// and an edit; the renderer learns no Codex item.
//
// A call is TWO entries, because it happens in two moments: the call when it starts and its result when it ends. `callOf`
// and `resultOf` answer one each, `entriesOf` both. Each entry has a `uuid` that is the item's id, the result's with a
// mark, which is how a view that loads the conversation while it runs tells a repeat from something new.
'use strict';

const { documentElement } = require('../document-ref');

const iso = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined);

function messageEntry(uuid, at, role, content, extra) {
  const timestamp = iso(at);
  return { type: 'message', uuid, ...(timestamp ? { timestamp } : {}), message: { role, content }, ...extra };
}

function noteEntry(uuid, at, label, detail = '') {
  const timestamp = iso(at);
  return { type: 'transcript-meta', uuid, ...(timestamp ? { timestamp } : {}), icon: 'i', label, detail, content: '' };
}

// --- What the user and the agent said ---

const DATA_URL = /^data:([\w.+-]+\/[\w.+-]+);base64,(.+)$/s;

function inputBlock(part) {
  switch (part && part.type) {
    case 'text': return part.text ? { type: 'text', text: part.text } : null;
    case 'image': {
      const m = DATA_URL.exec(part.url || '');
      return m ? { type: 'image', source: { media_type: m[1], data: m[2] } } : { type: 'text', text: '[Image]' };
    }
    case 'localImage': return { type: 'text', text: '[Image]' };
    case 'skill': return { type: 'text', text: `$${part.name}` };
    case 'mention': return { type: 'text', text: `@${part.name}` };
    default: return null;
  }
}

/** The text of a `reasoning` item: what Codex summarises of it, else what it thought. */
function reasoningText(item) {
  const parts = item.summary && item.summary.length ? item.summary : item.content || [];
  return parts.filter(Boolean).join('\n\n');
}

// --- Calls ---

// The command somebody would have typed. Codex runs it through a shell and reports the whole line, the shell's path
// included. `commandActions` is what it made of that line: a single one of the type `unknown` is the command as it was
// given, while the other types are a reading of it (a file read, a search) that need not be the whole of it.
const SHELL_LINE = /^"?(?:[^"']*[\\/])?(?:(?:ba|z|da|k)?sh|pwsh|powershell)(?:\.exe)?"?(?: -NoProfile)? -(?:Command|lc|c) '([^']*)'$/;
function commandText(item) {
  const actions = item.commandActions || [];
  if (actions.length === 1 && actions[0].type === 'unknown' && actions[0].command) return actions[0].command;
  const m = SHELL_LINE.exec(item.command || '');
  return m ? m[1] : item.command;
}

// A change to a file that exists, as what was there and what is there now. The diff is hunks; a hunk's own header says
// nothing to a reader, so a mark stands between two. A rename adds a line of its own behind the hunks.
const HUNK_GAP = '…';
function editInput(change) {
  const before = [];
  const after = [];
  const to = change.kind && change.kind.move_path;
  const diff = String(change.diff || '');
  for (const line of (to ? diff.replace(/(?:^|\n+)Moved to: [^\n]*$/, '') : diff).replace(/\n$/, '').split('\n')) {
    if (line.startsWith('@@')) {
      if (before.length || after.length) { before.push(HUNK_GAP); after.push(HUNK_GAP); }
    } else if (!line) continue; // a line of the file has its mark, an empty one included
    else if (line.startsWith('-')) before.push(line.slice(1));
    else if (line.startsWith('+')) after.push(line.slice(1));
    else if (!line.startsWith('\\')) { before.push(line.slice(1)); after.push(line.slice(1)); } // `\ No newline at end of file`
  }
  // The viewer shows the end of a path, so the old name goes there, without its folders.
  const file_path = to ? `${to} (was ${change.path.split(/[\\/]/).pop()})` : change.path;
  return before.length || after.length ? { file_path, old_string: before.join('\n'), new_string: after.join('\n') } : { file_path };
}

function changeCall(change) {
  switch (change.kind && change.kind.type) {
    case 'add': return { name: 'Write', input: { file_path: change.path, content: change.diff } };
    case 'delete': return { name: 'Delete', input: { file_path: change.path } };
    default: return { name: 'Edit', input: editInput(change) };
  }
}

const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : value === undefined || value === null ? {} : { arguments: value });

// The calls of an item, as the viewer names them. One patch may touch several files, each drawn as a call of its own; the
// first has the item's id, which is the id everything said about the item later goes by.
function callsOf(item) {
  const one = (name, input) => [{ id: item.id, name, input }];
  switch (item.type) {
    case 'commandExecution': return one('Bash', { command: commandText(item) });
    case 'fileChange': return (item.changes || []).map((c, i) => ({ id: i ? `${item.id}#${i}` : item.id, ...changeCall(c) }));
    case 'mcpToolCall': return one(`mcp__${item.server}__${item.tool}`, asObject(item.arguments));
    case 'dynamicToolCall': return one(item.tool, asObject(item.arguments));
    case 'collabAgentToolCall': return one(item.tool, item.prompt ? { prompt: item.prompt } : {});
    default: return [];
  }
}

function contentBlock(part) {
  if (!part || typeof part !== 'object') return null;
  const url = part.type === 'inputImage' ? DATA_URL.exec(part.imageUrl || '') : null;
  if (url) return { type: 'image', source: { media_type: url[1], data: url[2] } };
  if (part.type === 'image' && part.data) return { type: 'image', source: { media_type: part.mimeType || 'image/png', data: part.data } };
  if (typeof part.text === 'string') return { type: 'text', text: part.text };
  return null;
}
const blocks = (parts) => (Array.isArray(parts) ? parts : []).map(contentBlock).filter(Boolean);

// A tool server's call under approval mode `never` fails before any question is asked (measured, spec 49), with Codex' own
// sentence. It is kept, and the app's words follow it, so the user sees why and where the setting is.
const NEVER_POLICY = /approval policy is never/i;
const neverNote = (message) => {
  const text = String(message === undefined || message === null ? '' : message);
  return NEVER_POLICY.test(text)
    ? `${text}\nSwitchboard did not stop it: this session's Approval is "never", so no call to a tool server is allowed, the app's own servers included. Start a session with Approval set to "on-request" to be asked for each call.`
    : text;
};

// What came of it: `{ text }` or `{ content }`, beside `failed`.
function outcomeOf(item) {
  if (item.status === 'declined') return { text: 'Declined.', failed: true };
  const failed = item.status === 'failed' || item.status === 'interrupted';
  switch (item.type) {
    case 'commandExecution': {
      const output = String(item.aggregatedOutput || '').replace(/\r\n/g, '\n').replace(/\n$/, '');
      return { text: [output, item.exitCode ? `[exit ${item.exitCode}]` : ''].filter(Boolean).join('\n'), failed };
    }
    case 'fileChange': return { text: failed ? 'The change could not be applied.' : 'Applied.', failed };
    case 'mcpToolCall': {
      if (item.error) return { text: neverNote(item.error.message), failed: true };
      const { content, structuredContent } = item.result || {};
      const drawn = blocks(content);
      return drawn.length || !structuredContent ? { content: drawn, failed } : { text: JSON.stringify(structuredContent, null, 2), failed };
    }
    case 'dynamicToolCall': return { content: blocks(item.contentItems), failed: failed || item.success === false };
    case 'collabAgentToolCall':
      return { text: Object.values(item.agentsStates || {}).map(a => a && a.message).filter(Boolean).join('\n\n'), failed };
    default: return null;
  }
}

/** The entry for a call as it starts, or null when the item is no call. */
function callOf(item, { startedAtMs } = {}) {
  const calls = callsOf(item);
  if (!calls.length) return null;
  return messageEntry(item.id, startedAtMs || item.startedAtMs, 'assistant', calls.map(c => ({ type: 'tool_use', ...c })));
}

/** The entry for what came of a call, or null when the item is no call. */
function resultOf(item, { completedAtMs } = {}) {
  const calls = callsOf(item);
  const outcome = calls.length ? outcomeOf(item) : null;
  if (!outcome) return null;
  const content = calls.map(c => ({ type: 'tool_result', tool_use_id: c.id, content: outcome.content || outcome.text || '', is_error: outcome.failed }));
  return messageEntry(`${item.id}:result`, completedAtMs || item.completedAtMs, 'user', content);
}

/** How a call ended, in the word the running-tool line takes. */
function callStatus(item) {
  const outcome = outcomeOf(item);
  return outcome && outcome.failed ? 'error' : 'done';
}

// --- Agents and pictures (#932) ---

// An agent this one started, by the path Codex names it with (`/root/<name>`, a nested one `/root/<name>/<name>`). Codex
// gives one item when it starts and another when it ends, and none for the call that did it; what is asked of a running one
// is an item too. The agent's own conversation is a thread of its own and is not drawn here.
const AGENT_SAID = { started: 'started', completed: 'finished', interacted: 'got a message', interrupted: 'was interrupted' };
function agentNote(item, at) {
  const name = String(item.agentPath || '').replace(/^\/root\//, '') || 'agent';
  const said = AGENT_SAID[item.kind] || String(item.kind || '');
  return noteEntry(item.id, at, `Agent ${name} ${said}`.trim(), [item.model, item.reasoningEffort].filter(Boolean).join(', '));
}

const PICTURE_TYPES = [['iVBORw0KGgo', 'image/png'], ['/9j/', 'image/jpeg'], ['UklGR', 'image/webp'], ['R0lGOD', 'image/gif']];

// A picture Codex generated: the file it saved, as a card, and the picture itself where the item holds it. Read from the schema:
// only Codex' own service makes one. Drawn when it is over, because its prompt is known only then.
// Its state is a word of the service's, not one of the calls' own, so anything without an outcome is still being made: drawn as
// finished, its entries would stand in the view under the keys the real ones come with.
function pictureEntries(item, at) {
  const failed = !!item.failure || item.status === 'failed';
  if (!failed && item.status !== 'completed' && !item.result && !item.fileId && !item.savedPath && !item.imageRef) return [];
  const content = [];
  if (failed) {
    const limit = item.failure && item.failure.type === 'usageLimitExceeded';
    content.push({ type: 'text', text: limit ? 'No picture was generated: the usage limit is reached.' : 'No picture was generated.' });
  } else {
    const data = typeof item.result === 'string' ? item.result.replace(/^data:[^,]*,/, '') : '';
    const type = PICTURE_TYPES.find(([start]) => data.startsWith(start));
    const file = documentElement({ path: item.savedPath, kind: 'image', pages: type ? 1 : 0 });
    if (file) content.push(file);
    if (type) content.push({ type: 'image', source: { media_type: type[1], data } });
    if (!content.length) content.push({ type: 'text', text: '[Image]' });
  }
  return [
    messageEntry(item.id, at, 'assistant', [{ type: 'tool_use', id: item.id, name: 'ImageGeneration', input: item.revisedPrompt ? { prompt: item.revisedPrompt } : {} }]),
    messageEntry(`${item.id}:result`, at, 'user', [{ type: 'tool_result', tool_use_id: item.id, content, is_error: failed }]),
  ];
}

// What a web call did. Its query is known only when it is over; for a page it opened, Codex writes the address there.
function webCall(item) {
  const { type, url, pattern } = item.action || {};
  if (type === 'openPage' && url) return { name: 'WebFetch', input: { url } };
  if (type === 'findInPage' && url) return { name: 'WebFetch', input: { url, ...(pattern ? { pattern } : {}) } };
  return { name: 'WebSearch', input: { query: item.query } };
}

/**
 * Everything a finished item is drawn as, in order; an item the view has nothing for is none. `times` is what came with
 * the item (`{ startedAtMs, completedAtMs }`): a newer Codex writes both into the item as well.
 */
function entriesOf(item, times = {}) {
  if (!item || !item.id) return [];
  // Listed while it runs, or left behind by a process that ended in the middle of it: there is no result to draw.
  if (item.status === 'inProgress') return [callOf(item, times)].filter(Boolean);
  const at = times.completedAtMs || item.completedAtMs;
  switch (item.type) {
    case 'userMessage': {
      const content = (item.content || []).map(inputBlock).filter(Boolean);
      return content.length ? [messageEntry(item.id, at, 'user', content, { prompt: true })] : [];
    }
    case 'agentMessage': case 'plan':
      return item.text ? [messageEntry(item.id, at, 'assistant', [{ type: 'text', text: item.text }])] : [];
    case 'reasoning': {
      const thinking = reasoningText(item);
      return thinking ? [messageEntry(item.id, at, 'assistant', [{ type: 'thinking', thinking }])] : [];
    }
    case 'contextCompaction': return [noteEntry(item.id, at, 'Conversation compacted')];
    // What it found is not in the item (`results` was null in every one measured).
    case 'webSearch': return [messageEntry(item.id, at, 'assistant', [{ type: 'tool_use', id: item.id, ...webCall(item) }])];
    case 'subAgentActivity': return [agentNote(item, at)];
    case 'imageGeneration': return pictureEntries(item, at);
    case 'imageView': return [messageEntry(item.id, at, 'assistant', [{ type: 'tool_use', id: item.id, name: 'Read', input: { file_path: item.path } }])];
    default: return [callOf(item, times), resultOf(item, times)].filter(Boolean);
  }
}

// --- While it streams ---

/** The entry for what is being written right now: `streams` is `[{ kind: 'text' | 'thinking', text }]`, in order. */
function partialEntry(streams) {
  const content = streams.filter(s => s.text).map(s => (s.kind === 'thinking' ? { type: 'thinking', thinking: s.text } : { type: 'text', text: s.text }));
  return content.length ? { type: 'message', message: { role: 'assistant', content } } : null;
}

// --- About an entry ---

const entryKey = (entry) => (entry && entry.uuid) || null;

/** The text of something the agent said, or null for anything else; a message a failure cut off (`_failed`) is none. */
function assistantTextOf(entry) {
  const m = entry && entry.type === 'message' ? entry.message : null;
  if (!m || entry._failed || m.role !== 'assistant' || !Array.isArray(m.content)) return null;
  const text = m.content.filter(b => b && b.type === 'text').map(b => b.text).join('\n').trim();
  return text || null;
}

module.exports = { entriesOf, noteEntry, callOf, resultOf, callStatus, partialEntry, entryKey, assistantTextOf };
