// Claude Code hook → attention ingest (spec 05).
//
// A tiny loopback HTTP server receives structured hook events from Claude Code (registered as
// `type: "http"` hooks in ~/.claude/settings.json) and forwards a normalized `attention-signal` to the
// renderer. The hook payload's `session_id` is the Claude session UUID — exactly Switchboard's
// realSessionId — so no extra correlation is needed. OSC-9 remains the default heuristic + fallback.
//
// THE TRUST BOUNDARY IS THE TOKEN CHECK (#77). This server listens on 127.0.0.1, which means every
// local process can reach it — not just Claude Code. So the URL carries a per-run random token and a POST
// without it is answered 403 and nothing else: no signal, no fast-path reindex. Without that check any
// local process could forge attention signals and force undebounced reads. It is the first thing the
// request handler does, and it must stay that way.
//
// This module deliberately does NOT require electron: `registerIpc` takes the ipc object instead of
// reaching for it. That keeps the whole file loadable in `node --test`, which is what lets the token
// check and the settings.json rewrite be tested for real rather than asserted against source text.
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const attentionSource = require('../shared/attention-source');

const clearClaims = require('../session/clear-claims');
// The CLI's own settings file lives under the user's home, so a failure to write it must not say where.
const { readableError } = require('./readable-error');
const { noteWork } = require('../perf');
// The one writer for a file a CLI also owns (CLAUDE.md rule 11). This file is the one spec 24 names as its
// motivating case, and it was the last place still writing it with a raw `writeFileSync` (#542).
const { writeTextFile } = require('./safe-write');

// Claude's shared settings file — in the ISOLATED home when there is one (#241). A demo/sandbox run is
// normally a no-op here anyway (the whole write path is dev-gated, #219), but the sanctioned way to work
// on the hook is `SWITCHBOARD_DEV_ATTENTION_HOOK=1`, and combined with an isolated run that used to write
// into the user's REAL settings.json. Resolved per call, like every other isolated path.
function claudeSettingsJson() {
  const store = process.env.SWITCHBOARD_STORE_CLAUDE;
  return store
    ? path.join(path.dirname(store), 'settings.json')
    : path.join(os.homedir(), '.claude', 'settings.json');
}
// Sentinel in the hook URL path so we can find & remove only our own handlers.
const ATTENTION_HOOK_MARK = '/switchboard-attention-hook';
// The second thing this server answers (#223): a per-spawn hook, registered through the backend's OWN
// settings file rather than the user's, telling us which TERMINAL just reset its session. Its own path so
// the two are never confused — and so an attention payload can never be mistaken for a binding.
const CLEAR_BIND_MARK = '/switchboard-clear-bind';
// The third (#303): "terminal <tag> is running session <id>, right now". Posted from the same per-spawn
// settings file on ordinary turn events, so it re-states the binding continuously instead of only at a
// clear. That is what lets a terminal whose CLI moved to a new id for ANY reason be followed — the clear
// claim only ever describes an ending, and a birth mode nobody anticipated (an in-place restart) left the
// live row keyed to a dead session with no signal at all.
const SESSION_BIND_MARK = '/switchboard-session-bind';

let ctx = null;
let attentionHookServer = null;
let attentionHookPort = null;
let attentionHookToken = null; // random token embedded in the hook URL, verified on POST (issue #77)

/**
 * @param {object} context
 * @param {() => Electron.BrowserWindow|null} context.getMainWindow  a GETTER — the window is reassigned
 *   on reopen, and a captured value would address one that no longer exists.
 * @param {(key: string) => any} context.getSetting  through ctx, not a require: db.js resolves DATA_DIR
 *   at module load, and main.js sets DATA_DIR before it requires db.js.
 * @param {Map} context.activeSessions
 * @param {{ postFile: (folder: string, rel: string, opts?: object) => void }} context.indexWorker
 * @param {object} context.log
 * @param {string} [context.claudeSettingsPath] the settings.json to rewrite. main.js does not pass it —
 *   the real path is the default. It exists so a test can point the write/remove round-trip at a temp
 *   directory instead of the developer's own ~/.claude/settings.json.
 */
function init(context) {
  ctx = context;
}

/** The settings.json this run rewrites. */
function settingsPath() {
  return (ctx && ctx.claudeSettingsPath) || claudeSettingsJson();
}

function attentionHooksEnabled() {
  const global = ctx.getSetting('global') || {};
  return global.attentionHooks === true;
}

// A dev build must not touch the user's shared ~/.claude/settings.json by default. The file belongs to
// Claude Code (like ~/.claude/projects/**), and only the DB + userData are separated per instance — the
// hook is the last thing that leaks into shared user state. A dev run is force-killed by `npm run stop:dev`
// (no before-quit), so a written hook is left behind pointing at a dead port, and a dev enable/quit also
// strips the INSTALLED app's hook because the sentinel carries no instance marker (#219). So in an
// unpackaged build the whole write/strip path is a no-op unless you opt in with
// SWITCHBOARD_DEV_ATTENTION_HOOK=1 — which you do only when working on the attention hook itself. Attention
// detection falls back to the OSC-9 heuristic, which is what a dev build wants for everyday work anyway.
function hookWritingAllowed() {
  if (ctx && ctx.isPackaged) return true;
  return process.env.SWITCHBOARD_DEV_ATTENTION_HOOK === '1';
}

/**
 * The request handler, split out of the server so a test can drive it with a fake req/res and no socket.
 * @param {string} [token] the token to verify against — defaults to this run's, and is only ever passed
 *   by the tests, which have no other way to exercise the wrong-token branch of the check.
 */
function handleHookRequest(req, res, token = attentionHookToken) {
  if (req.method !== 'POST') {
    res.writeHead(405);
    res.end();
    return;
  }
  // Verify the per-run token from the hook URL so an unrelated local process
  // can't forge attention signals or force undebounced reads (issue #77).
  let reqToken = null;
  try { reqToken = new URL(req.url, 'http://127.0.0.1').searchParams.get('t'); } catch {}
  if (!token || reqToken !== token) {
    res.writeHead(403);
    res.end();
    return;
  }
  // Which of the two ingests is this? Decided from the PATH, before the payload is even parsed — the
  // binding route must not depend on payload shape, and an attention POST must never land in the claims.
  let reqPath = '';
  try { reqPath = new URL(req.url, 'http://127.0.0.1').pathname; } catch {}
  const isClearBind = reqPath === CLEAR_BIND_MARK;
  const isSessionBind = reqPath === SESSION_BIND_MARK;

  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 1_000_000) req.destroy(); // guard against runaway payloads
  });
  req.on('end', () => {
    noteWork(isClearBind ? 'hook:clear-bind' : isSessionBind ? 'hook:session-bind' : 'hook:attention');
    try {
      const hook = JSON.parse(body || '{}');
      const sessionId = hook.session_id || hook.sessionId;

      // #223: "terminal <tag> just ended session <id> because of a clear". The tag rides the URL because
      // the payload has no room for it — it is the CLI's schema, not ours. This is a FACT from the CLI,
      // which is the whole reason the re-key may act on it; everything else in this area is inference.
      if (isClearBind) {
        let tag = null;
        try { tag = new URL(req.url, 'http://127.0.0.1').searchParams.get('tag'); } catch {}
        const reason = hook.reason || null;
        if (tag && sessionId && reason === 'clear') {
          clearClaims.recordClearClaim({ tag, sessionId, folder: null });
          ctx.log.info(`[clear-bind] terminal=${tag.slice(0, 8)} cleared session=${sessionId}`);
        } else {
          ctx.log.debug(`[clear-bind] ignored: tag=${tag ? 'yes' : 'no'} session=${sessionId ? 'yes' : 'no'} reason=${reason}`);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }

      // #303: "terminal <tag> is running session <id>". Both halves are facts — the tag is ours and rides
      // the URL of a settings file only this terminal was launched with, the id is the CLI's own. So when
      // the live row for that tag holds a different id, the CLI moved and we simply follow it. No
      // correlation, no window, no folder heuristic: this is the signal whose absence forced all of those.
      //
      // WHY IT IS POSTED ON ORDINARY TURN EVENTS AND NOT ON SessionStart: measured, SessionStart does not
      // fire as an `http` hook (see backends/claude/live-binding.js). UserPromptSubmit and
      // Stop do, and both carry session_id — so the binding is re-stated at every turn boundary instead of
      // once at birth. Costs one loopback POST per turn; buys a self-healing identity.
      if (isSessionBind) {
        let tag = null;
        try { tag = new URL(req.url, 'http://127.0.0.1').searchParams.get('tag'); } catch {}
        if (tag && sessionId && typeof ctx.adoptSessionId === 'function') {
          try {
            const moved = ctx.adoptSessionId(tag, sessionId);
            if (moved && moved.from && moved.to) {
              // A transition — the tier this belongs in. It happens once per move, not once per turn.
              ctx.log.info(`[session-bind] terminal=${tag.slice(0, 8)} followed ${moved.from} → ${moved.to} (${moved.kind})`);
            } else {
              // The ordinary case, one per turn: only interesting while diagnosing whether the binding
              // arrives at all, which is the first thing to check when a terminal is stuck on a dead id.
              ctx.log.debug(`[session-bind] terminal=${tag.slice(0, 8)} still on ${sessionId}`);
            }
          } catch (err) {
            ctx.log.warn(`[session-bind] could not follow terminal=${tag.slice(0, 8)}: ${err.message}`);
          }
        }
        // The CLI's own word on its context window, where this event carries one (#931).
        if (sessionId && typeof ctx.noteContextReport === 'function') ctx.noteContextReport(sessionId, hook);
        // What the binding says about the session's lifecycle goes through the same function every other
        // producer of such an edge uses — the runtime-driven backend reads the same facts off its own pipe
        // (#568) and must not get a second, subtly different delivery.
        // A CLI's own hook payload says it in the CLI's words; the backend that owns the session puts them into the binding's (#937).
        let said = null;
        try { said = sessionId && typeof ctx.readBindSignal === 'function' ? ctx.readBindSignal(sessionId, hook) : null; } catch { said = null; }
        if (said && said.kind === 'submitted' && ctx.cancelInterrupt) ctx.cancelInterrupt(sessionId);
        deliverBindSignal(sessionId, said || hook);

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      // Fast-path: a hook POST (Stop/Notification) is an instant push at a turn
      // boundary. Refresh that session's transcript now — bypassing the watcher +
      // reindex debounces — so a rename (Claude /rename → custom-title) shows the
      // moment the turn ends instead of lagging up to several seconds (#60).
      let sess = null;
      if (sessionId) {
        try {
          sess = ctx.activeSessions.get(sessionId)
            || [...ctx.activeSessions.values()].find(x => x.realSessionId === sessionId) || null;
          if (sess && sess.projectFolder) {
            // relFilename is folder-prefixed (refreshFile strips the first segment).
            const rel = sess.projectFolder + '/' + sessionId + '.jsonl';
            // The parse runs off-thread, but the reply still jumps the queue (priority lane) so the
            // rename shows the instant the turn ends — the whole point of the immediate fast-path.
            ctx.indexWorker.postFile(sess.projectFolder, rel, { immediate: true });
          }
        } catch (err) {
          ctx.log.warn(`[attention-hook] fast refresh failed: ${err.message}`);
        }
      }
      // A session driven over a PIPE reports its own state (#659): the runtime's stream says when a turn starts
      // and ends, and `agent-rpc.js` delivers that through `deliverBindSignal`. The hooks this app writes into
      // the CLI's global settings still fire in such a child — measured on Claude Code in `-p` mode, a hook
      // from the global settings ran there — so without this one turn would be announced twice, by two
      // producers that need not agree on when it ended. The transcript refresh above stays: a rename still
      // shows at the turn's end. Keyed on how the session is driven, never on which backend drives it.
      if (sess && sess.transport) {
        ctx.log.debug(`[attention-hook] session=${sessionId} ignored: its state comes from its pipe (${sess.transport})`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const signal = attentionSource.classifyAttentionSignal({ source: 'hook', payload: hook });

      // Both halves of delivering one signal, kept together because a HELD one is delivered later from
      // somewhere else and must do exactly the same thing (#495).
      const deliver = () => {
        const mainWindow = ctx.getMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('attention-signal', {
            sessionId,
            kind: signal.kind,
            reason: signal.reason,
            source: 'hook',
            // Subagent lifecycle events carry the subagent's identity (#119).
            agentId: signal.agentId || null,
            agentType: signal.agentType || null,
          });
          const agentSuffix = signal.agentId ? ` agentId=${signal.agentId}` : '';
          ctx.log.info(`[attention-hook] session=${sessionId} kind=${signal.kind}${agentSuffix} reason="${signal.reason}"`);
        }
        // …and the window that RENDERS the session records it too, when that is not the main one (#395).
        // Deliberately outside the guard above: this must not depend on the main window being alive.
        if (ctx.sendTimelineSignal) {
          ctx.sendTimelineSignal(sessionId, { kind: signal.kind, reason: signal.reason, source: 'hook' });
        }
      };

      if (sessionId && signal) {
        // A `Stop` announces the end of the turn that just ran, not the end of the session's work: a
        // prompt queued mid-turn already spent its `UserPromptSubmit`, so the turn it is about to start
        // would announce nothing and the row would sit on "Ready" while the agent worked (#495). Any
        // other signal supersedes a held one — the state it described has moved on.
        if (signal.kind === 'ready' && ctx.holdReady) {
          if (!ctx.holdReady(sessionId, deliver)) deliver();
        } else {
          // A subagent's start or end says nothing about the session's own turn, here as on the binding route (#769, #937).
          const subagent = signal.kind === 'subagent-live-start' || signal.kind === 'subagent-live-stop';
          if (ctx.cancelHeldReady && !subagent) ctx.cancelHeldReady(sessionId);
          deliver();
        }
      }
    } catch (err) {
      ctx.log.warn(`[attention-hook] bad payload: ${err.message}`);
    }
    // Empty decision object = no-op; never block or alter Claude's behavior.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
}

// Whether the live session under this id (or adopted onto it) is one the review runner started (spec 39, `_review`).
function isReviewSession(sessionId) {
  const sessions = ctx && ctx.activeSessions;
  if (!sessionId || !sessions) return false;
  const sess = sessions.get(sessionId) || [...sessions.values()].find((s) => s && s.realSessionId === sessionId);
  return !!(sess && sess._review);
}

/**
 * Deliver one lifecycle report about a session: busy, idle, or waiting on the user (#303, #529, #530).
 *
 * The session-bind route calls this with what a terminal's binding extension POSTed; `src/app/agent-rpc.js`
 * calls it with what a runtime-driven session said on its own pipe (#568). Both are the same kind of fact —
 * a backend stating its own state exactly — so they take one path: the queue report first, then the
 * classification, then the turn-hold, then the three deliveries. A second copy of this is how the two would
 * start to disagree about when a session counts as finished.
 *
 * `hook` is the binding's own shape: `{ kind: 'busy'|'idle'|'waiting'|'interrupted', pending?, turn_start?, prompt_kind?, by?, settled? }`.
 * `settled` says the producer has waited out an interrupt itself.
 */
function deliverBindSignal(sessionId, hook) {
  if (!sessionId || !hook) return;
  // Some backends can also report a neutral lifecycle edge on the same terminal binding. The route
  // still knows nothing about WHICH backend sent it; it only trusts the per-spawn URL+token and the
  // session id reported by the terminal-bound extension. What the edge MEANS is decided in
  // `shared/attention-source.js`, the same place every other source is decided.
  const bindSignal = sessionId
    ? attentionSource.classifyAttentionSignal({ source: 'bind', payload: hook })
    : null;
  // BEFORE anything is delivered: what the binding says about a prompt still WAITING (#530). It is
  // passed on untouched — what it means, and whether the backend can answer at all, is that
  // backend's business, and this route stays unable to name one. It has to be recorded first,
  // because the `idle` edge below is decided on it: a hold that asked before the report landed
  // would read the state from one event ago.
  if (sessionId && typeof hook.pending === 'boolean' && typeof ctx.noteTurnQueue === 'function') {
    try {
      ctx.noteTurnQueue(sessionId, {
        pending: hook.pending,
        kind: bindSignal ? bindSignal.kind : null,
        // Only a real turn START proves a queued prompt ran. The binding posts `busy` for the end
        // of a UI prompt too (#529), and taking that as a started turn would release a hold that
        // was right — so the extension says which one this is rather than the kind being read for
        // something it does not mean.
        // Nor does a maintenance turn (spec 45): it is not the prompt a hold is waiting for.
        turnStart: hook.turn_start === true && hook.quiet !== true,
      });
    } catch (err) {
      ctx.log.warn(`[session-bind] queue state not recorded: ${err.message}`);
    }
  }

  // A subagent edge (#769) says nothing about the session's own busy state and must not touch a held
  // ready: it goes out the way the SubagentStart / SubagentStop hooks do, and nothing else happens.
  if (bindSignal && (bindSignal.kind === 'subagent-live-start' || bindSignal.kind === 'subagent-live-stop')) {
    const mainWindow = ctx.getMainWindow();
    // A review session's subagents stay off the attention channel too (spec 39); the timeline below records them.
    if (mainWindow && !mainWindow.isDestroyed() && !isReviewSession(sessionId)) {
      mainWindow.webContents.send('attention-signal', {
        sessionId,
        kind: bindSignal.kind,
        reason: bindSignal.reason,
        source: bindSignal.source,
        agentId: bindSignal.agentId,
        agentType: null,
      });
      ctx.log.info(`[attention-bind] session=${sessionId} kind=${bindSignal.kind} agentId=${bindSignal.agentId}`);
    }
    if (ctx.sendTimelineSignal) {
      ctx.sendTimelineSignal(sessionId, { kind: bindSignal.kind, reason: bindSignal.reason, source: bindSignal.source });
    }
    return;
  }

  // The user stopped the turn (#937). Nothing is waiting for them, so no "ready".
  if (bindSignal && bindSignal.kind === 'interrupted') {
    const deliver = () => {
      const mainWindow = ctx.getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed() && !isReviewSession(sessionId)) {
        mainWindow.webContents.send('attention-signal', { sessionId, kind: bindSignal.kind, reason: bindSignal.reason, source: bindSignal.source, agentId: null, agentType: null });
      }
      ctx.log.info(`[attention-bind] session=${sessionId} kind=interrupted`);
      if (ctx.sendTimelineSignal) ctx.sendTimelineSignal(sessionId, { kind: bindSignal.kind, reason: bindSignal.reason, source: bindSignal.source });
    };
    // A prompt queued behind the stopped turn runs at once and announces nothing: whether one does is asked a moment later
    // (`turn-hold.js`). This also takes the place of a "finished" held for the stopped turn.
    // A producer that waited itself (`terminal/program-status.js`) says `settled`.
    if (ctx.settleInterrupt && hook.settled !== true) ctx.settleInterrupt(sessionId, deliver);
    else deliver();
    return;
  }

  if (bindSignal) {
    // `needs-attention` from a binding is a CLI blocked on a question mid-turn (#529): it is
    // attention AND it is the end of being busy. The classifier states the second half as `busy`,
    // because it cannot be derived from `kind` — "the agent asked something" says nothing about
    // whether it is still working, and only this source knows that it is not.
    const busy = typeof bindSignal.busy === 'boolean' ? bindSignal.busy : bindSignal.kind === 'busy';
    const deliver = () => {
      const mainWindow = ctx.getMainWindow();
      // A session a review started (spec 39) raises nothing: no busy edge and no attention signal reach the window,
      // so no notification, inbox entry, chime or badge. The timeline below still records the edge. Keyed on the
      // session's flag, never on a backend. The cost, accepted: the review row shows no busy indicator.
      // A maintenance turn (spec 45, E8) is the same for its length: nobody is waiting for it, and a busy edge reaching the
      // window would clear a Ready the user has not read yet.
      if (isReviewSession(sessionId) || hook.quiet === true) {
        if (typeof ctx.log.debug === 'function') ctx.log.debug(`[attention-bind] session=${sessionId} kind=${bindSignal.kind} held back: ${hook.quiet === true ? 'maintenance' : 'a review session'}`);
      } else if (mainWindow && !mainWindow.isDestroyed()) {
        // Third arg = exact backend lifecycle edge. Renderer keeps OSC/store guesses from clearing a
        // Ready row, but a terminal-bound lifecycle hook is the user's new turn and must clear it.
        mainWindow.webContents.send('cli-busy-state', sessionId, busy, true);
        if (bindSignal.kind === 'needs-attention') {
          mainWindow.webContents.send('attention-signal', {
            sessionId,
            kind: bindSignal.kind,
            reason: bindSignal.reason,
            source: bindSignal.source,
            agentId: null,
            agentType: null,
          });
          ctx.log.info(`[attention-bind] session=${sessionId} kind=${bindSignal.kind} reason="${bindSignal.reason}"`);
        }
      }
      if (ctx.sendTimelineSignal) {
        // `busy` travels on this channel too, and it is load-bearing (#529). The window that RENDERS
        // a session receives only this one, and its half of the engine has nothing to do with an
        // attention signal it may not raise — so without the activity edge it kept the spinner
        // turning behind a flag it cannot see, which is exactly the state the waiting signal removes.
        ctx.sendTimelineSignal(sessionId, {
          kind: bindSignal.kind,
          source: bindSignal.source,
          reason: bindSignal.reason,
          ...(typeof bindSignal.busy === 'boolean' ? { busy: bindSignal.busy } : {}),
          ...(hook.quiet === true ? { maintenance: true } : {}),
        });
      }
    };

    // A maintenance edge neither waits on the turn-hold nor cancels a "finished" the hold has for the user's own turn.
    if (hook.quiet === true) {
      deliver();
      return;
    }

    // An `idle` edge is this backend saying "the agent finished", and it is exactly as untrustworthy
    // as Claude's `Stop` (#495): a prompt queued mid-turn is not announced again, so delivering it
    // would leave the session on Ready through the work that follows. Same shape as the attention
    // hook's in `handleHookRequest`, and the reason `readTurnQueue` exists for Pi at all (#530) — without this the
    // descriptor answers a question nobody asks.
    if (bindSignal.kind === 'idle' && ctx.holdReady) {
      if (!ctx.holdReady(sessionId, deliver)) deliver();
    } else {
      if (ctx.cancelHeldReady) ctx.cancelHeldReady(sessionId);
      deliver();
    }
  }
}

/**
 * @returns {http.Server} the live server. main.js ignores it; a test needs it to close the socket it
 *   opened, or `node --test` waits on the handle forever.
 */
function startAttentionHookServer() {
  if (attentionHookServer) return attentionHookServer;
  // The SERVER is not what #219 blocked — writing into the user's shared ~/.claude/settings.json is. This
  // is a loopback listener that touches nothing outside this process, and since #223 a dev build needs it
  // too: the per-spawn clear binding goes through our OWN settings file, so it works everywhere the app
  // runs. `hookWritingAllowed()` still gates every write to the shared file, which is where it belongs.
  attentionHookToken = crypto.randomUUID();
  const server = http.createServer((req, res) => handleHookRequest(req, res));
  // Set the guard immediately (not inside the listen callback) so a second call
  // while the socket is still binding cannot create a second server (issue #76).
  attentionHookServer = server;
  server.on('error', (err) => ctx.log.error(`[attention-hook] server error: ${err.message}`));
  // A closed server must not be handed back as live on the next start (it would never re-listen). Clearing
  // the guards on close lets a restart create a fresh one — in production this only happens at quit.
  server.on('close', () => { if (attentionHookServer === server) { attentionHookServer = null; attentionHookPort = null; } });
  server.listen(0, '127.0.0.1', () => {
    attentionHookPort = server.address().port;
    ctx.log.info(`[attention-hook] listening on 127.0.0.1:${attentionHookPort}`);
    // Re-stamp the live port into settings.json if the feature is already on.
    try {
      if (attentionHooksEnabled()) writeClaudeAttentionHook(attentionHookPort);
    } catch (err) {
      ctx.log.error(`[attention-hook] failed to refresh hook on startup: ${err.message}`);
    }
  });
  return server;
}

function readClaudeSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch {
    return {};
  }
}

// How many times a write may be re-derived on a file that moved under it — the same shape, and the same
// reasoning, as `backends/claude/config.js` (#533).
const SETTINGS_WRITE_ATTEMPTS = 3;

/**
 * Read Claude's shared settings, let `mutate` change them, and write the result back — atomically, and
 * without overwriting a change this app has not seen.
 *
 * **Two things this replaces, and both were real.** The writes here used to be `fs.writeFileSync`, on the
 * very file `docs/specs/24-resource-editing.md` names as its motivating case: no baseline, so a CLI
 * session editing its own settings between our read and our write lost that edit; and no atomic rename,
 * so a CLI reading mid-write got a truncated file it would refuse to start on.
 *
 * **And a parse failure is now a refusal, not an empty object.** `readClaudeSettings` answers `{}` for a
 * file it cannot parse, which is right for reading and catastrophic for writing: the round trip turned a
 * settings file with one syntax error into an empty one, taking every hook the user had with it.
 *
 * `mutate` returns the object to write, or `null` to write nothing. It runs once per attempt, so it must
 * read what it needs off the settings it is handed.
 *
 * Answers `{ ok }` and, when it refused, a `reason` written for a reader. That is not decoration: the
 * write used to THROW on a filesystem failure and the IPC handler turned that into `{ ok: false }`, so a
 * refusal that merely returns is a toggle the user is told succeeded while nothing was written.
 */
function mutateClaudeSettings(mutate) {
  for (let attempt = 1; attempt <= SETTINGS_WRITE_ATTEMPTS; attempt++) {
    let raw = null;
    try { raw = fs.readFileSync(settingsPath(), 'utf8'); } catch { raw = null; }

    let settings;
    if (raw === null) {
      settings = {};
    } else {
      try {
        settings = JSON.parse(raw);
      } catch (err) {
        ctx.log.warn(`[attention-hook] ${path.basename(settingsPath())} is not valid JSON — left untouched: ${err.message}`);
        return refused(`${path.basename(settingsPath())} is not valid JSON, so it was left untouched. Fix the file and try again.`);
      }
    }

    const next = mutate(settings);
    if (next === null) return { ok: true };

    try { fs.mkdirSync(path.dirname(settingsPath()), { recursive: true }); } catch { /* the write reports it */ }
    const res = writeTextFile(settingsPath(), `${JSON.stringify(next, null, 2)}
`, {
      expectPrevious: raw,
      mustExist: false,
    });
    if (res.ok) return { ok: true };
    if (res.code === 'stale') continue;      // the CLI wrote first: re-derive against what it left
    ctx.log.warn(`[attention-hook] could not write ${path.basename(settingsPath())}: ${readableError(res.cause, 'the file could not be saved')}`);
    return refused(readableError(res.cause, "Could not update the CLI's settings file.", ctx.log));
  }
  ctx.log.warn(`[attention-hook] ${path.basename(settingsPath())} kept changing while it was being written`);
  return refused(`${path.basename(settingsPath())} kept changing while it was being written. Try again.`);
}

/** A refusal with a sentence a reader can act on — never the errno's own text, which names the path. */
function refused(reason) {
  return { ok: false, reason };
}

// Remove only Switchboard-owned HTTP handlers (identified by the sentinel URL),
// pruning now-empty matcher groups and hook events. Leaves all other user hooks
// untouched — this is what makes the change reversible.
function stripSwitchboardHooks(settings) {
  if (!settings || !settings.hooks || typeof settings.hooks !== 'object') return settings;
  for (const event of Object.keys(settings.hooks)) {
    const groups = settings.hooks[event];
    if (!Array.isArray(groups)) continue;
    const keptGroups = [];
    for (const group of groups) {
      if (group && Array.isArray(group.hooks)) {
        group.hooks = group.hooks.filter(
          (h) => !(h && typeof h.url === 'string' && h.url.includes(ATTENTION_HOOK_MARK)),
        );
        if (group.hooks.length > 0) keptGroups.push(group);
      } else {
        keptGroups.push(group);
      }
    }
    if (keptGroups.length > 0) settings.hooks[event] = keptGroups;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return settings;
}

/** Writes the hooks. Returns what `mutateClaudeSettings` answered, so a caller can say what happened. */
function writeClaudeAttentionHook(port) {
  if (!port) return { ok: true };
  if (!hookWritingAllowed()) return { ok: true }; // dev build: never touch the shared ~/.claude/settings.json (#219)
  const url = `http://127.0.0.1:${port}${ATTENTION_HOOK_MARK}?t=${attentionHookToken}`;
  const outcome = mutateClaudeSettings((current) => {
    const settings = stripSwitchboardHooks(current);
    if (!settings.hooks) settings.hooks = {};
    // Claude Code blocks on the hook response. The server is on 127.0.0.1 and answers
    // in milliseconds, so a long timeout only ever buys latency once nothing is
    // listening — which is exactly the case a crash leaves behind (#125).
    const HOOK_TIMEOUT_SEC = 1;
    const addHook = (event, matcher) => {
      if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];
      settings.hooks[event].push({ matcher: matcher || '', hooks: [{ type: 'http', url, timeout: HOOK_TIMEOUT_SEC }] });
    };
    addHook('Notification', ''); // permission_prompt / idle_prompt / elicitation / …
    addHook('Stop', ''); // agent finished responding (matcher ignored for Stop)
    addHook('UserPromptSubmit', ''); // turn start → "Working" (TUI sessions emit no OSC-0 spinner)
    // Subagent lifecycle → the two-color overlay + the nested running indicator (#119).
    // Both events carry the parent session_id and the subagent's agent_id, and
    // SubagentStop fires at the subagent's real end. An empty matcher (which these
    // events match against the agent *type*) catches every agent type.
    addHook('SubagentStart', '');
    addHook('SubagentStop', '');
    return settings;
  });
  if (outcome.ok) ctx.log.info(`[attention-hook] wrote hooks to ${settingsPath()} (${url})`);
  return outcome;
}

function removeClaudeAttentionHook() {
  // A dev build never wrote (see hookWritingAllowed), so it must not strip either — stripSwitchboardHooks
  // removes EVERY sentinel entry, so a dev quit would otherwise clobber the installed app's live hook (#219).
  if (!hookWritingAllowed()) return { ok: true };
  if (!fs.existsSync(settingsPath())) return { ok: true };
  const outcome = mutateClaudeSettings((current) => stripSwitchboardHooks(current));
  if (outcome.ok) ctx.log.info(`[attention-hook] removed Switchboard hooks from ${settingsPath()}`);
  return outcome;
}

/**
 * @param {Electron.IpcMain} ipc  passed in, not required — see the header: this module stays
 *   Electron-free so its trust boundary can be tested.
 */
function registerIpc(ipc) {
  // Renderer toggles the setting then calls this to write/remove the ~/.claude hook.
  ipc.handle('configure-attention-hook', (_event, enabled) => {
    try {
      // A refused write is reported as one. The old `fs.writeFileSync` THREW on a filesystem failure and
      // the catch below turned that into an answer; once the write refuses by returning instead, a handler
      // that ignores it tells the user their hooks are wired when nothing was written.
      let outcome = { ok: true };
      if (enabled) {
        // Dev builds don't write to the user's shared ~/.claude/settings.json unless opted in (#219) — tell
        // the renderer so it can note why the toggle didn't take effect.
        if (!hookWritingAllowed()) return { ok: true, devBlocked: true };
        if (!attentionHookServer) startAttentionHookServer();
        // If the server is still binding, the listen callback will stamp the port.
        if (attentionHookPort) outcome = writeClaudeAttentionHook(attentionHookPort);
      } else {
        outcome = removeClaudeAttentionHook();
      }
      if (!outcome.ok) return { ok: false, error: outcome.reason };
      return { ok: true };
    } catch (err) {
      ctx.log.error(`[attention-hook] configure failed: ${err.message}`);
      return { ok: false, error: readableError(err, "Could not update the CLI's settings file.") };
    }
  });
}

module.exports = {
  init,
  registerIpc,
  deliverBindSignal,
  startAttentionHookServer,
  removeClaudeAttentionHook,
  attentionHooksEnabled,
  // Exported for the tests — the token check and the settings.json rewrite are the trust boundary and
  // the reversibility promise; both are testable only from here.
  handleHookRequest,
  stripSwitchboardHooks,
  ATTENTION_HOOK_MARK,
  claudeSettingsJson,
  // #223: the spawn path asks for the URL a terminal's binding hook should post to. Null while the
  // server has no port yet — the caller then launches without a binding and falls back to the
  // single-live-session rule, which is what happens on every backend that declares no binding at all.
  CLEAR_BIND_MARK,
  clearBindUrl: (tag) => bindUrl(CLEAR_BIND_MARK, tag),
  // #303: the same idea for "this terminal is on that session, now".
  SESSION_BIND_MARK,
  sessionBindUrl: (tag) => bindUrl(SESSION_BIND_MARK, tag),
};

function bindUrl(mark, tag) {
  return attentionHookPort && attentionHookToken && tag
    ? `http://127.0.0.1:${attentionHookPort}${mark}?t=${attentionHookToken}&tag=${encodeURIComponent(tag)}`
    : null;
}
