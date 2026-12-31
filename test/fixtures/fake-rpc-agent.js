// A stand-in for `pi --mode rpc` (#568): reads one JSON command per line, answers the way Pi 0.84.4 was
// measured to answer, and plays one short turn per prompt. Used by test/agent-rpc.test.js so the pipe, the
// framing and the exit path are exercised against a real child process rather than a mock of one.
'use strict';

const { ASK_PREFIX, DISMISS_PREFIX, STATS_PREFIX, EXPORT_PREFIX, COPY_PREFIX, SHELL_PREFIX, TREE_PREFIX, NAVIGATED_PREFIX, NAVIGATE_COMMAND, COMPLETE_COMMAND, COMPLETIONS_PREFIX } = require('../../src/backends/pi-native/session-commands');

let SESSION_ID = 'fake-session';
const messages = [];
let buf = '';
let runningBash = null;   // { id, printed } of a shell line waiting to be stopped

function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

let waitingForStop = false;
let openTurn = null; // { text, begun } of a `hold …` turn that has not ended
let compacting = false;

// The queue of Pi 1.11.0 (#995, from its source): `queue_update` carries the complete lists after every change and comes
// before the answer to a steer; `clear_queue` empties both. An abort leaves it alone. A line `/skill:x` is held expanded.
// No commands of Pi's, for the tests: `deliver` hands the first steer over, `extension_queue` is an extension's message,
// `steer_mode` makes the next steers be refused, `clear_mode` holds the clear's answer back until `clear_now`,
// `move_to` is another conversation, whose queue is a new one and which says nothing about the old.
let steering = [];   // { text, images }
let followUp = [];
let refuseSteers = false;
let holdClear = false;
let heldClear = null;
const queueUpdate = () => out({ type: 'queue_update', steering: steering.map(s => s.text), followUp: [...followUp] });
function clearQueue(id) {
  const data = { steering: steering.map(s => s.text), followUp };
  steering = [];
  followUp = [];
  queueUpdate();
  out({ id, type: 'response', command: 'clear_queue', success: true, data });
}

function turn(text) {
  beginTurn(text);
  endTurn(text);
}

function finishOpenTurn() {
  if (!openTurn) return;
  const { text, begun } = openTurn;
  openTurn = null;
  if (!begun) beginTurn(text);
  endTurn(text);
}

const userSaid = (text) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 });
function beginTurn(text) {
  out({ type: 'agent_start' });
  out({ type: 'message_start', message: userSaid(text) });
  out({ type: 'message_end', message: userSaid(text) });
}
function endTurn(text) {
  const user = userSaid(text);
  const assistant = { role: 'assistant', content: [{ type: 'text', text: 'pong' }], stopReason: 'stop', timestamp: 2, usage: { input: 10, cacheRead: 0, cacheWrite: 100 } };
  out({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: 2 } });
  out({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
  out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'po' } });
  out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'ng' } });
  out({ type: 'message_end', message: assistant });
  messages.push(user, assistant);
  out({ type: 'agent_end', messages: [user, assistant] });
  out({ type: 'agent_settled' });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const cmd = JSON.parse(line);
    switch (cmd.type) {
      case 'get_state':
        out({ id: cmd.id, type: 'response', command: 'get_state', success: true, data: { sessionId: SESSION_ID, isStreaming: false } });
        break;
      case 'get_messages':
        out({ id: cmd.id, type: 'response', command: 'get_messages', success: true, data: { messages } });
        break;
      case 'get_commands':
        out({ id: cmd.id, type: 'response', command: 'get_commands', success: true, data: { commands: [
          { name: 'model', description: 'Switch the model', source: 'extension' },
          { name: COMPLETE_COMMAND, description: 'internal', source: 'extension' },
          { name: 'fix-tests', description: 'Fix failing tests', source: 'prompt', location: 'project' },
          { name: 'skill:search', description: 'Search the web', source: 'skill' },
        ] } });
        break;
      case 'compact':
        // As measured on Pi 1.1.0: no turn edges, the answer comes when it is over, and a refused one still sends both events.
        out({ type: 'compaction_start' });
        if (!messages.length) {
          out({ type: 'compaction_end', aborted: false, willRetry: false });
          out({ id: cmd.id, type: 'response', command: 'compact', success: false, error: 'Nothing to compact (session too small)' });
          break;
        }
        compacting = true;
        setTimeout(() => {
          compacting = false;
          const result = { summary: 'short', firstKeptEntryId: 'x', tokensBefore: 10, estimatedTokensAfter: 5 };
          out({ type: 'compaction_end', aborted: false, willRetry: false, result });
          out({ id: cmd.id, type: 'response', command: 'compact', success: true, data: result });
        }, 150);
        break;
      case 'prompt':
        if (compacting) { out({ id: cmd.id, type: 'response', command: 'prompt', success: false, error: 'Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.' }); break; }
        // A submit the runtime refuses (#648): nothing runs, and only the response says so.
        if (cmd.message === 'refuse me') { out({ id: cmd.id, type: 'response', command: 'prompt', success: false, error: 'not now' }); break; }
        if (cmd.message.startsWith('/' + NAVIGATE_COMMAND + ' ')) {
          // The branch move (#646): the command is detached, so Pi answers the prompt first and the word
          // about the move follows. Moving onto the first reply leaves one turn; picking the second user
          // message hands its text back.
          const req = JSON.parse(cmd.message.slice(NAVIGATE_COMMAND.length + 2));
          out({ id: cmd.id, type: 'response', command: 'prompt', success: true });
          const known = { a1: '', u2: messages[2] ? messages[2].content[0].text : '' };
          setTimeout(() => {
            if (!(req.target in known)) {
              out({ type: 'extension_ui_request', id: 'nv', method: 'notify', message: NAVIGATED_PREFIX + JSON.stringify({ token: req.token, ok: false, error: 'That point is no longer in the session.' }) });
              return;
            }
            messages.splice(2);
            out({ type: 'extension_ui_request', id: 'nv', method: 'notify', message: NAVIGATED_PREFIX + JSON.stringify({ token: req.token, ok: true, summarized: req.summarize, draft: known[req.target] }) });
          }, 5);
          break;
        }
        if (cmd.message.startsWith('/' + COMPLETE_COMMAND + ' ')) {
          // As measured: the extension command says its answer, THEN Pi answers the prompt.
          const req = JSON.parse(cmd.message.slice(COMPLETE_COMMAND.length + 2));
          out({ type: 'extension_ui_request', id: 'c-' + req.token, method: 'notify', message: COMPLETIONS_PREFIX + JSON.stringify({ token: req.token, items: [{ value: 'openai-codex/gpt-5.6-sol', description: 'GPT 5.6 (current)' }] }) });
          out({ id: cmd.id, type: 'response', command: 'prompt', success: true });
          break;
        }
        out({ id: cmd.id, type: 'response', command: 'prompt', success: true, data: { disposition: cmd.message === 'handled line' || cmd.message === 'command ask' || cmd.message.startsWith('/') ? 'handled' : 'started' } });
        if (cmd.message === 'handled line' || cmd.message === 'no turn') {
          // A command took the line, or a turn was promised and never begins.
        } else if (cmd.message.startsWith('hold ')) {
          // A turn that runs until the test ends it (`finish_turn`, no command of Pi's) or stops it (#980). An ordinary one
          // is written whole with the answer to its prompt, so it can be over before the test does the next thing.
          // `hold the start` is the gap before a turn begins: the answer is out, and nothing else until then.
          openTurn = { text: cmd.message, begun: cmd.message !== 'hold the start' };
          if (openTurn.begun) beginTurn(openTurn.text);
        } else if (cmd.message === 'slow start') {
          // The gap the core has to hold a prompt across: the answer is out, and the turn has not begun.
          setTimeout(() => turn(cmd.message), 150);
        } else if (cmd.message === 'ask me') {
          out({ type: 'extension_ui_request', id: 'q1', method: 'select', title: 'Allow bash?', options: ['Allow once', 'Refuse'] });
        } else if (cmd.message === 'command ask') {
          // A question one of pi-native's own commands asks (#642): outside any run, and marked as such.
          out({ type: 'extension_ui_request', id: 'c1', method: 'select', title: ASK_PREFIX + JSON.stringify({ title: 'Pick', token: 't1' }), options: ['a', 'b'] });
        } else if (cmd.message === '/session') {
          // As measured for the completion command above: the extension command says its word, THEN Pi
          // answers the prompt. The word carries no figures — the client asks for those itself (#643).
          out({ type: 'extension_ui_request', id: 'n2', method: 'notify', message: STATS_PREFIX });
        } else if (cmd.message.startsWith('/export')) {
          // Same shape again: the command says what was typed after it and nothing more.
          out({ type: 'extension_ui_request', id: 'n3', method: 'notify', message: EXPORT_PREFIX + JSON.stringify({ args: cmd.message.slice('/export'.length).trim() }) });
        } else if (cmd.message === '/tree') {
          out({ type: 'extension_ui_request', id: 'n6', method: 'notify', message: TREE_PREFIX });
        } else if (cmd.message === '/copy') {
          out({ type: 'extension_ui_request', id: 'n4', method: 'notify', message: COPY_PREFIX });
        } else if (cmd.message.startsWith('!')) {
          // Stands in for the runtime extension's `input` hook: a `!` line is answered with the marker and
          // never reaches the model.
          out({ type: 'extension_ui_request', id: 'n5', method: 'notify', message: SHELL_PREFIX + JSON.stringify({ command: cmd.message.slice(1).trim() }) });
        } else if (cmd.message === 'stop me') {
          // A turn that narrates and then waits for a Stop (spec 39, T5 verifier F2).
          out({ type: 'agent_start' });
          out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Reading the files first.' }], stopReason: 'toolUse', timestamp: 2 } });
          waitingForStop = true;
        } else if (cmd.message === 'take it back') {
          // Pi stopped waiting on that question (a login's browser callback won), and the command says so.
          out({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: DISMISS_PREFIX + JSON.stringify({ token: 't1' }) });
        } else {
          turn(cmd.message);
        }
        break;
      case 'steer':
        if (refuseSteers) { out({ id: cmd.id, type: 'response', command: 'steer', success: false, error: 'not now' }); break; }
        steering.push({ text: cmd.message.replace(/^\/skill:(\S+)/, '<skill name="$1">'), images: cmd.images || [] });
        queueUpdate();
        out({ id: cmd.id, type: 'response', command: 'steer', success: true, data: { disposition: 'queued' } });
        break;
      case 'clear_queue':
        if (holdClear) heldClear = cmd.id; else clearQueue(cmd.id);
        break;
      case 'deliver': {
        const s = steering.shift();
        queueUpdate();
        const message = { role: 'user', content: [{ type: 'text', text: s.text }, ...s.images], timestamp: 4 };
        out({ type: 'message_start', message });
        out({ type: 'message_end', message });
        break;
      }
      case 'extension_queue':
        if (cmd.followUp) followUp.push(cmd.text); else steering.push({ text: cmd.text, images: [] });
        queueUpdate();
        break;
      case 'move_to': SESSION_ID = cmd.sessionId; steering = []; followUp = []; break;
      case 'steer_mode': refuseSteers = cmd.refuse; break;
      case 'clear_mode': holdClear = cmd.hold; break;
      case 'clear_now': clearQueue(heldClear); break;
      case 'finish_turn':
        finishOpenTurn();
        break;
      case 'extension_ui_response':
        out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: `answered ${cmd.value}` }], stopReason: 'stop', timestamp: 3 } });
        break;
      case 'get_tree': {
        // Two turns in one chain, as a real session is: u1 → a1 → u2 → a2, the leaf on a2.
        const node = (id, message, children) => ({ entry: { type: 'message', id, message }, children });
        const [u1, a1, u2, a2] = messages;
        const tree = u1 ? [node('u1', u1, a1 ? [node('a1', a1, u2 ? [node('u2', u2, a2 ? [node('a2', a2, [])] : [])] : [])] : [])] : [];
        out({ id: cmd.id, type: 'response', command: 'get_tree', success: true, data: { tree, leafId: a2 ? 'a2' : (a1 ? 'a1' : null) } });
        break;
      }
      case 'get_session_stats':
        out({ id: cmd.id, type: 'response', command: 'get_session_stats', success: true, data: {
          sessionFile: undefined, sessionId: SESSION_ID,
          userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2,
          tokens: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, total: 150 },
          cost: 0.0021,
        } });
        break;
      case 'export_html':
        // Measured on Pi 0.85.1: the path it was given is echoed back, and an empty session is refused
        // with a sentence of Pi's own rather than an errno.
        if (!messages.length) { out({ id: cmd.id, type: 'response', command: 'export_html', success: false, error: 'Nothing to export yet - start a conversation first' }); break; }
        out({ id: cmd.id, type: 'response', command: 'export_html', success: true, data: { path: cmd.outputPath } });
        break;
      case 'get_last_assistant_text': {
        const last = [...messages].reverse().find(m => m.role === 'assistant');
        const text = last ? last.content.map(c => c.text).join('') : null;
        out({ id: cmd.id, type: 'response', command: 'get_last_assistant_text', success: true, data: { text } });
        break;
      }
      case 'bash': {
        // `slow …` waits for abort_bash and answers nothing until then, which is how a long command
        // behaves; anything else streams one chunk and finishes, the way Pi was measured to.
        out({ type: 'bash_execution_update', id: cmd.id, delta: `ran ${cmd.command}\n` });
        if (/^slow\b/.test(String(cmd.command || ''))) { runningBash = { id: cmd.id, printed: `ran ${cmd.command}\n` }; break; }
        out({ id: cmd.id, type: 'response', command: 'bash', success: true, data: { output: `ran ${cmd.command}\n`, exitCode: 0, cancelled: false, truncated: false } });
        break;
      }
      case 'abort_bash':
        out({ id: cmd.id, type: 'response', command: 'abort_bash', success: true });
        if (runningBash) {
          // As measured on Pi 0.85.1: a stopped line KEEPS what it had already printed. An empty answer
          // means the command had printed nothing yet, not that the output was discarded.
          out({ id: runningBash.id, type: 'response', command: 'bash', success: true, data: { output: runningBash.printed, cancelled: true, truncated: false } });
          runningBash = null;
        }
        break;
      case 'abort':
        // As measured on Pi 0.85.1: an abort answers success and leaves a running shell line alone.
        out({ id: cmd.id, type: 'response', command: 'abort', success: true });
        finishOpenTurn();
        if (waitingForStop) {
          waitingForStop = false;
          out({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted', timestamp: 3 } });
          out({ type: 'agent_end', messages: [] });
          out({ type: 'agent_settled' });
        }
        break;
      default:
        out({ id: cmd.id, type: 'response', command: cmd.type, success: false, error: 'unknown' });
    }
  }
});

// A runtime that is still starting (#647): Pi reads its input only once its extensions have loaded, so what
// was written before then waits in the pipe. `FAKE_RPC_BOOT_MS` holds the reader back that long; `never`
// holds it back for good, which is a runtime that started and then wedged. A paused stdin holds nothing
// open, so the timer is what keeps a wedged one alive the way a real one is.
const BOOT = process.env.FAKE_RPC_BOOT_MS;
if (BOOT) {
  process.stdin.pause();
  setInterval(() => {}, 60 * 60 * 1000);
  if (BOOT !== 'never') setTimeout(() => process.stdin.resume(), Number(BOOT));
}
