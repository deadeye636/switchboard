// backends/codex-native/rpc-protocol.js — `codex app-server`, spoken in Codex' words and answered in the app's (#734).
//
// JSON-RPC over JSONL, without a `jsonrpc` member. This folder is the only place that knows what those lines mean; what
// leaves it is the app's own vocabulary (the ops are listed in `../pi-native/rpc-protocol.js`). What was measured about
// the protocol is in `docs/backend-formats.md`, "Driving a thread over app-server (#734)"; the mapping is spec 49's. Every
// message built here is registered in `test/helpers/codex-app-server-registry.js` and checked against Codex' own schema.
//
// Four facts decide the code below:
//
//   1. Nothing is taken before `initialize`, and then a thread has to be opened. That is the `bootstrap`.
//   2. A steer and a stop name the turn that runs, which only the stream says. So there is one instance per session, and
//      its decoder and its commands share `s`.
//   3. One connection carries more than our thread: an agent Codex starts has a thread of its own, and its turns are
//      announced here too. Whatever names another thread is not about this session.
//   4. The server asks questions of its own, under ids of its own that may equal ours. A response is a line with an id and
//      no `method`; a question has both, and has to be answered or Codex waits for good.
'use strict';

const { cliComplaint } = require('../cli-probe');
const { parseVersion } = require('../cli-version');
const { THREAD_SOURCE } = require('../codex/transport-marker');
const { NOTICES, textOf, oneLineDescription, safeError } = require('../rpc-shared');
const items = require('./items');
const approvals = require('./approvals');
const sessionCommands = require('./session-commands');
const { permissionsHold, reviewerNotice } = require('./launch-init');
const { version: APP_VERSION } = require('../../../package.json');

// --- What is sent ---

// A field nobody asked for is not sent, so Codex' own configuration decides it.
function given(params) {
  return Object.fromEntries(Object.entries(params).filter(([, v]) => v !== null && v !== undefined));
}

// How much of a conversation is read when a view opens it: pages of this many items, each one line on the pipe, and this
// many pages.
const PAGE_ITEMS = 50;
const MAX_PAGES = 40;

const threadOptions = (init) => ({ cwd: init.cwd, model: init.model, approvalPolicy: init.approvalPolicy, sandbox: init.sandbox, approvalsReviewer: init.approvalsReviewer });

const calls = {
  // `experimentalApi` is for the plan mode and the questions asked in it, which need it in every version (spec 49 E4).
  initialize: () => ({
    method: 'initialize',
    params: { clientInfo: { name: THREAD_SOURCE, title: 'Switchboard', version: APP_VERSION }, capabilities: { experimentalApi: true } },
  }),
  initialized: () => ({ method: 'initialized' }),
  threadStart: (init) => ({ method: 'thread/start', params: given({ ...threadOptions(init), threadSource: THREAD_SOURCE }) }),
  // Without its turns: the conversation is read in pages. The marker stays as the thread's start wrote it.
  threadResume: (init) => ({ method: 'thread/resume', params: given({ ...threadOptions(init), threadId: init.resume, excludeTurns: true }) }),
  // A fork does not inherit the marker (measured).
  threadFork: (init) => ({ method: 'thread/fork', params: given({ ...threadOptions(init), threadId: init.forkFrom, excludeTurns: true, threadSource: THREAD_SOURCE }) }),
  turnStart: ({ threadId, text, images, skill, effort }) => ({ method: 'turn/start', params: given({ threadId, input: inputOf(text, images, skill), effort }) }),
  turnSteer: ({ threadId, turnId, text, images, skill }) => ({ method: 'turn/steer', params: { threadId, expectedTurnId: turnId, input: inputOf(text, images, skill) } }),
  // Newest first, so a long conversation's end is what is read when it is not read whole.
  itemsList: ({ threadId, cursor }) => ({ method: 'thread/items/list', params: given({ threadId, cursor, limit: PAGE_ITEMS, sortDirection: 'desc' }) }),
  // The thread's mode from its next turn on. It comes with a model and an effort and sets both, so they are the ones the
  // thread has; no effort is Codex' own.
  settingsUpdate: ({ threadId, mode, model, effort }) => ({
    method: 'thread/settings/update',
    params: { threadId, collaborationMode: { mode, settings: given({ model, reasoning_effort: effort }) } },
  }),
  // The model and the effort from the next turn on, in whichever mode the thread is (measured, #909).
  modelUpdate: ({ threadId, model, effort }) => ({ method: 'thread/settings/update', params: given({ threadId, model, effort }) }),
  modelList: () => ({ method: 'model/list', params: {} }),
  // `fresh` for the check before a send: a skill switched off since the last listing must not pass it. The picker and the
  // sidebar take Codex' cached list.
  skillsList: (cwd, fresh) => ({ method: 'skills/list', params: fresh ? { cwds: [cwd], forceReload: true } : { cwds: [cwd] } }),
  // Re-reads `config.toml` for the running thread and answers `{}` (measured, spec 49), sent without a `params` member (the schema's
  // method takes none). A server added there starts; one already connected is not started again. The `-c` rows the launch gave are fixed for the process.
  mcpReload: () => ({ method: 'config/mcpServer/reload' }),
  // Answered at once, and then it runs as a turn (measured). It takes no instructions.
  compactStart: ({ threadId }) => ({ method: 'thread/compact/start', params: { threadId } }),
  // An empty turn id is answered and stops nothing (measured), which is what a Stop with no turn running should do.
  turnInterrupt: ({ threadId, turnId }) => ({ method: 'turn/interrupt', params: { threadId, turnId: turnId || '' } }),
};

// The text, then the images in their order: the text names the n-th as `[Image #n]`. An image goes along whole, and Codex
// lists it again the same way (measured), so no file is written for it. One sent without a word has no text part.
function inputOf(text, images = [], skill = null) {
  const pictureItems = Array.isArray(images) ? images : [];
  return [
    ...(text || !pictureItems.length ? [{ type: 'text', text }] : []),
    ...pictureItems.map(({ mimeType, data }) => ({ type: 'image', url: `data:${mimeType};base64,${data}` })),
    ...(skill ? [{ type: 'skill', name: skill.name, path: skill.path }] : []),
  ];
}

function openCall(init) {
  if (init.forkFrom) return calls.threadFork(init);
  return init.resume ? calls.threadResume(init) : calls.threadStart(init);
}

// --- What is read ---

/** The answer to a request of ours, or null. A question of the server's has an id too, and a `method`. */
function responseOf(msg) {
  if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null || msg.method !== undefined) return null;
  if (msg.error) return { id: msg.id, payload: { success: false, refused: true, error: String(msg.error.message || 'Codex refused the request.') } };
  return { id: msg.id, payload: { success: true, data: msg.result || {} } };
}

// Why the conversation did not open, for the user. What Codex says about a thread can name its file, so it is passed on
// only where it looks like a sentence.
function openFailure(message) {
  const said = String(message || '');
  if (/active writer/i.test(said)) return 'This conversation is open in another app or terminal. Close it there, then open it here again.';
  if (/no rollout found|thread not found/i.test(said)) return 'Codex has no record of this conversation.';
  const complaint = cliComplaint(said);
  return complaint ? `Codex could not open the conversation: ${complaint}` : 'Codex could not open the conversation.';
}

// What a turn failed with, in Codex' words. A model the installed Codex may not use is the one that needs a next step:
// the server decides which versions get which models, so it happens on a Codex above the floor too (spec 49 E3). These and
// Codex' warnings are its own sentences to the user, as its terminal shows them, so they are passed on as they are.
const SAID_CAP = 600;
function turnFailure(error, codexVersion) {
  const said = String((error && error.message) || '').trim().slice(0, SAID_CAP) || NOTICES.modelFailed;
  const model = error && (error.codexErrorInfo === 'modelNotFound' || /requires a newer version of codex/i.test(said));
  if (!model) return said;
  return `${said}\nChoose another model, or update Codex${codexVersion ? ` (${codexVersion.join('.')} is installed)` : ''}.`;
}

// The figures Codex sends with it, `last` for one call of the model and `total` for the conversation. The cached part is inside the
// input and the reasoning inside the output, so they are drawn as parts. What was written to the cache is as well: `totalTokens` is input
// plus output (measured), which leaves it no other place. A figure above 0 was never seen there.
const USAGE_ROWS = [['inputTokens', 'Input'], ['cachedInputTokens', 'from cache', true], ['cacheWriteInputTokens', 'written to cache', true],
  ['outputTokens', 'Output'], ['reasoningOutputTokens', 'reasoning', true], ['totalTokens', 'Total']];
function usageGroups(usage) {
  return [['last', 'Last request'], ['total', 'Whole conversation']].map(([id, label]) => {
    const u = usage[id] && typeof usage[id] === 'object' ? usage[id] : {};
    return { id, label, ...(id === 'total' ? { session: true } : {}), rows: USAGE_ROWS.filter(([key]) => Number.isFinite(u[key])).map(([key, name, part]) => ({ label: name, tokens: u[key], ...(part ? { part: true } : {}) })) };
  }).filter((g) => g.rows.length);
}

// How full the context is: what the last call sent, which includes the cached part, against the model's window — the
// figures the sidebar reads out of the rollout (`../codex/parser.js`). The first report after a compaction carries 0 and
// the real one follows, so a zero is no figure.
function contextOf(usage, model) {
  const tokens = usage && usage.last ? Number(usage.last.inputTokens) : 0;
  const window = usage ? Number(usage.modelContextWindow) : 0;
  if (!(tokens > 0) || !(window > 0)) return null;
  return { percent: Math.min(100, Math.round((tokens / window) * 100)), tokens, window, model: model || '', usage: usageGroups(usage) };
}

/** The notifications the decoder reads; the others are not about anything the view draws. */
const NOTIFICATIONS = ['turn/started', 'turn/completed', 'thread/tokenUsage/updated', 'error', 'warning', 'configWarning',
  'item/started', 'item/completed', 'item/agentMessage/delta', 'item/plan/delta', 'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta', 'item/commandExecution/outputDelta', 'serverRequest/resolved', 'thread/settings/updated',
  'mcpServer/startupStatus/updated'];

// Codex' two modes, in the words of its terminal. In plan mode it looks, asks and proposes, and changes nothing; only there
// does it put its questions to the user (measured). The mode is the thread's: a resume finds it as it was left.
const MODE_CYCLE = ['default', 'plan'];
const MODES = {
  default: { label: 'default mode', symbol: '', tone: '' },
  plan: { label: 'plan mode', symbol: '⏸', tone: 'plan' },
};
function modeInfo(id) {
  if (typeof id !== 'string' || !id) return null;
  return Object.hasOwn(MODES, id) ? { id, ...MODES[id] } : { id, label: id, symbol: '', tone: '' };
}

// What the idle schedule sends to keep the cache warm (spec 45).
const WARM_PROMPT = 'This is an automatic keep-alive from Switchboard. Reply with only the word: ok';

/** The words of a prompt, by which a warm turn is known when it is read back: Codex gives its items their ids itself. */
function promptTextOf(entry) {
  return entry && entry.message ? textOf(entry.message.content) : null;
}

const effortsOf = (model) => (model.supportedReasoningEfforts || []).map(e => e && e.reasoningEffort).filter(Boolean);

// What a running command shows is its last lines, so the rest of a long output is not carried along with every piece.
const LIVE_OUTPUT_CAP = 4000;

const REANNOUNCE_GRACE_MS = 3000;

const OUTCOMES = { interrupted: 'stopped', failed: 'failed' };

// --- One session ---

function createInstance({ init, link }) {
  const s = {
    threadId: null,
    turnId: null,        // the turn that runs, from its start to its end
    starts: new Set(),   // our `turn/start`s that have not become a running turn yet
    stopAtStart: false,  // a Stop pressed meanwhile
    stopId: null,        // the last Stop sent
    openId: null,        // the request that opens the conversation
    opening: true,       // until it is open, no view can hear a notice, so they are kept
    notices: [],
    model: '',
    effort: null,        // what the thread has
    wanted: (init && init.effort) || null, // what every turn is sent with: the launch's, or what was picked since
    models: [],          // what Codex last listed
    changes: new Map(),  // request id -> { model, effort } of a switch Codex has not answered, in their order
    stale: null,         // a turn that runs on a model the session has left
    staleNext: false,    // the turn about to start is one
    mode: null,          // the mode's id, null while Codex has not said
    context: null,
    codexVersion: null,
    retryTold: false,    // this turn has said that Codex is trying again
    turnError: null,     // what the turn's last error was, for an end that does not repeat it
    streams: new Map(),  // item id -> { kind, text, part } of what is being written, in the order it began
    young: true,         // no turn of this process has ended: a new thread may have nothing Codex can list yet
    cut: [],             // { entry, turnId } of messages a turn's end cut off, which Codex does not list
    patches: new Map(),  // item id -> a patch of an agent's, which is not drawn and may still be asked about
    running: new Map(),  // item id -> { item, output, turnId, times } of a call that has started: what it is, and its output so far
    servers: new Map(),  // MCP server name -> { status, error, tick } of the last `mcpServer/startupStatus/updated` for this thread (#910)
    tick: 0,             // counts those notifications, so a reload can tell a row announced since it was sent from an older one
    reloads: new Map(),  // request id of a `config/mcpServer/reload` -> the tick when it was built
    graceTimer: null,    // ends the wait for a reload's re-announcements
  };
  const opts = init || {};
  // The core's own bound on a start ends a handshake that hangs; a shorter one per request would only word it worse.
  const ask = (call, onId) => link.request((id) => { if (onId) onId(id); return { id, ...call }; }, { timeoutMs: 0 });

  // How long a row a reload did not re-announce is still believed. The announcements were seen to come after the answer
  // in the click test; the dialog shows the row as settling meanwhile. Unref'd: a timer must not hold the app, and one that
  // fires after the session ended only edits this instance's own map.
  function awaitReannouncements(since) {
    let waiting = false;
    for (const v of s.servers.values()) if (v.tick <= since) { v.pending = true; waiting = true; }
    if (!waiting) return;
    if (s.graceTimer) clearTimeout(s.graceTimer);
    s.graceTimer = setTimeout(() => {
      s.graceTimer = null;
      for (const [name, v] of s.servers) if (v.pending) s.servers.delete(name);
    }, REANNOUNCE_GRACE_MS);
    if (typeof s.graceTimer.unref === 'function') s.graceTimer.unref();
  }

  async function bootstrap() {
    const hello = await ask(calls.initialize());
    if (!hello || hello.success === false) return { error: openFailure(hello && hello.error) };
    s.codexVersion = parseVersion(hello.data.userAgent);
    link.write(calls.initialized());
    const opened = await ask(openCall(opts), (id) => { s.openId = id; });
    s.opening = false;
    if (!s.threadId) return { error: openFailure(opened && opened.error) };
    if (!permissionsHold(opts, opened && opened.data)) return { error: 'Codex did not take the permissions this session has to run with, so it was not started.' };
    const kept = reviewerNotice(opts, opened && opened.data);
    if (kept) s.notices.push(kept);
    return { sessionId: s.threadId, notices: s.notices, context: s.context || (s.model ? { model: s.model } : null) };
  }

  // A prompt to a session that works goes into the running turn. Codex does the same with a second `turn/start`
  // (measured), so one sent in the moment before the turn's id is known is not lost either.
  function sendCommand({ id, text, images, skill, busy }) {
    if (busy && s.turnId) return { id, ...calls.turnSteer({ threadId: s.threadId, turnId: s.turnId, text, images, skill }) };
    s.stopAtStart = false; // a Stop was about what came before it
    s.starts.add(id);
    return { id, ...calls.turnStart({ threadId: s.threadId, text, images, skill, effort: coming('effort') || s.wanted }) };
  }

  // The idle schedule's own turns (spec 45). Whether a compaction took place is said by its item, not by its turn's end.
  function maintenanceCommand({ id, action } = {}) {
    if (action !== 'warm' && action !== 'compact') return null;
    s.stopAtStart = false;
    s.starts.add(id);
    if (action === 'compact') return { line: { id, ...calls.compactStart({ threadId: s.threadId }) }, endsBy: 'idle', key: null, text: null, confirmedBy: 'compacted' };
    return { line: { id, ...calls.turnStart({ threadId: s.threadId, text: WARM_PROMPT, effort: s.wanted }) }, endsBy: 'idle', key: null, text: WARM_PROMPT };
  }

  // What one call of the model read: Codex counts the cached part into its input (measured), the core counts it apart.
  function usageOf(msg) {
    const p = msg && msg.method === 'thread/tokenUsage/updated' ? msg.params : null;
    const last = p && p.threadId === s.threadId && p.tokenUsage ? p.tokenUsage.last : null;
    if (!last) return null;
    const read = Number(last.cachedInputTokens) || 0;
    return { input: Math.max(0, (Number(last.inputTokens) || 0) - read), read, write: 0 };
  }

  // A turn that runs keeps the mode it began in (measured).
  function setModeCommand(id, mode) {
    return { id, ...calls.settingsUpdate({ threadId: s.threadId, mode, model: coming('model') || s.model, effort: coming('effort') || effortNow() }) };
  }

  // --- The model and the effort of the running session (#909) ---

  const effortNow = () => s.wanted || s.effort;
  // What is said while a switch is under way reaches Codex behind it, so it counts as made.
  const coming = (what) => [...s.changes.values()].map(c => c[what]).filter(Boolean).at(-1) || null;

  function modelsFromResponse(res) {
    const listed = res && res.success !== false && Array.isArray(res.data.data) ? res.data.data : [];
    s.models = listed.filter(m => m && m.model && !m.hidden);
    return s.models.map(m => ({
      value: m.model,
      label: m.displayName || m.model,
      description: oneLineDescription(m.description),
      current: m.model === s.model,
      isDefault: m.isDefault === true,
      effortLevels: effortsOf(m).map(value => ({ value, label: value === 'xhigh' ? 'Extra high' : value.charAt(0).toUpperCase() + value.slice(1) })),
    }));
  }

  // An effort the new model does not take goes with the switch, as the one that model starts with: Codex checks neither.
  function setModelCommand(id, model) {
    const row = s.models.find(m => m.model === model);
    const keeps = !effortNow() || !row || effortsOf(row).includes(effortNow());
    const change = { model, effort: keeps ? null : row.defaultReasoningEffort };
    s.changes.set(id, change);
    return { id, ...calls.modelUpdate({ threadId: s.threadId, ...change }) };
  }

  function setTuningCommand(id, { effort } = {}) {
    s.changes.set(id, { effort: effort || null });
    return { id, ...calls.modelUpdate({ threadId: s.threadId, effort }) };
  }

  function changed({ model, effort }) {
    if (effort) s.effort = s.wanted = effort;
    if (model) modelIs(model);
  }

  function modelIs(model) {
    if (model === s.model) return false;
    s.stale = s.turnId;
    s.staleNext = !s.turnId && s.starts.size > 0;
    s.model = model;
    return true;
  }

  function tuningNow() {
    const row = s.models.find(m => m.model === s.model);
    // An effort the model does not take is not what it runs on, whoever asked for it.
    const takes = (effort) => effort && (!row || effortsOf(row).includes(effort));
    return { effort: [s.wanted, s.effort].find(takes) || (row && row.defaultReasoningEffort) || null, fast: false };
  }

  // The fill and the last request were the old model's. What the conversation used in all is about no model.
  function contextAfterSwitch(model) {
    const whole = ((s.context && s.context.usage) || []).filter((g) => g.session);
    return { model, ...(whole.length ? { usage: whole } : {}) };
  }

  // The model and the effort are kept for the next switch, which has to name them.
  function settingsUpdated({ collaborationMode, model, effort }) {
    const ops = typeof model === 'string' && model && modelIs(model) ? [{ op: 'context', context: contextAfterSwitch(model) }] : [];
    s.effort = effort || null;
    const mode = modeInfo(collaborationMode && collaborationMode.mode);
    if (!mode || mode.id === s.mode) return ops;
    s.mode = mode.id;
    return [...ops, { op: 'mode', mode }];
  }

  // Between the answer to `turn/start` and `turn/started` Codex refuses an interrupt ("no active turn to interrupt") and
  // the turn runs on (measured). A Stop pressed there is kept and sent with the start.
  function abortCommand(id) {
    if (!s.turnId && s.starts.size) s.stopAtStart = true;
    s.stopId = id;
    return { id, ...calls.turnInterrupt({ threadId: s.threadId, turnId: s.turnId }) };
  }

  // The answers that say something about the session are read HERE, as their line arrives: whoever waits for one resumes
  // only after the rest of the chunk was decoded, and that rest is already about what the answer says.
  function answer(msg) {
    const found = responseOf(msg);
    if (!found) return null;
    const { id, payload } = found;
    const refused = payload.success === false;
    if (id === s.openId && !refused && payload.data.thread) {
      s.threadId = payload.data.thread.id || null;
      s.model = typeof payload.data.model === 'string' ? payload.data.model : '';
      s.effort = payload.data.reasoningEffort || null;
      // Only a resume is answered with the mode, and not by every version; a new thread and a fork start in the default one.
      s.mode = (payload.data.collaborationMode && payload.data.collaborationMode.mode) || (opts.resume ? null : MODE_CYCLE[0]);
    }
    // A reload that succeeded: Codex re-announces EVERY server that remains with a fresh `mcpServer/startupStatus/updated` (a
    // `-c` launch override included) and none for one dropped from config.toml (measured on 0.174, spec 49 "#910": after a
    // reload that dropped `alpha` the thread got `delta: ready` and `beta: ready`, nothing for `alpha`). Whether those come
    // before or after the `{}` answer is not fixed, so a row not announced since the request is held as pending (the dialog
    // polls) and dropped only if no announcement comes within the grace.
    if (s.reloads.has(id)) {
      const since = s.reloads.get(id);
      s.reloads.delete(id);
      if (!refused) awaitReannouncements(since);
    }
    const change = s.changes.get(id);
    if (change) {
      s.changes.delete(id);
      if (!refused) changed(change);
    }
    // A `turn/start` that was refused starts nothing, so there is nothing left to stop.
    if (refused && s.starts.delete(id) && !s.starts.size) s.stopAtStart = false;
    // A Stop that met the turn's own end is refused ("no active turn to interrupt"), and what it wanted is so.
    if (refused && id === s.stopId && !s.turnId) return { id, payload: { success: true, data: {} } };
    return found;
  }

  function turnStarted(turn) {
    s.turnId = turn.id;
    if (s.staleNext) s.stale = turn.id;
    s.staleNext = false;
    s.starts.clear();
    s.retryTold = false;
    s.turnError = null;
    if (s.stopAtStart) {
      s.stopAtStart = false;
      ask(calls.turnInterrupt({ threadId: s.threadId, turnId: s.turnId }));
    }
    return [{ op: 'busy', busy: true }];
  }

  function turnCompleted(turn) {
    s.turnId = null;
    s.starts.clear();
    s.stopAtStart = false;
    // A command can outlive the turn that started it, so `running` is not cleared: its end still finds its call drawn.
    s.young = false;
    const ops = cutShort(turn);
    if (turn.status === 'failed') ops.push({ op: 'notice', level: 'error', text: turnFailure(turn.error || s.turnError, s.codexVersion) });
    if (turn.status === 'interrupted') ops.push({ op: 'notice', level: 'info', text: NOTICES.stopped });
    const outcome = OUTCOMES[turn.status];
    return [...ops, { op: 'busy', busy: false, ...(outcome ? { outcome } : {}) }];
  }

  // --- Items ---

  const currentPartial = () => items.partialEntry([...s.streams.values()]);

  // A turn that is cut off while something is being written never finishes that item (measured), so what was written is
  // drawn as the entry it would have become. What a failure cut off is no reply. A turn that completed has finished all it
  // had to say, and anything left over is an attempt Codex gave up.
  function cutShort({ id: turnId, status }) {
    if (!s.streams.size) return [];
    const ops = [{ op: 'partial', entry: null }];
    for (const [id, stream] of status === 'completed' ? [] : s.streams) {
      const partial = items.partialEntry([stream]);
      if (!partial) continue;
      const entry = { ...partial, uuid: id, timestamp: new Date().toISOString(), ...(status === 'failed' ? { _failed: true } : {}) };
      s.cut.push({ entry, turnId });
      ops.push({ op: 'append', entry });
    }
    s.streams.clear();
    return ops;
  }

  // `part` is which of an item's paragraphs a piece belongs to, for a kind that writes several.
  function streamed(itemId, kind, delta, part = 0) {
    if (!itemId || typeof delta !== 'string') return [];
    const stream = s.streams.get(itemId) || { kind, text: '', part };
    if (stream.part !== part && stream.text) stream.text += '\n\n';
    stream.part = part;
    stream.text += delta;
    s.streams.set(itemId, stream);
    return [{ op: 'partial', entry: currentPartial() }];
  }

  function itemStarted(item, times) {
    const entry = items.callOf(item, times);
    if (!entry || s.running.has(item.id)) return [];
    s.running.set(item.id, { item, output: '', turnId: times.turnId, times });
    return [{ op: 'append', entry }, { op: 'tool', id: item.id, status: 'running', output: '' }];
  }

  function itemOutput(itemId, delta) {
    if (!s.running.has(itemId) || typeof delta !== 'string') return [];
    const call = s.running.get(itemId);
    call.output = (call.output + delta).slice(-LIVE_OUTPUT_CAP);
    // The view's running line belongs to a turn; after it, nothing would take the line away again.
    return s.turnId ? [{ op: 'tool', id: itemId, status: 'running', output: call.output }] : [];
  }

  function itemCompleted(item, times) {
    const ops = [];
    // Before the finished entry: the same text must not be on screen twice, not even for a frame.
    if (s.streams.delete(item.id)) ops.push({ op: 'partial', entry: currentPartial() });
    if (s.running.delete(item.id)) {
      const entry = items.resultOf(item, times);
      ops.push({ op: 'tool', id: item.id, status: items.callStatus(item), output: '' }); // its output is the entry's
      if (entry) ops.push({ op: 'append', entry });
      return ops;
    }
    if (item.type === 'contextCompaction') ops.push({ op: 'compacted' });
    return [...ops, ...items.entriesOf(item, times).map(entry => ({ op: 'append', entry }))];
  }

  function turnErrored({ error, willRetry }) {
    s.turnError = error || null;
    // Without a retry the turn ends next, and its end carries the error.
    if (!willRetry) return [];
    // What the lost attempt had written is written again.
    const ops = s.streams.size ? [{ op: 'partial', entry: null }] : [];
    s.streams.clear();
    // Codex counts its attempts, one notification each: saying it once is enough.
    if (s.retryTold) return ops;
    s.retryTold = true;
    const said = String((error && error.message) || '').trim().slice(0, SAID_CAP);
    return [...ops, { op: 'notice', level: 'warning', text: said ? `Codex is trying again: ${said}` : 'Codex is trying again.' }];
  }

  // --- The conversation so far ---

  /** Every entry of the conversation, read in pages. Throws when a page does not come: half of one would look whole. */
  async function loadEntries() {
    const listed = [];
    const known = new Set();
    let cursor = null;
    for (let page = 0; page === 0 || (cursor && page < MAX_PAGES); page++) {
      const at = cursor;
      const res = await link.request((id) => ({ id, ...calls.itemsList({ threadId: s.threadId, cursor: at }) }));
      if (!res || res.success === false || !Array.isArray(res.data.data)) {
        if (page === 0 && nothingToList(res)) break;
        throw new Error((res && res.error) || 'no items');
      }
      // An item that comes in meanwhile may move the next page by one, and then an item is on both.
      for (const l of res.data.data) if (l.item && !known.has(l.item.id)) { known.add(l.item.id); listed.push(l); }
      cursor = res.data.nextCursor || null;
    }
    listed.reverse();

    // What Codex may not list: a message a turn's end cut off, and a call that still runs. Each belongs behind the last of
    // its turn.
    const unlisted = [...s.cut, ...[...s.running.values()].map(c => ({ entry: items.callOf(c.item, c.times), turnId: c.turnId }))]
      .filter(u => u.entry && !known.has(u.entry.uuid));
    const entries = [];
    listed.forEach((l, i) => {
      entries.push(...items.entriesOf(l.item, l));
      if (listed[i + 1] && listed[i + 1].turnId === l.turnId) return;
      for (const u of unlisted) if (u.turnId === l.turnId) entries.push(u.entry);
    });
    return cursor ? [items.noteEntry('earlier', null, 'Earlier parts of this conversation are not shown'), ...entries] : entries;
  }

  // A thread that has not had a turn cannot be listed, and Codex refuses to (measured). Only a thread started here can be
  // that, and only a refusal says so: an answer that did not come says nothing.
  function nothingToList(res) {
    return !!res && res.refused === true && !opts.resume && !opts.forkFrom && (s.young || /not supported yet/i.test(res.error));
  }

  // --- Questions of Codex' own ---

  function noteForeign(method, item) {
    if (!item || item.type !== 'fileChange') return;
    if (method === 'item/started') s.patches.set(item.id, item);
    if (method === 'item/completed') s.patches.delete(item.id);
  }

  function asked(msg) {
    const p = msg.params || {};
    const foreign = !!s.threadId && !!p.threadId && p.threadId !== s.threadId;
    const call = foreign ? null : s.running.get(p.itemId);
    const request = approvals.askFor(msg, { item: foreign ? s.patches.get(p.itemId) : call && call.item, foreign });
    if (!request) {
      link.write(approvals.refusal(msg));
      const told = approvals.refusalNotice(msg);
      return told ? [{ op: 'notice', level: 'warning', text: told }] : [];
    }
    const page = request.link ? [{ op: 'notice', level: 'info', text: request.title, links: [request.link] }] : [];
    return [...page, { op: 'ask', request }];
  }

  function decode(msg) {
    const ops = read(msg);
    if (!s.opening) return ops;
    s.notices.push(...ops.filter(o => o.op === 'notice').map(({ level, text }) => ({ level, text })));
    return ops.filter(o => o.op !== 'notice');
  }

  function read(msg) {
    if (!msg || typeof msg.method !== 'string') return [];
    if (msg.id !== undefined && msg.id !== null) {
      return asked(msg);
    }
    if (!NOTIFICATIONS.includes(msg.method)) return [];
    const p = msg.params || {};
    // A question is closed whoever it was asked by: an agent's own questions come to this session too.
    if (msg.method === 'serverRequest/resolved') return [{ op: 'answered', id: approvals.askId(p.requestId) }];
    if (p.threadId && p.threadId !== s.threadId) { noteForeign(msg.method, p.item); return []; }
    switch (msg.method) {
      case 'turn/started': return p.turn ? turnStarted(p.turn) : [];
      case 'turn/completed': return p.turn ? turnCompleted(p.turn) : [];
      case 'item/started': return p.item ? itemStarted(p.item, p) : [];
      case 'item/completed': return p.item ? itemCompleted(p.item, p) : [];
      case 'item/agentMessage/delta': case 'item/plan/delta': return streamed(p.itemId, 'text', p.delta);
      case 'item/reasoning/summaryTextDelta': return streamed(p.itemId, 'thinking', p.delta, p.summaryIndex);
      case 'item/reasoning/textDelta': return streamed(p.itemId, 'thinking', p.delta, p.contentIndex);
      case 'item/commandExecution/outputDelta': return itemOutput(p.itemId, p.delta);
      case 'error': return turnErrored(p);
      case 'warning': return p.message ? [{ op: 'notice', level: 'warning', text: String(p.message).slice(0, SAID_CAP) }] : [];
      case 'configWarning': return p.summary ? [{ op: 'notice', level: 'warning', text: String(p.summary).slice(0, SAID_CAP) }] : [];
      case 'thread/settings/updated': return p.threadSettings ? settingsUpdated(p.threadSettings) : [];
      case 'mcpServer/startupStatus/updated':
        if (typeof p.name === 'string' && p.name && typeof p.status === 'string') {
          s.servers.set(p.name, { status: p.status, error: p.error || p.failureReason || '', tick: ++s.tick });
        }
        return [];
      case 'thread/tokenUsage/updated': {
        // The figures of the model before, under the name of the one now, would be nobody's.
        const context = s.stale && p.turnId === s.stale ? null : contextOf(p.tokenUsage, s.model);
        if (!context) return [];
        s.context = context;
        return [{ op: 'context', context }];
      }
      default: return [];
    }
  }

  return {
    bootstrap,
    loadEntries,
    responseOf: answer,
    sendCommand,
    abortCommand,
    maintenanceCommand,
    usageOf,
    setModeCommand,
    modelsCommand: (id) => ({ id, ...calls.modelList() }),
    skillsCommand: (id, { fresh = false } = {}) => ({ id, ...calls.skillsList(opts.cwd, fresh) }),
    skillsFromResponse,
    disabledSkillsFromResponse,
    lastReplyCommand: (id) => ({ id, ...calls.itemsList({ threadId: s.threadId }) }),
    // A thread with no turn yet cannot be listed: that refusal means "no reply yet", not "no answer".
    lastReplyText: (res) => (nothingToList(res) ? null : lastReplyText(res)),
    copiedNotice,
    modelsFromResponse,
    setModelCommand,
    // Codex' answer names no model; what it answered is in force by then.
    modelFromSwitch: () => s.model,
    setTuningCommand,
    tuningNow,
    // The server dialog's data is the thread's own startup notifications, held here: `mcpServerStatus/list` reads the
    // configuration and starts a copy of every stdio server (spec 50, O6). The core asks this before any request.
    // The core builds the line twice, as 'probe' and for real; only the real one is a reload to remember.
    mcpReloadCommand: (id) => { if (id !== 'probe') s.reloads.set(id, s.tick); return { id, ...calls.mcpReload() }; },
    serversNow: () => ({ success: true, data: { servers: [...s.servers].map(([name, v]) => ({ name, status: v.status, error: v.error, confirming: !!v.pending })) } }),
    // Asked once the conversation is open.
    launchMode: () => s.mode,
    createDecoder: () => ({ decode, currentPartial }),
  };
}

/** Does the answer to a prompt mean that a turn is coming? Codex answers a `turn/start` with the turn. */
function answerStartsTurn(res) {
  return res && res.data && res.data.turn ? true : null;
}

// --- The MCP servers (spec 50, #910) ---

const { appCommandOp, commandsNow } = sessionCommands;

/** Runtime skill rows are the authority for this session, including project and plugin roots. */
function skillsFromResponse(response) {
  const entries = response && response.success !== false && response.data && response.data.data;
  if (!Array.isArray(entries)) return null;
  return entries.flatMap(entry => Array.isArray(entry && entry.skills) ? entry.skills : [])
    .filter(skill => skill && skill.enabled === true && typeof skill.name === 'string' && skill.name
      && typeof skill.path === 'string' && skill.path)
    .map(skill => ({
      name: skill.name,
      filePath: skill.path,
      scope: skill.scope === 'repo' ? 'project' : 'global',
      origin: skill.pluginId ? `Codex · Plugin ${skill.pluginId}` : `Codex · ${skill.scope === 'repo' ? 'project' : 'global'}`,
      invocation: `$${skill.name}`,
    }));
}

/** The names of the skills this session knows but has switched off: a typed `$name` of one is refused, not sent as text. */
function disabledSkillsFromResponse(response) {
  const entries = response && response.success !== false && response.data && response.data.data;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap(entry => Array.isArray(entry && entry.skills) ? entry.skills : [])
    .filter(skill => skill && skill.enabled === false && typeof skill.name === 'string' && skill.name)
    .map(skill => skill.name);
}

// --- The agent's last reply (`/copy`, #915) ---

/**
 * The newest agent message on the first page of the thread's items, newest first. Three answers, as Pi's: a string,
 * `null` for a thread with no reply on that page, `undefined` when the request was not answered.
 */
function lastReplyText(response) {
  if (!response || response.success === false) return undefined;
  const listed = response.data && Array.isArray(response.data.data) ? response.data.data : [];
  const reply = listed.find(l => l && l.item && l.item.type === 'agentMessage' && typeof l.item.text === 'string' && l.item.text);
  return reply ? reply.item.text : null;
}

function copiedNotice({ text, copied } = {}) {
  if (text === undefined) return { level: 'warning', text: 'Codex did not list the conversation, so nothing was copied.' };
  if (text === null) return { level: 'info', text: 'The agent has not replied recently in this session, so there is nothing to copy.' };
  if (!copied) return { level: 'error', text: 'The reply could not be put on the clipboard.' };
  const lines = String(text).split('\n').length;
  return { level: 'info', text: `The agent's last reply is on the clipboard (${lines} ${lines === 1 ? 'line' : 'lines'}).` };
}

// The state words of the startup notifications. One not listed here is shown as it came, as waiting.
const SERVER_STATES = {
  starting: { label: 'starting', tone: 'waiting' },
  ready: { label: 'ready', tone: 'ok' },
  failed: { label: 'failed', tone: 'failed' },
};

/** The dialog's rows from what `serversNow` answered: a name and a state, no tool counts, no config, no actions. */
function serverList(response) {
  const list = response && response.success !== false && response.data && response.data.servers;
  if (!Array.isArray(list)) return null;
  const rows = [];
  for (const sv of list) {
    if (!sv || typeof sv.name !== 'string' || !sv.name) continue;
    const status = typeof sv.status === 'string' ? sv.status : '';
    const known = SERVER_STATES[status] || { label: status || 'unknown', tone: 'waiting' };
    rows.push({
      name: sv.name, scope: '', group: 'MCP servers', groupOrder: 0,
      state: known.label, tone: known.tone, needsSignIn: false, settling: status === 'starting' || sv.confirming === true,
      tools: null, toolList: [],
      error: known.tone === 'failed' && typeof sv.error === 'string' ? safeError(sv.error) : '',
      actions: [],
    });
  }
  return { title: 'MCP servers', rows };
}

// The manual reload: `rows` are ignored (the core sends none for a notice-only backend); Codex re-reads its own config.
const mcpReloadCommand = (id) => ({ id, ...calls.mcpReload() });

function mcpReloadResult(response) {
  if (!response || response.success === false) {
    return { ok: false, error: response && typeof response.error === 'string' && response.error ? safeError(response.error) : 'No answer from the session.' };
  }
  return { ok: true, error: '' };
}

/** The line that answers a question, from the question itself. */
function answerCommand(id, answer, ask) {
  return approvals.answerLine(ask, answer);
}

module.exports = {
  createInstance, responseOf, answerStartsTurn, answerCommand, promptTextOf, modeInfo, MODE_CYCLE, calls, NOTIFICATIONS,
  appCommandOp, commandsNow, serverList, mcpReloadCommand, mcpReloadResult,
};
