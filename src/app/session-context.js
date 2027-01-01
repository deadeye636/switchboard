'use strict';
// What a session's own agent may ask about its context (#963, spec 56): how full it is, and a compaction of itself after its turn.
// The usage limits of its account (#1008) hang on the same object; they come from `usage-limits.js`.
//
// The figures are the ones the session sidebar draws: a session driven over a pipe has its runtime's live fill, any other what the
// index holds. Where both are known the newer reading counts, because a runtime that reports its fill only between turns (Pi) would
// answer a long turn with the figure from before it. Nothing is estimated: what is not known is `null`, worded "unknown" by the tools.
//
// A compaction is only ever SCHEDULED here. The request comes during a turn and runs once that turn is over and nothing of the
// user's waits (`maintain`'s own gate in `agent-rpc.js`), and its follow-up prompt goes through the app's message queue, which
// stands behind the user's prompts as well. Any end that is not a confirmed compaction drops the follow-up prompt and says why.
//
// Sessions arrive as the handle `agent-rpc.js` gives the idle schedule, keyed on its tag, so a re-key does not lose one; a tag with
// no handle is a terminal session. Electron-free, db-free, no IPC, names no backend.

const MIN_SHARE = 0.5;                 // of the point the CLI compacts at, or of the window (F1)
const MAX_WITHOUT_USER = 5;            // compactions with no prompt of the user's in between (F2)
const RETRY_MS = 3000;                 // the gate was closed with no turn running: look again
const BLOCKED_LIMIT_MS = 10 * 60 * 1000; // ...for this long, then the request is dropped
const FOLLOW_UP_MAX = 8000;            // characters
const FOLLOW_UP_SHOWN = 600;           // of it in the question to the user
const MODES = new Set(['off', 'ask', 'auto']);

const HANDOFF = 'Write a handoff instead, or ask the user to compact it.';
const UNANSWERED = {
  deny: 'The user did not allow this compaction. Do not ask again for the same reason.',
  'no-answer': 'The user did not answer within 45 seconds. Nothing is scheduled.',
  'no-window': 'No window is open in which the user could be asked. Nothing is scheduled.',
};

const ASKED = { deny: 'denied', 'no-answer': 'no answer' };

let ctx = null;
let stopped = false;
const sessions = new Map(); // tag -> { handle, pending, asking, count, userTurns, epoch }

/**
 * @param {object} context
 *   effectiveSettings(projectPath)  canCompact(handle) -> boolean
 *   liveContextOf(sessionId) / storedContextOf(sessionId) -> { usedTokens, windowTokens, percent, compactAtTokens, compacted, at } | null
 *   consent       `consent.js`   titleOf(sessionId) -> the session's name, for the question
 *   recordLifecycle(sessionId, kind, label, detail)   recordTurn({ sessionId, key, text, kind, at })
 *   log, optionally now / setTimer / clearTimer
 */
function init(context) {
  ctx = context;
  stopped = false;
}

const now = () => (ctx.now ? ctx.now() : Date.now());
const cancel = (timer) => { if (timer) (ctx.clearTimer || clearTimeout)(timer); };
function later(fn, ms) {
  if (ctx.setTimer) return ctx.setTimer(fn, ms);
  const timer = setTimeout(fn, ms);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function modeOf(projectPath) {
  const mode = (ctx.effectiveSettings(projectPath) || {}).agentCompaction;
  return MODES.has(mode) ? mode : 'off';
}

const thousands = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
// The tokens a session has to hold before a compaction is worth it, or null where neither base is known.
function minimumOf(figures) {
  const base = figures && (figures.compactAtTokens || figures.windowTokens);
  return base ? Math.ceil(base * MIN_SHARE) : null;
}

// What the agent wrote for itself, as the model reads it after the compaction: it must not pass for the user's word.
function followUpText(text) {
  return `Switchboard: this conversation was compacted at your own request. Before that you wrote yourself the following prompt. It is not a message from the user.\n\n${text}`;
}

function tell(rec, level, text) {
  try { rec.handle.notice(level, text); } catch (err) { ctx.log.warn(`[session-context] a notice was not shown: ${err && err.name}`); }
}

function record(rec, label, detail = '') {
  const id = rec.handle.sessionId();
  if (id && ctx.recordLifecycle) ctx.recordLifecycle(id, 'maintenance', label, detail);
}

function clear(rec) {
  if (rec.pending) cancel(rec.pending.timer);
  rec.pending = null;
}

const NOT_SENT = ' Its follow-up prompt was not sent.';

// The request ends without a compaction, or without one anybody confirmed (`unsure`).
function drop(rec, why, { unsure = false } = {}) {
  const { followUp } = rec.pending;
  clear(rec);
  ctx.log.info(`[session-context] session=${rec.handle.sessionId()} ${unsure ? 'compaction not confirmed' : 'no compaction'}: ${why}`);
  record(rec, unsure ? 'Compaction requested by the agent was not confirmed' : 'Compaction requested by the agent did not run', why);
  const lead = unsure ? 'It is not known whether the compaction the agent asked for took place' : 'The compaction the agent asked for did not take place';
  tell(rec, 'warning', `${lead}: ${why}.${followUp ? NOT_SENT : ''}`);
}

function done(rec) {
  const { followUp, stops } = rec.pending;
  const { handle } = rec;
  clear(rec);
  const goesOn = followUp && handle.stops() === stops;
  ctx.log.info(`[session-context] session=${handle.sessionId()} compacted at the agent's request${goesOn ? ', a follow-up prompt comes next' : ''}`);
  record(rec, 'Compacted at the agent\'s request');
  tell(rec, 'info', `Compacted at the agent's request.${goesOn ? ' Its follow-up prompt comes next.' : followUp ? `${NOT_SENT.slice(0, -1)}, because you pressed Stop.` : ''}`);
  if (!goesOn) return;
  const { epoch } = rec;
  let told = false;
  // Asked again until it is sent. It tells the agent to go on, so a Stop takes it back for good and does not only hold it, as it does
  // a message of the app's own (#941).
  const wanted = () => {
    if (stopped || rec.epoch !== epoch) return false;
    if (handle.stops() === stops) return true;
    if (!told) { told = true; tell(rec, 'info', 'The agent\'s follow-up prompt was dropped, because you pressed Stop.'); }
    return false;
  };
  // Not inside the edge that brought the news: what the user queued goes out first.
  later(() => { if (wanted()) handle.queueAgentTurn(followUpText(followUp), wanted); }, 0);
}

// The figures of a session, by its id now.
function figuresOf(rec, sessionId) {
  const live = rec ? ctx.liveContextOf(sessionId) : null;
  let stored = ctx.storedContextOf(sessionId);
  // The index may not have read a compaction yet that the runtime has already named.
  // A reading without a time cannot be shown to be newer.
  if (rec && stored && rec.handle.compactedAt() >= (stored.at || 1)) stored = { ...stored, compacted: true };
  if (!live || !live.usedTokens) return stored && stored.usedTokens ? stored : live || stored || null;
  return stored && stored.usedTokens && stored.at > live.at ? stored : live;
}

// Why these figures do not carry a compaction (F1, F2), or null.
function tooEarly(figures) {
  if (figures && figures.compacted) return 'compacted';
  const min = minimumOf(figures);
  if (!figures || !figures.usedTokens || !min) return 'unknown';
  return figures.usedTokens < min ? 'low' : null;
}
const EARLY = {
  compacted: 'the session was compacted in the meantime',
  unknown: 'how full the context is, is not known',
  low: 'the context is no longer full enough',
};

function schedule(rec, ms) {
  cancel(rec.pending.timer);
  rec.pending.timer = later(() => {
    attempt(rec).catch((err) => {
      ctx.log.warn(`[session-context] a compaction failed: ${err && err.message}`);
      if (rec.pending) drop(rec, 'it could not be started');
    });
  }, ms);
}

async function attempt(rec) {
  const p = rec.pending;
  if (stopped || !p || p.phase !== 'scheduled') return;
  const { handle } = rec;
  if (handle.stops() !== p.stops) { drop(rec, 'you pressed Stop'); return; }
  if (handle.busy()) return; // its idle edge comes
  // All of it asked again: a prompt of the user's may have run since, and the setting may have changed.
  const mode = modeOf(handle.projectPath);
  if (mode === 'off') { drop(rec, 'it was switched off in the settings'); return; }
  if (mode === 'ask' && !p.agreed) { drop(rec, 'the settings now want you to be asked first'); return; }
  const early = tooEarly(figuresOf(rec, handle.sessionId()));
  if (early) { drop(rec, EARLY[early]); return; }
  const blocked = () => {
    if (p.blockedAt === null) p.blockedAt = now();
    if (now() - p.blockedAt >= BLOCKED_LIMIT_MS) drop(rec, 'the session was not free for 10 minutes');
    else schedule(rec, RETRY_MS);
  };
  if (!handle.open(true)) { blocked(); return; }
  p.phase = 'running';
  p.awaiting = true;
  const res = await handle.maintain({ action: 'compact', by: 'agent' });
  p.awaiting = false;
  if (res && res.reason === 'blocked') {
    if (rec.pending === p) { p.phase = 'scheduled'; blocked(); }
    return;
  }
  rec.count += 1;
  // The line a backend writes for it, so it is not taken for the user's when the conversation is read back.
  const id = handle.sessionId();
  if (res && res.ok && res.text && id && ctx.recordTurn) {
    try { ctx.recordTurn({ sessionId: id, key: res.key || null, text: res.text, kind: 'agent-compact', at: now() }); } catch (err) {
      ctx.log.warn(`[session-context] a compaction was not recorded: ${err && err.message}`);
    }
  }
  if (rec.pending !== p) return; // its end came first
  // Still in the pipe: the idle edge or `maintenance-ended` says how it went.
  if (res && res.inPipe && res.endsBy !== 'answer') return;
  if (!res || !res.ok) { drop(rec, String((res && res.reason) || 'the session refused it').replace(/[.\s]+$/, '')); return; }
  if (res.endsBy === 'answer') { done(rec); return; }
  if (!handle.maintaining()) drop(rec, 'no turn began');
}

/** What `src/app/agent-rpc.js` reports about a session it drives; the same edges as the idle schedule's. */
function track({ edge, handle, confirmed = null, cause = null }) {
  if (!ctx || stopped) return;
  let rec = sessions.get(handle.tag);
  if (!rec) {
    if (edge === 'exit') return;
    rec = { handle, pending: null, asking: false, count: 0, userTurns: 0, epoch: 0 };
    sessions.set(handle.tag, rec);
  }
  const p = rec.pending;
  switch (edge) {
    case 'exit':
      clear(rec);
      rec.epoch += 1;
      sessions.delete(handle.tag);
      return;
    case 'rekey':
      // Another conversation: neither the request nor a prompt written for the last one belongs to it.
      if (p) drop(rec, 'a new conversation began', { unsure: p.phase === 'running' });
      rec.epoch += 1;
      rec.count = 0;
      return;
    case 'busy':
      if (p && p.phase === 'scheduled') { cancel(p.timer); p.timer = null; p.blockedAt = null; }
      return;
    case 'maintenance-ended':
      // It ended with no turn to report it. While `maintain` is still out, its answer says how.
      // A re-key is followed by its own edge.
      if (p && p.phase === 'running' && !p.awaiting && cause !== 'rekey') drop(rec, 'no turn began');
      return;
    case 'idle':
      if (!p) return;
      // Only a compaction the runtime confirmed counts: a declined one ends its turn like any other (spec 45).
      if (p.phase === 'running') {
        if (confirmed === true) done(rec);
        else if (confirmed === false) drop(rec, 'the CLI did not compact');
        else drop(rec, 'another message entered it', { unsure: true }); // a steer takes the turn over
        return;
      }
      // After this edge is through: a prompt the user queued goes first, and the compaction waits for its turn too.
      schedule(rec, 0);
      return;
    default:
  }
}

/**
 * The tools' side of ONE session. `tag` is its terminal's, `sessionId()` its id now.
 * status() -> { figures, canRequest, note }; requestCompaction({ followUp }) -> { ok, text }; usageLimits() as `usage-limits.js`
 * answers it. Without `readsContext` the first two are missing, without `usageLimits` the third: a tool that could only answer
 * "unknown" is not offered.
 */
function forSession({ tag, projectPath, sessionId, getWindow, readsContext = true, usageLimits = null }) {
  const consent = ctx.consent.forSession({ getWindow, tag: `context ${tag}` });
  let released = false;

  const recOf = () => sessions.get(tag) || null;
  const figuresNow = () => figuresOf(recOf(), sessionId());
  // Why this session cannot be compacted from here at all, or null.
  function cannot(rec) {
    if (!rec) return `Switchboard cannot compact this session, because it runs in a terminal. ${HANDOFF}`;
    if (!ctx.canCompact(rec.handle)) return `Switchboard cannot compact a session of this kind. ${HANDOFF}`;
    if (modeOf(projectPath) === 'off') return `The user has not allowed agents to compact their session ("Compaction requested by the agent" in Switchboard's settings is off). ${HANDOFF}`;
    return null;
  }

  function status() {
    const rec = recOf();
    const figures = figuresNow();
    const why = cannot(rec);
    const min = minimumOf(figures);
    return {
      figures,
      ageSeconds: figures && figures.at ? Math.max(0, Math.round((now() - figures.at) / 1000)) : null,
      canRequest: !why,
      note: why || `${modeOf(projectPath) === 'ask' ? 'The user is asked each time.' : 'It runs without a question.'}${min ? ` Refused below ${thousands(min)} tokens.` : ''}`,
    };
  }

  // Why a request is refused right now, or null.
  function refusal(rec) {
    const why = cannot(rec);
    if (why) return why;
    // A turn can start by itself after a Stop (a background task that ends); nothing new comes of it until the user writes again.
    if (rec.handle.stopped()) return 'The user pressed Stop and has sent nothing since. Wait for their next prompt.';
    if (rec.pending) return 'A compaction is already scheduled for this session. End your turn, and it runs.';
    if (rec.asking) return 'The user is already being asked about a compaction of this session.';
    if (rec.handle.userTurns() !== rec.userTurns) { rec.userTurns = rec.handle.userTurns(); rec.count = 0; }
    if (rec.count >= MAX_WITHOUT_USER) return `This session was compacted ${rec.count} times without a prompt from the user in between. It takes one before the next compaction.`;
    const figures = figuresNow();
    switch (tooEarly(figures)) {
      case 'compacted': return 'This session was compacted, and its context has not been measured since. Go on working, and ask again only when it has filled up.';
      case 'unknown': return 'How full the context is, is not known right now, so Switchboard does not compact it.';
      case 'low': {
        const age = figures.at ? ` ${thousands(Math.max(0, (now() - figures.at) / 1000))} seconds ago` : ' when last measured';
        return `The context held ${thousands(figures.usedTokens)} tokens${age}. Switchboard compacts on request from ${thousands(minimumOf(figures))} tokens on.`;
      }
      default: return null;
    }
  }

  function question(figures, followUp) {
    const title = ctx.titleOf ? String(ctx.titleOf(sessionId()) || '') : '';
    const shown = followUp.length > FOLLOW_UP_SHOWN ? `${followUp.slice(0, FOLLOW_UP_SHOWN)}…` : followUp;
    return {
      every: true, okLabel: 'Compact', subject: {}, title: 'Compact session',
      message: `Let the agent of ${title ? `"${title}"` : 'this session'} compact its own context after this turn? It holds ${thousands(figures.usedTokens)} of ${thousands(figures.windowTokens || figures.compactAtTokens)} tokens. A compaction can lose detail and cannot be undone.`,
      detail: followUp ? `\n\nAfterwards this prompt is sent, written by the agent:\n${shown}` : '',
    };
  }

  async function requestCompaction({ followUp = '' } = {}) {
    const no = (text) => ({ ok: false, text });
    const text = String(followUp || '').trim();
    if (text.length > FOLLOW_UP_MAX) return no(`The follow-up prompt is longer than ${thousands(FOLLOW_UP_MAX)} characters. Put the details in a file and name it in the prompt.`);
    const rec = recOf();
    const why = released || stopped ? 'This session is ending.' : refusal(rec);
    if (why) return no(why);
    const stops = rec.handle.stops();
    const asks = modeOf(projectPath) === 'ask';
    if (asks) {
      const { epoch } = rec;
      rec.asking = true;
      let asked;
      try { asked = await consent.ask(question(figuresNow(), text)); } finally { rec.asking = false; }
      record(rec, `Compaction asked by the agent: ${asked.ok ? 'allowed' : ASKED[asked.answer] || 'not asked'}`);
      if (!asked.ok) return no(UNANSWERED[asked.answer] || 'The user could not be asked. Nothing is scheduled.');
      // The world may have moved while the box was open.
      if (released || stopped || sessions.get(tag) !== rec || rec.epoch !== epoch) return no('The session has changed in the meantime. Nothing is scheduled.');
      const late = cannot(rec);
      if (late) return no(late);
    }
    rec.pending = { followUp: text, phase: 'scheduled', awaiting: false, timer: null, blockedAt: null, agreed: asks, stops };
    record(rec, 'Compaction requested by the agent', text ? 'with a follow-up prompt' : '');
    ctx.log.info(`[session-context] session=${sessionId()} a compaction is scheduled${text ? ' with a follow-up prompt' : ''}`);
    tell(rec, 'info', 'The agent asked to compact this conversation. It happens after the turn.');
    // Called from something that outlived the turn: no idle edge is coming.
    if (!rec.handle.busy()) schedule(rec, 0);
    return {
      ok: true,
      text: `The compaction is scheduled, not done. It runs after this turn, so finish now and start nothing new. ${text ? 'Your follow-up prompt is sent after it, once nothing of the user\'s waits.' : 'You gave no follow-up prompt, so the session then waits for the user.'}`,
    };
  }

  return {
    ...(readsContext ? { status, requestCompaction } : {}),
    ...(usageLimits ? { usageLimits } : {}),
    release() { released = true; consent.release(); },
  };
}

function stop() {
  stopped = true;
  for (const rec of sessions.values()) clear(rec);
  sessions.clear();
}

module.exports = { init, track, forSession, stop, followUpText, MIN_SHARE, MAX_WITHOUT_USER, FOLLOW_UP_MAX, BLOCKED_LIMIT_MS };
