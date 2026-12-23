// Tying a Claude `/clear` to the terminal it happened in (#223) — Claude's half of a neutral seam.
//
// WHY THIS FILE EXISTS AT ALL. `/clear` mints a new session id and a new transcript while the PTY keeps
// running, and Claude records NO link between the two: measured over a real store, 0 of 177 transcripts
// carry a parent key and every `leafUuid` points at its own file. So the core cannot read the answer
// anywhere; the CLI has to be asked to say it as it happens.
//
// HOW. At spawn we write a settings file for THIS terminal and pass it as `--settings`. It registers one
// hook — `SessionEnd` with `reason: clear` — whose URL carries this terminal's tag. When the user clears,
// Switchboard receives "terminal <tag> just ended session <id>", which is the binding no heuristic could
// produce.
//
// WHAT WAS MEASURED (three PTY runs against the real CLI, v2.1.215), because each of these decided a
// detail here:
//   - `--settings <file>` DOES install hooks, and the file survives repeated clears in one process.
//   - `SessionEnd` fires with `reason: "clear"` carrying the OLD session id. (Reports that it does not
//     fire on /clear are stale for this version.)
//   - `SessionStart` does not fire as an `http` hook. Measured again on v2.1.355
//     (`scripts/measure-claude-session-start.js`): from the same `--settings` file a `command` hook DOES get it, with
//     source `startup`, `resume` and `clear`, the last one carrying the NEW id. (The v2.1.215 runs saw neither kind
//     fire.) This file registers `http` only, for the reason at `bindingSettings`, so the child id is NOT available at
//     BIRTH this way — see the second hook below for what is.
//   - An empty matcher means "every reason"; `clear` scopes to the one we want.
//
// WHAT WAS MEASURED THE SECOND TIME (#303, one run against the real CLI in `-p` mode, all six events
// registered from a `--settings` file): `UserPromptSubmit`, `Stop` and `SessionEnd` all fired and all
// carried `session_id`; `SessionStart` did not. So the id IS reachable from this file — one turn
// late rather than at birth, which is early enough to follow a terminal that moved for a reason nobody
// enumerated. That is the whole of #303: a `/clear` announces itself, an in-place restart does not, and
// the core had no signal for anything outside the list it knew.
//
// The file is written per spawn, under the app's own userData — never into the user's shared
// ~/.claude/settings.json, which is what #219 is about and what makes this work with no opt-in.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createVersionGate, parseVersion } = require('../cli-version');
const { findOnPath } = require('../file-store');

/** A tag identifies the TERMINAL, and must outlive every re-key: the session id changes on each clear. */
function newTerminalTag() {
  return crypto.randomUUID();
}

/**
 * The settings blob handed to `claude --settings`.
 *
 * Two questions, two hooks, and nothing else: this file is passed to a CLI the user did not configure for
 * us, so it declares the minimum that answers them. `http` on purpose — a `command` hook's stdout is
 * injected into the session context, and anything printed there would silently prepend text to every
 * cleared session.
 *
 *   - `SessionEnd:clear` → "this terminal ENDED that session by clearing" (#223). Names the parent, which
 *     is the one thing no transcript records.
 *   - `UserPromptSubmit` + `Stop` → "this terminal IS that session" (#303). Restated every turn, so a
 *     move the core has no detector for still gets followed. Both events, not one: a session that is
 *     resumed and answers without a new prompt would otherwise not report until the user typed, and a
 *     session that is still mid-turn would not report until it stopped.
 *
 *   - `Interrupt` → "the turn was stopped, and by whom" (#937). An interrupted turn fires no `Stop`. Only with
 *     `interrupt: true`: a CLI older than 2.1.335 does not know the event and opens every session with a "Settings
 *     Warning" dialog that waits for a key (measured on 2.1.330).
 *
 * `sessionUrl` is optional so a caller that only wants the clear binding (an older wiring, a test) keeps
 * exactly the previous file.
 */
function bindingSettings({ url, sessionUrl, interrupt = false }) {
  const hooks = {
    SessionEnd: [
      { matcher: 'clear', hooks: [{ type: 'http', url, timeout: 3 }] },
    ],
  };
  if (sessionUrl) {
    // A SHORTER timeout than the clear hook's, on purpose. This one runs twice per TURN rather than once
    // per clear, and it sits on the turn's critical path — a Switchboard that is alive but wedged would
    // otherwise cost the user up to 3s at both ends of every turn. Losing a binding post is cheap: the
    // next turn re-states it, so the worst case is that an adoption lands one turn late. A loopback POST
    // that has not answered within a second is not going to.
    const post = [{ hooks: [{ type: 'http', url: sessionUrl, timeout: 1 }] }];
    hooks.UserPromptSubmit = post;
    hooks.Stop = post;
    if (interrupt) hooks.Interrupt = post;
  }
  return { hooks };
}

/**
 * Write the per-terminal settings file. Returns its path, or null when anything about it fails — a
 * failure here must never stop a session from launching, it only costs the precise binding.
 *
 * `dir` is the caller's (userData), so this module needs no Electron.
 */
function writeBindingSettings({ dir, tag, url, sessionUrl, interrupt, log } = {}) {
  if (!dir || !tag || !url) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `claude-binding-${tag}.json`);
    fs.writeFileSync(file, JSON.stringify(bindingSettings({ url, sessionUrl, interrupt }), null, 2), { encoding: 'utf8', mode: 0o600 });
    return file;
  } catch (err) {
    if (log) log.warn(`[clear-binding] could not write settings for tag=${tag}: ${err.message}`);
    return null;
  }
}

// The first CLI that knows the `Interrupt` hook, read from the `claude` on PATH, once per installed binary.
const interruptGate = createVersionGate([2, 1, 335]);
const VERSION_WAIT_MS = 2000;


// An npm install on Windows puts a `claude.cmd` on PATH, which does not start without a shell. Its package says the version.
function shimVersion(file) {
  try { return parseVersion(JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'), 'utf8')).version); } catch { return null; }
}

// Sessions restored together ask at the same moment: one child process answers them all.
const asking = new Map(); // file -> the promise of its version
function versionOf(gate, file) {
  if (/\.(cmd|bat|ps1)$/i.test(file)) return Promise.resolve(shimVersion(file));
  if (!asking.has(file)) asking.set(file, gate.installedVersion(file).finally(() => asking.delete(file)));
  return asking.get(file);
}

/** Does the installed CLI know the event? Only a version that was read says yes, and a launch waits for it no longer than this. */
async function knowsInterrupt({ gate = interruptGate, find = findOnPath, waitMs = VERSION_WAIT_MS } = {}) {
  const file = find('claude');
  if (!file) return false;
  let timer;
  const version = await Promise.race([versionOf(gate, file), new Promise((r) => { timer = setTimeout(() => r(null), waitMs); })]);
  clearTimeout(timer);
  return !!version && !gate.olderThan(version);
}

/**
 * What a hook payload says in the binding's neutral words, or null for one that says nothing there (#937). `source` is `user`,
 * `session` or `system` (Claude's documentation; only `user` was measured); a word not known counts as the system.
 */
function readBindSignal(payload) {
  // The user sent a prompt: an interrupt still waiting to be judged is about the turn before it.
  if (payload && payload.hook_event_name === 'UserPromptSubmit') return { kind: 'submitted' };
  if (!payload || payload.hook_event_name !== 'Interrupt') return null;
  return { kind: 'interrupted', by: payload.source === 'user' || payload.source === 'session' ? payload.source : 'system' };
}

/** Best-effort removal when the terminal is gone. A leftover file is harmless but pointless. */
function removeBindingSettings(file, log) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (err) {
    if (err && err.code !== 'ENOENT' && log) log.debug(`[clear-binding] could not remove ${file}: ${err.message}`);
  }
}

module.exports = { knowsInterrupt, readBindSignal, newTerminalTag, bindingSettings, writeBindingSettings, removeBindingSettings };
