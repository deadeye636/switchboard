'use strict';
// backends/codex/turn-digest.js — a Codex rollout as NEUTRAL messages (#507, the `readTurnDigest` hook).
//
// Same contract as Claude's reader: the grammar stays here, grouping and caps are the core's
// (`src/session/turn-view.js`). One async read of at most MAX_TAIL_BYTES from the END of the rollout through
// `readFileTailAsync`, never the whole file and never a synchronous fs call. `partial` is the tail's, and true
// as well when `maxMessages` left older messages out.
//
// Measured over a real rollout store: the conversation is the `response_item` lines whose payload is a
// `message` (role user | assistant | developer) and whose tool calls are `function_call` / `custom_tool_call`
// items of their own, between the messages. Reasoning, tool outputs, `event_msg`, `turn_context` and every
// kind not named here are skipped, never guessed. The developer role and the injected user context (AGENTS.md,
// environment block, a stopped turn, a skill's text) are not the user's words — the parser's own test decides
// that, so a rollout's preamble is no turn 0.
const fileStore = require('../file-store');
const { messageText, looksLikeInjectedContext } = require('./parser');

// The user's own `!` line: `<user_shell_command>` around a `<command>` and a `<result>`. Only the command is the user's text; what
// it printed is tool output. Text behind the block is kept; the LAST closing tag ends it, so that output which holds one cannot
// leak. UNMEASURED: no such line in the store this was written against, the shape is the flow reader's.
// Asked of a part's start, so a prompt that mentions the tag stays whole.
const SHELL_LINE = /^\s*<user_shell_command>\s*<command>([\s\S]*?)<\/command>\s*(?:<result>|<\/user_shell_command>)/;
const SHELL_END = '</user_shell_command>';
function shellLineText(text) {
  const m = SHELL_LINE.exec(text);
  if (!m) return text;
  const end = text.lastIndexOf(SHELL_END);
  return [m[1].trim(), end < 0 ? '' : text.slice(end + SHELL_END.length).trim()].filter(Boolean).join(' ');
}

/** The same in the search text from before #951: the block without its result, also where the text was cut inside it. */
const dropPrinted = (text) => text.replace(/(<user_shell_command>\s*<command>[\s\S]*?<\/command>)\s*<result>[\s\S]*?(?:<\/user_shell_command>|$)/g, '$1');

function userText(payload) {
  if (typeof payload.content === 'string') return shellLineText(payload.content);
  return messageText({ content: Array.isArray(payload.content) ? payload.content.map(c => (c && typeof c.text === 'string' ? { text: shellLineText(c.text) } : c)) : [] });
}

function messageOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const p = entry.payload;
  if (entry.type !== 'response_item' || !p || typeof p !== 'object') return null;
  if (p.type === 'function_call' || p.type === 'custom_tool_call') {
    return typeof p.name === 'string' && p.name
      ? { role: 'assistant', text: '', at: entry.timestamp, tools: [p.name] }
      : null;
  }
  if (p.type !== 'message') return null;
  const text = messageText(p).trim();
  if (!text) return null;
  if (p.role === 'user') {
    if (looksLikeInjectedContext(text)) return null;
    const said = userText(p).trim();
    return said ? { role: 'user', text: said, at: entry.timestamp } : null;
  }
  if (p.role === 'assistant') return { role: 'assistant', text, at: entry.timestamp };
  return null;
}

/** The neutral messages of a tail window, oldest first. Lines that are not JSON are skipped. */
function messagesFromTail(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    if (!raw.trim()) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch { continue; }
    const m = messageOf(entry);
    if (m) out.push(m);
  }
  return out;
}

/**
 * @param {string|null} file the rollout's path
 * @param {{ maxMessages?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ messages: Array, partial: boolean }|null>} null when the file is missing or unreadable
 */
async function readTurnDigest(file, opts = {}) {
  const { maxMessages, signal } = opts || {};
  if (!file || (signal && signal.aborted)) return null;
  let tail;
  try { tail = await fileStore.readFileTailAsync(file, fileStore.MAX_TAIL_BYTES); } catch { return null; }
  if (signal && signal.aborted) return null;
  let messages = messagesFromTail(tail.text);
  const cap = Math.floor(Number(maxMessages));
  let partial = tail.partial === true;
  if (Number.isFinite(cap) && cap > 0 && messages.length > cap) {
    messages = messages.slice(messages.length - cap);
    partial = true;   // older messages were left out here, whatever the window held
  }
  return { messages, partial };
}

module.exports = { dropPrinted, readTurnDigest, messagesFromTail, messageOf };
