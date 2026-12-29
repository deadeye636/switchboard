// --- Dialogs & session launch helpers ---
// Depends on globals: launchNewSession, cachedProjects, cachedAllProjects, sessionMap,
// pendingSessions, openSessions, activePtyIds, refreshSidebar, pollActiveSessions (app.js)
// Depends on: ICONS (icons.js), backend-registry.js (launchableBackends/getBackend/refreshBackendCaches),
//   backend-icons.js (renderBackendIcon)
// The Add Project dialog (#675) also reaches for: window.settingsProjectTags (panels/settings-project-tags.js,
//   the tag chip editor), window.bookmarksTags.pickColor (bookmarks-tags.js, a tag's default colour),
//   window._refreshProjectTagFilter (shell/sidebar-filters.js), loadProjects (app.js), showControlMessage
//   (control-dialogs.js) and settingsOwnerPath (shared/worktree-path.js) — all resolved at call time.
// The view of an owner/driver pair (#670) — `sessionViewOf`, also read by shell/sidebar-session-row.js —
//   registers two palette actions at parse time through registerCommandAction (shell/command-actions.js,
//   loaded earlier), and reaches at call time for focusedActionSession and openSession (app.js),
//   cleanDisplayName, showControlToast (control-dialogs.js) and window.api.resetSessionView.

// Terminal glyphs, shared by the Terminal group of the launch picker (plain terminal, external
// terminal, custom command, saved launchers) so the rows read as one family.
const TERMINAL_POPOVER_ICON = '<svg class="popover-option-icon terminal-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/></svg>';
const EXTERNAL_TERMINAL_POPOVER_ICON = '<svg class="popover-option-icon terminal-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"/><path d="M15 3h6v6"/><path d="M21 3l-7 7"/></svg>';

// Map a backend's `configFields` values (backendDefaults.<id>.<opt>) onto sessionOptions.
// The stored blob is AUTHORITATIVE for the keys it contains, so an explicitly-off toggle really does
// turn the option off. `false` is therefore KEPT, not dropped: an option whose default is ON (Claude's
// IDE emulation) can only be switched off by sending the false — dropping it would silently restore
// the default. Only an empty/absent value means "not set".
function applyBackendDefaultsToOptions(options, defaults) {
  if (!defaults || typeof defaults !== 'object') return options;
  for (const [key, value] of Object.entries(defaults)) {
    if (value === '' || value == null) { delete options[key]; continue; }
    options[key] = value;
  }
  return options;
}

// The ONE place this file may name a backend, and why it is not a guess (#212). Everything else that
// used to write `|| 'claude'` now resolves to the first LAUNCHABLE backend — Claude can be disabled
// (#162), and a fallback that names it offers a row that cannot start. (There were two until #246
// removed the scheduler, whose Claude-only transcript format was the second.)
//
// A TEMPLATE RECORD SAVED BEFORE #161 carries no `baseId`: back then a template was always a bundle
// of ANTHROPIC_* variables on Claude, because Claude was the only backend. Reading such a record as
// Claude MIGRATES it — it states what was true when it was written.
const LEGACY_TEMPLATE_BASE = 'claude';

// The first LAUNCHABLE backend — what to fall back on when nobody has named one. Never a hardcoded id.
const firstLaunchableId = () =>
  (typeof window.firstLaunchableBackendId === 'function' ? window.firstLaunchableBackendId() : '');

// A template (Axis-A) runs its BASE backend's binary, so its launch options are that backend's — it
// declares no schema of its own. Every dialog and every launch asks these two for "which fields?" and
// "which values?", so the answer is the same everywhere.
//
// This used to say "the CLAUDE binary" and reach for `getBackend('claude')`. A template can now name the
// backend it runs on (#161), so a Codex template offers Codex' options, not Claude's.
//
// Only ever reached for a profile (both callers gate on `isProfile`), so the fallback is exactly the
// pre-#161 record case and nothing else.
function baseIdOf(backend) {
  return (backend && backend.isProfile && backend.baseId) || LEGACY_TEMPLATE_BASE;
}

function schemaBackendOf(backend) {
  if (backend && backend.isProfile && window.getBackend) {
    return window.getBackend(baseIdOf(backend)) || backend;
  }
  return backend;
}

// The stored defaults that apply to this backend — the cascade, resolved per option:
//
//     backend default (configFields)  →  app tool switch (#970)  →  global  →  project  →  template
//
// A template INHERITS its base backend's defaults and overrides only the options it explicitly set.
// Without the inheritance a Codex template would launch without the sandbox the user chose for Codex;
// without the override the template's own settings would be values nothing ever reads.
//
// `backendDefaults[templateId]` is the LEGACY layer: template options used to live in the settings blob,
// keyed by the template's id. They now live in the template record itself (one thing, one store, one
// save button), and the record wins — but an existing entry is still honoured rather than silently
// dropped, because a user who set it meant it.
function storedDefaultsFor(effective, backend) {
  const all = (effective && effective.backendDefaults) || {};
  if (!backend) return {};
  // Main layers each scope on its own (#761) and hands the result as `launchDefaults`. Re-layering the merged
  // `backendDefaults` here cannot give the same answer: a project value under a driver would lose to a global
  // value under its owner. The path below is the fallback for an answer that carries no `launchDefaults`.
  const launch = effective && effective.launchDefaults;
  // The FULL registry (not the launchable subset): a driver keeps the shared values stored under its owner
  // even when that owner is switched off. The launching descriptor is added when the cache lacks it.
  const byId = { ...(window._backendsById || {}) };
  if (!byId[backend.id]) byId[backend.id] = backend;
  const layered = (b) => (launch && launch[b.id])
    || { ...backendModes.appToolLayer(effective && effective.appToolDefaults, b, byId), ...backendModes.launchLayer(all, b, byId) };
  if (backend.isProfile) {
    const base = byId[baseIdOf(backend)] || { id: baseIdOf(backend) };
    return {
      ...layered(base),                    // the base backend's global ⊕ project defaults, shared layer included
      ...(all[backend.id] || {}),          // legacy: options once stored against the template's id
      ...(backend.templateOptions || {}),  // the template itself — the top layer
    };
  }
  return { ...layered(backend) };
}

// The launch options for ONE backend: ONLY what somebody actually chose.
//
// A `configFields` default describes what the CLI does ANYWAY. It is documentation for the UI — the value
// a control shows when nobody has said otherwise — and it must not be written onto the command line.
//
// It used to be. Every non-empty default was seeded into the options and translated into a flag, so a
// plain Codex launch carried `-a on-request -s workspace-write` even though the user had never set
// either — silently overruling whatever they had configured in Codex' own `config.toml`. It went
// unnoticed because Claude has a sentinel (`permissionMode: 'default'`, which its buildLaunch throws
// away) and Codex and Hermes do not: for them a default becomes a real flag.
//
// Not to be confused with #163, which is the other half of the same idea one layer up: what gets
// STORED. The settings blob was clean already; the argv was not.
//
// `backendId` rides along so main.js routes the spawn.
async function resolveLaunchOptionsFor(project, backendId) {
  const backend = window.getBackend ? window.getBackend(backendId) : null;

  const effective = await window.api.getEffectiveSettings(project.projectPath);
  const options = {};
  applyBackendDefaultsToOptions(options, storedDefaultsFor(effective, backend));

  options.backendId = backendId;
  // A profile is a user-created Axis-A backend; record it in the overlay as the profile too (§5.7).
  if (backend && backend.isProfile) options.profileId = backendId;
  return options;
}

// The model list and the levels it narrows (#878) are lib/model-choices.js's, shared with the backend settings.
function textControlHtml(id, field, value, backendId, disabled) {
  const dis = disabled ? 'disabled' : '';
  const modelList = window.modelChoices.inputAttrs(field, backendId, `${id}-models`) + window.modelChoices.notesAttrs(field, backendId);
  const datalist = field.modelDiscovery ? `<datalist id="${escapeHtml(id)}-models"></datalist>` : '';
  return `<input type="text" class="settings-input" id="${escapeHtml(id)}" value="${escapeHtml(value == null ? '' : String(value))}"${modelList} ${dis}>${datalist}`;
}

function bindModelDiscovery(root) {
  window.modelChoices.bind(root);
}

/**
 * What the CONFIGURE dialog shows for a field: the effective value, so the dialog tells the truth
 * (backend default → global → project → template). Showing it is not the same as sending it.
 */
function displayValueOf(field, stored) {
  return stored[field.id] !== undefined ? stored[field.id] : field.default;
}

/**
 * Is this field an OVERRIDE for this one session?
 *
 * The Configure dialog sits ON TOP of the cascade (backend default → global → project → template). So a
 * field left alone is not "send nothing" — it is "whatever already applies", which may well be a value
 * the user stored. Only a field they deliberately take over is an override.
 *
 * `inherit` is the per-option marker, and it starts ticked for EVERY field: opening this dialog changes
 * nothing until you say so. It is not "use the backend's default" (the value shown may be yours, not the
 * CLI's) — it is "use what already applies".
 *
 * An override is sent even when its value happens to equal our descriptor default. That is not pedantry:
 * if a user's `config.toml` says `read-only` and our default says `workspace-write`, then "workspace-write
 * for this session" is a real instruction, and a rule that compared values could not express it — it
 * looked like "same as the default" and vanished. The marker is the difference between what a value IS
 * and what it MEANS.
 *
 * An empty text field stays nothing: there is no such thing as an empty `--model`.
 */
function isSessionOverride(field, value, inherit) {
  if (inherit) return false;
  return value !== '';
}

// Fork = a NEW session seeded from an existing one, so it runs on THAT session's backend with THAT
// backend's launch options. Resolving Claude's defaults here (as this did) would hand a Claude model to
// `pi --fork` — the same class of bug as the reattach path.
// `extra` carries an answer the user already gave for this fork (#927: `accountChoice`).
async function forkSession(session, project, extra = null) {
  // `sessionBackendId` carries its own documented fallback for a session that predates provenance, so the
  // one here only fires when backend-registry.js has not loaded at all — a load-order accident, not a
  // session without a backend. Answer with something launchable rather than a name that may be disabled.
  const backendId = (typeof sessionBackendId === 'function' ? sessionBackendId(session) : null) || firstLaunchableId();

  // A backend that names its own sessions (Codex, Hermes, Pi) only knows a session once it has written
  // its store record — i.e. after the agent has answered. Before that the only id we hold is ours, and
  // `pi --fork <our-uuid>` just says "No session found". Ask first, so the user gets a sentence instead
  // of a dead tab.
  try {
    const can = await window.api.backends.canFork((extra && extra.forkFrom) || session.sessionId);
    if (can && can.ok === false) {
      showControlMessage({ title: 'Cannot fork this session yet', message: can.reason, tone: 'warning' });
      return;
    }
  } catch { /* the spawn path guards this too — never block a fork on a failed probe */ }

  const options = await resolveLaunchOptionsFor(project, backendId);
  options.forkFrom = session.sessionId;
  if (extra && extra.accountChoice) options.accountChoice = extra.accountChoice;
  if (extra && extra.forkAt) options.forkAt = extra.forkAt;
  if (extra && extra.forkFrom) options.forkFrom = extra.forkFrom;
  return launchNewSession(project, options);
}

/**
 * The conversation as it was before one of its prompts, in a session of its own (#924, spec 55). `forkAt` is the last
 * message the copy keeps; without one the prompt was the first, so nothing is kept and a new session is started on the
 * same options. `forkFrom` is the session to copy when it is not this one: a fork that had no turn yet has no transcript, so
 * its parent is copied. The prompt's words go into the input, unsent: going back is for asking something else.
 */
async function forkSessionBefore(session, { forkAt, forkFrom, text } = {}) {
  const project = { projectPath: session.projectPath };
  const backendId = (typeof sessionBackendId === 'function' ? sessionBackendId(session) : null) || firstLaunchableId();
  const newId = forkAt
    ? await forkSession(session, project, { forkAt, forkFrom })
    : await launchNewSession(project, await resolveLaunchOptionsFor(project, backendId));
  const entry = newId ? openSessions.get(newId) : null;
  if (entry && entry.conversation && text) entry.conversation.insertText(text);
}

/**
 * A resume that cannot happen because something else is running the session (#172).
 *
 * Reached from two places, deliberately the same dialog: the pre-spawn refusal (the answer was already
 * known) and the exit handler (it was not, the tab died, main asked afterwards). The user should not be
 * able to tell which one caught it — the difference is only whether a terminal flashed.
 *
 * Three ways out, and the middle one is not a courtesy. If the CLI's list is ever wrong, "Resume anyway"
 * is what keeps a false refusal from locking someone out of their own session.
 *
 * A FOURTH appears only when the backend can name the process (#607). "Resume anyway" leaves the CLI to
 * refuse a second time, which is the honest answer when the list might be wrong and no answer at all when
 * it is right — so where the process is known, stopping it is the route that actually ends in the session
 * opening. It is offered last and worded as what it does, because it is the one button here that destroys
 * something.
 */
async function showResumeConflict({ sessionId, projectPath, owner, message, openerChoice = null } = {}) {
  if (!sessionId) return;
  const session = (typeof sessionMap !== 'undefined' && sessionMap.get(sessionId))
    || { sessionId, projectPath };
  const details = {};
  if (owner && owner.name) details['Running as'] = owner.name;
  if (owner && owner.pid) details['Process'] = `pid ${owner.pid}`;
  if (owner && owner.state) details['State'] = owner.state;

  // The pid rides on either kind (#606) — a background agent can carry one, and it names the process
  // holding the session. Worded exactly as `liveOwnerMessage` in the main process words it, because the
  // user cannot tell which of the two routes caught the conflict and the two must not disagree.
  const ownerPid = owner && owner.pid ? ` (pid ${owner.pid})` : '';
  const where = owner && owner.kind === 'background'
    ? `as a background agent${ownerPid}`
    : `in another terminal${ownerPid}`;
  // Said before the button is pressed, not after (#607), and it names both halves: what goes, and what
  // does not. A turn in flight is the only thing lost — the transcript is a file the CLI has already
  // written, so the session is still there to resume, which is the whole reason this button exists.
  const canStop = !!(owner && owner.canStop);
  const stopNote = canStop
    ? ' Stopping it ends whatever turn it is in the middle of; the session itself is kept.'
    : '';
  const choice = await showControlDialog({
    title: 'This session is already running',
    // `message` comes from main when the refusal did (it composed one from the backend's answer). Asked
    // BEFORE any spawn there is nothing to quote, so the same sentence is built here — deliberately the
    // same words, because the user cannot tell which route caught it and should not have to.
    message: (message || `This session is already running ${where}. Opening it a second time can be `
      + 'refused outright, and where it is not, both runs write into one transcript. Fork a copy to '
      + 'branch off from where it is now — or resume anyway if you know it is free.') + stopNote,
    details,
    tone: 'warning',
    confirmLabel: 'Fork a copy',
    secondaryLabel: 'Resume anyway',
    // Absent unless the backend named a process. A button that cannot do what it says is worse than one
    // that is not there.
    tertiaryLabel: canStop ? 'Stop it and resume' : undefined,
    // The one button here that destroys something, and it says so in its colour rather than only in the
    // sentence above it (#607).
    tertiaryDanger: true,
    cancelLabel: 'Cancel',
  });

  if (choice === true) {
    const project = findProjectForSession(session) || (projectPath ? { projectPath } : null);
    if (project) forkSession(session, project);
    return;
  }
  // The user has overruled the list. `ignoreLiveOwner` rides through the spawn guard as their answer,
  // and the CLI still gets the last word — if it really is held, the tab says so as it did before.
  // The view the user asked for (#670) rides along on both resumes, or the retry would open the other one.
  if (choice === 'secondary') {
    openSession(session, null, { ignoreLiveOwner: true, openerChoice });
    return;
  }
  if (choice === 'tertiary') await stopOwnerAndResume(session, openerChoice);
}

/**
 * Stop the process holding a session, then open it (#607).
 *
 * `ignoreLiveOwner` on the resume is not belt-and-braces: main refreshes the backend's list after the
 * kill, but that list is a cache with a minute-long TTL and a refresh is allowed to fail. Without the
 * flag, a stop that worked would be followed by this same dialog, quoting a process the user has just
 * watched the app end.
 *
 * A failure says so and stops there. The dialog is gone by then, so re-opening it would be a second
 * question about a decision already made — the session is exactly where it was, and Resume anyway is
 * still one click away on the next attempt.
 */
async function stopOwnerAndResume(session, openerChoice = null) {
  let result = null;
  try {
    result = await window.api.stopLiveOwner(session.sessionId);
  } catch (err) {
    result = { ok: false, error: (err && err.message) || 'The process could not be stopped.' };
  }
  if (!result || !result.ok) {
    showControlMessage({
      title: 'The session is still held',
      message: (result && result.error) || 'The process could not be stopped.',
      tone: 'warning',
    });
    return;
  }
  openSession(session, null, { ignoreLiveOwner: true, openerChoice });
}
window.showResumeConflict = showResumeConflict;

/**
 * A resume of a session whose working directory no longer exists (#862).
 *
 * The CLI would ask this itself (Pi: Continue, Fork or Cancel) and a terminal would stop at the question while a
 * piped session could not answer it, so main refuses first and this asks. Continue runs the session in the
 * project's folder; Fork starts the backend's ordinary fork there and keeps the original untouched. Cancel
 * loses nothing: the session is where it was. A backend that cannot do one of the two is not offered it.
 */
async function showMissingCwdChoice({ session, projectPath, info, message, openerChoice = null } = {}) {
  if (!session || !info) return;
  const canContinue = info.canContinue !== false;
  const canFork = info.canFork === true;
  if (!canContinue && !canFork) { showControlMessage({ title: 'Folder no longer exists', message, tone: 'warning' }); return; }
  const choice = await showControlDialog({
    title: 'The folder of this session no longer exists',
    message: (message || '') + (canContinue ? ' Continuing records this folder in the session; forking keeps the original as it is.' : ''),
    details: { 'Session ran in': info.storedCwd || '', 'This project': projectPath || '' },
    tone: 'warning',
    confirmLabel: canContinue ? 'Continue here' : 'Fork here',
    secondaryLabel: canContinue && canFork ? 'Fork here' : undefined,
    cancelLabel: 'Cancel',
  });
  const wantsFork = (choice === true && !canContinue) || choice === 'secondary';
  if (choice === true && canContinue) {
    openSession(session, null, { missingCwd: 'continue', openerChoice });
  } else if (wantsFork) {
    const project = findProjectForSession(session) || (projectPath ? { projectPath } : null);
    if (project) forkSession(session, project);
  }
}
window.showMissingCwdChoice = showMissingCwdChoice;

/**
 * A resume of a session that another account started (#927).
 *
 * The CLI asks this itself (exit, change login, or continue in a copy), and in a terminal that dialog waits where no
 * signal reaches the app, so main refuses first and this asks. Continue resumes the same session on the account that
 * is logged in now; Fork starts the backend's ordinary fork, a copy on this account, and leaves the original as it
 * is. Cancel loses nothing. Changing the login happens outside the app.
 */
async function showAccountMismatchChoice({ session, projectPath, info, message, openerChoice = null } = {}) {
  if (!session || !info) return;
  const canFork = info.canFork === true;
  const choice = await showControlDialog({
    title: 'This session belongs to another account',
    message: (message || '') + ' To use the other account instead, sign in to it and open the session again.',
    tone: 'warning',
    confirmLabel: 'Continue on this account',
    secondaryLabel: canFork ? 'Fork a copy' : undefined,
    cancelLabel: 'Cancel',
  });
  if (choice === true) {
    openSession(session, null, { accountChoice: 'continue', openerChoice });
  } else if (choice === 'secondary' && canFork) {
    const project = findProjectForSession(session) || (projectPath ? { projectPath } : null);
    // The answer rides along, so the fork is not asked about a second time.
    if (project) forkSession(session, project, { accountChoice: 'fork' });
  }
}
window.showAccountMismatchChoice = showAccountMismatchChoice;

/**
 * A fork of a session another account started (#927), asked from the launch itself: the copy belongs to the login
 * that is signed in now and the original stays as it is. Resolves true to fork, false to leave it.
 */
async function confirmForeignFork(info, message) {
  const choice = await showControlDialog({
    title: 'This session belongs to another account',
    message: (message || '') + ' The copy will belong to the account that is logged in now; the original stays as it is.',
    tone: 'warning',
    confirmLabel: 'Fork a copy',
    cancelLabel: 'Cancel',
  });
  return choice === true;
}


// Granting a backend trust in a project — the ONE confirm for it (#655). The Projects manager asks it from a
// trust chip, and a launch asks it when a backend that starts only in a trusted project was refused for this
// one. Two copies of this text would be two warnings that drift apart about the same permission.
// `sharedGate` is where the backend keeps the answer when that reaches further than the project (a
// repository root every checkout shares, #627); null when the answer is the project's own.
function confirmProjectTrustGrant({ label, projectName, sharedGate = null } = {}) {
  return showControlDialog({
    tone: 'danger',
    title: `Grant trust to this project — for ${label}?`,
    message: `Trusting a project lets ${label} run its tools, hooks and commands without asking. Only do this for code you know and control. It applies to ${label} alone.`
      + (sharedGate ? ` ${label} keeps this answer for the whole repository, so every checkout of it is trusted too.` : ''),
    details: [
      { label: 'Project', value: projectName },
      { label: 'Backend', value: label },
      ...(sharedGate ? [{ label: 'Trust kept for', value: sharedGate }] : []),
    ],
    confirmLabel: 'Grant trust',
    cancelLabel: 'Cancel',
  });
}

// A launch refused because the backend does not trust the project yet (`untrusted` on the spawn answer,
// #655). Asks the confirm above and, on a yes, writes the trust through the same call the Projects manager
// makes. Answers whether trust was granted, so the caller can start again; a refusal the user cancelled, or
// a write that failed, leaves the refusal standing in the tab.
async function grantTrustForLaunch(untrusted) {
  if (!untrusted || !untrusted.backendId || !untrusted.projectPath) return false;
  // The CLI the answer belongs to, which for a backend driving another's binary is the owner (spawn.js).
  const label = untrusted.trustLabel || untrusted.backendLabel || untrusted.backendId;
  const projectName = String(untrusted.projectPath).split(/[\\/]/).filter(Boolean).pop() || untrusted.projectPath;
  // Where the backend keeps the answer when that is a whole repository (spawn.js reads it from the backend).
  const ok = await confirmProjectTrustGrant({ label, projectName, sharedGate: untrusted.sharedGate || null });
  if (!ok) return false;
  let res = null;
  try { res = await window.api.setProjectTrust(untrusted.projectPath, untrusted.backendId, true); } catch { res = null; }
  if (!res || res.error || res.ok === false) {
    showControlMessage({
      title: 'Trust was not granted',
      message: (res && res.error) || `The trust answer could not be saved for ${label}.`,
      tone: 'warning',
    });
    return false;
  }
  return true;
}

function findProjectForSession(session) {
  const project = [...cachedAllProjects, ...cachedProjects].find(p =>
    p.sessions && p.sessions.some(s => s.sessionId === session.sessionId)
  );
  return project || (session.projectPath ? { projectPath: session.projectPath } : null);
}

// --- Tier-3 custom launchers (T-3.10) ---
// The effective list for one project: the GLOBAL list is a template for every project, a PROJECT
// entry overrides the same-id global one or adds a project-only launcher (merge in
// custom-launchers.js). Read straight from the two settings blobs — get-effective-settings cascades
// at top-level key granularity and would let a project list REPLACE the global one wholesale.
async function effectiveCustomLaunchers(projectPath, globalSettings) {
  if (typeof window.mergeCustomLaunchers !== 'function') return [];
  let global = globalSettings;
  if (!global) {
    try { global = (await window.api.getSetting('global')) || {}; } catch { global = {}; }
  }
  // The owner's blob, like every other cascading value: a launcher a project defines is available in its
  // worktrees, which is where the agent that would run it is working.
  const owner = typeof settingsOwnerPath === 'function' ? settingsOwnerPath(projectPath) : projectPath;
  let projectSettings = {};
  try { projectSettings = (await window.api.getSetting('project:' + owner)) || {}; } catch {}
  return window.mergeCustomLaunchers(global.customLaunchers, projectSettings.customLaunchers);
}

// Run one launcher: 'in-app' → a monitored PTY tab (the plain-terminal spawn path); 'external' →
// the OS, launch-and-forget. Tier 3 either way: no backend, no session file, no badge.
async function runCustomLauncher(project, launcher) {
  if (launcher.runMode === 'external') {
    const res = await window.api.runCustomLauncher(launcher, project.projectPath)
      .catch(err => ({ ok: false, error: String((err && err.message) || err) }));
    // An external launch is unmonitored — there is no terminal tab to print the failure into, so
    // surface it here or it would fail silently.
    if (res && res.ok === false && typeof showControlMessage === 'function') {
      showControlMessage({
        title: `Could not start “${launcher.name}”`,
        message: res.error || 'The external launch failed.',
        tone: 'danger',
      });
    }
    return;
  }
  launchTerminalSession(project, launcher);
}

// The ad-hoc "Custom command…" (T-3.5): one command, typed now, run in a terminal tab. Same spawn
// path as an in-app launcher — it is just a launcher that was never saved.
function showCustomCommandDialog(project) {
  const overlay = document.createElement('div');
  overlay.className = 'new-session-overlay';
  const dialog = document.createElement('div');
  dialog.className = 'new-session-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Custom command');
  dialog.innerHTML = `
    <h3>Custom command — ${escapeHtml(project.projectPath.split(/[\\/]/).filter(Boolean).slice(-2).join('/'))}</h3>
    <div class="settings-field settings-field-wide">
      <div class="settings-field-info">
        <span class="settings-label">Command</span>
        <div class="settings-description">Runs in a terminal tab, in your terminal shell, in this project. Any command or script — <code>npm run dev</code>, a git command, a <code>.ps1</code>/<code>.sh</code>. Save it under Settings → Custom launchers to keep it.</div>
      </div>
      <div class="settings-field-control">
        <input type="text" class="settings-input" id="ccd-command" placeholder="e.g. npm run dev" autocomplete="off" spellcheck="false">
      </div>
    </div>
    <div class="new-session-actions">
      <button class="new-session-cancel-btn">Cancel</button>
      <button class="new-session-start-btn">Run</button>
    </div>`;
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  const releaseFocus = trapControlDialogFocus(overlay, dialog);

  const input = dialog.querySelector('#ccd-command');
  input.focus();

  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    releaseFocus();
  }
  function run() {
    const command = input.value.trim();
    if (!command) { input.focus(); return; }
    close();
    launchTerminalSession(project, {
      id: 'ad-hoc',
      name: command,
      command,
      runMode: 'in-app',
    });
  }
  function onKey(e) {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter') run();
  }
  dialog.querySelector('.new-session-cancel-btn').onclick = close;
  dialog.querySelector('.new-session-start-btn').onclick = run;
  overlay.onclick = (e) => { if (e.target === overlay) close(); };
  document.addEventListener('keydown', onKey);
}

async function showNewSessionPopover(project, anchorEl) {
  // Remove any existing popover
  document.querySelectorAll('.new-session-popover').forEach(el => el.remove());

  // Handoff library: when on, offer "Resume from handoff" in the menu. NOT "Claude handoff" — a
  // handoff is a context packet and can be produced by, and resumed into, any backend (#148).
  const globalSettings = (await window.api.getSetting('global')) || {};
  // The project's VS Code tasks (#616) arrive as plain rows from main, read beside the saved launchers.
  // A failed read is no tasks: the popover must open whatever the file holds.
  const [launchers, vscodeTasks] = await Promise.all([
    effectiveCustomLaunchers(project.projectPath, globalSettings),
    (window.api.getVscodeTasks ? window.api.getVscodeTasks(project.projectPath) : Promise.resolve([]))
      .then(rows => (Array.isArray(rows) ? rows : []))
      .catch(() => []),
  ]);

  const popover = document.createElement('div');
  popover.className = 'new-session-popover';
  // Opened from a row of the project list: the Activity order holds while it is open (#867, shell/sidebar-sort.js).
  if (anchorEl && anchorEl.closest && anchorEl.closest('#sidebar-content')) popover.dataset.projectList = '1';
  // A dialog gives the focus back to what had it when it opened. The pressed entry goes with this popover, so that is its anchor (#978).
  const closeForDialog = () => { popover.remove(); anchorEl?.focus?.({ preventScroll: true }); };

  // One row per ready && enabled backend (T-3.2). The row BODY launches with the effective defaults;
  // the inline gear opens the Configure dialog for a one-off override. This merges Claude's old
  // two-row pattern ("Claude" + "Claude (Configure...)") into a single row per backend, so adding a
  // backend doesn't double the menu length. Only `ready && enabled` backends appear (§5.8) — a
  // `planned` or disabled one is never offered.
  await (window.refreshBackendCaches ? window.refreshBackendCaches() : Promise.resolve());
  const backendList = window.launchableBackends ? window.launchableBackends() : [];
  // The DEFAULT first, then the other built-ins in REGISTRATION order, then user profiles. Registration
  // order (claude, codex, agy, hermes, pi) is the same order Settings > Backends shows, so the two
  // surfaces agree — agy sits under Codex in both, not alphabetically ahead of it. It used to be "Claude
  // first", which is the same thing only as long as Claude is the default: a user who set another one got
  // their default buried under Claude, unmarked, in a list of equals (#153).
  const defaultId = window._defaultBackendId || firstLaunchableId();
  // One row per CLI (#761 E5): the modes of one CLI share a row, so the default sorts first when it is ANY
  // mode of that CLI.
  const isDefaultRow = (b) => b.id === defaultId || (!b.isProfile && ((cliLaunchModesOf(b.id) || {}).ids || []).includes(defaultId));
  backendList.sort((a, b) => {
    const da = isDefaultRow(a), db = isDefaultRow(b);
    if (da !== db) return da ? -1 : 1;
    if (!!a.isProfile !== !!b.isProfile) return a.isProfile ? 1 : -1;
    return 0;   // same group -> keep registration order (Array.sort is stable), matching the Settings list
  });

  // The group label the mockup asks for. Only when there is something under it: a heading over an empty
  // list is worse than no heading (every backend can be disabled — §5.8).
  if (backendList.length) {
    const cliLabel = document.createElement('div');
    cliLabel.className = 'popover-group-label';
    cliLabel.textContent = 'CLI backends';
    popover.appendChild(cliLabel);
  }

  // A CLI with a terminal and a GUI mode is ONE row (#761 E5): the row starts the mode chosen as "Default in the
  // picker" (E6 d, `modes.primary`, the terminal mode unless the GUI was chosen) under the CLI's label, and the
  // button beside the gear starts the other mode, labelled with that mode. With only the GUI mode enabled the
  // row starts it under the GUI's own label. A template is a row of its own, as before. The modes come from
  // `cliLaunchModesOf`; no id is named here.
  const shownClis = new Set();
  for (const listed of backendList) {
    const modes = listed.isProfile ? null : cliLaunchModesOf(listed.id);
    if (modes) {
      if (shownClis.has(modes.key)) continue;
      shownClis.add(modes.key);
    }
    const both = !!(modes && modes.terminal && modes.gui);
    const rowStartsGui = both && modes.primary && modes.primary.id === modes.gui.id;
    const backend = modes ? (rowStartsGui ? modes.gui : (modes.terminal || modes.gui)) : listed;
    const otherBackend = both ? (rowStartsGui ? modes.terminal : modes.gui) : null;
    const otherLabel = both ? (rowStartsGui ? modes.terminalLabel : modes.guiLabel) : '';
    // With both modes the row is the CLI's, whichever mode it starts: its face and label are the owner's.
    const face = both ? modes.terminal : backend;
    const rowLabel = both ? modes.cliLabel : backend.label;
    const rowIsDefault = backend.id === defaultId || (!!modes && modes.ids.includes(defaultId));

    const row = document.createElement('div');
    row.className = 'popover-option popover-option-backend';

    const launchBtn = document.createElement('button');
    launchBtn.className = 'popover-option-body';
    launchBtn.title = `Start a ${backend.label} session with the current defaults`;
    if (window.renderBackendIcon) {
      const icon = window.renderBackendIcon(face.icon || face.id, 16, { monogram: face.monogram });
      icon.classList.add('popover-option-icon');
      launchBtn.appendChild(icon);
      launchBtn.append(' ' + rowLabel);
    } else {
      launchBtn.textContent = rowLabel;
    }

    // Say which one a plain click on the project's + button would start. Nothing marked it before — not a
    // class, not a tooltip — so the default was indistinguishable from the rest. The row carries it for any
    // mode of its CLI; when that mode is the one the side button starts, that button is marked as well (below).
    if (rowIsDefault) {
      const tag = document.createElement('span');
      tag.className = 'popover-option-tag';
      tag.textContent = 'default';
      tag.title = 'Started by the + button, and by the keyboard shortcut';
      launchBtn.appendChild(tag);
      if (backend.id === defaultId) {
        launchBtn.title = `Start a ${backend.label} session with the current defaults (this is the default backend)`;
      }
    }

    launchBtn.onclick = async () => {
      popover.remove();
      launchNewSession(project, await resolveLaunchOptionsFor(project, backend.id));
    };
    row.appendChild(launchBtn);

    // The mode the row does not start: a real button, so Tab reaches it and Enter/Space press it, with the
    // toolbar button look the dialogs' Terminal | GUI switch already wears (reflex 8).
    if (otherBackend) {
      const modeBtn = document.createElement('button');
      modeBtn.type = 'button';
      modeBtn.className = 'fp-toolbar-btn popover-option-mode';
      modeBtn.textContent = otherLabel;
      const otherIsDefault = otherBackend.id === defaultId;
      if (otherIsDefault) modeBtn.classList.add('active');
      modeBtn.setAttribute('aria-label', `Start ${modes.cliLabel} in ${otherLabel} mode${otherIsDefault ? ' (default)' : ''}`);
      modeBtn.title = `Start a ${otherBackend.label} session with the current defaults${otherIsDefault ? ' (this is the default backend)' : ''}`;
      modeBtn.onclick = async () => {
        popover.remove();
        launchNewSession(project, await resolveLaunchOptionsFor(project, otherBackend.id));
      };
      row.appendChild(modeBtn);
    }

    const gearBtn = document.createElement('button');
    gearBtn.className = 'popover-option-gear';
    gearBtn.title = `Configure this ${backend.label} session`;
    gearBtn.setAttribute('aria-label', `Configure ${backend.label}`);
    gearBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
    gearBtn.onclick = () => { closeForDialog(); showNewSessionDialog(project, backend.id); };

    row.appendChild(gearBtn);
    popover.appendChild(row);
  }

  const termBtn = document.createElement('button');
  termBtn.className = 'popover-option popover-option-terminal';
  termBtn.innerHTML = TERMINAL_POPOVER_ICON + ' Terminal';
  termBtn.onclick = () => { popover.remove(); launchTerminalSession(project); };

  // "Resume from handoff" — only in Handoff-library mode. Disabled+greyed when the
  // project has no saved handoffs (visible, not hidden).
  {   // The handoff library is always available — it is where a packet is kept, not a mode.
    const resumeBtn = document.createElement('button');
    resumeBtn.className = 'popover-option popover-option-handoff';
    resumeBtn.innerHTML = '<svg class="popover-option-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg> Resume from handoff';
    resumeBtn.disabled = true;
    resumeBtn.title = 'Checking saved handoffs…';
    resumeBtn.onclick = () => { closeForDialog(); showHandoffResumePicker(project); };
    popover.appendChild(resumeBtn);
    // Enable once we know the project has at least one saved handoff.
    window.api.listHandoffs(project.projectPath).then(list => {
      if (Array.isArray(list) && list.length) {
        resumeBtn.disabled = false;
        resumeBtn.title = 'Start a fresh session from a saved handoff';
      } else {
        resumeBtn.title = 'No saved handoffs for this project';
      }
    }).catch(() => { resumeBtn.title = 'No saved handoffs for this project'; });
  }

  // The Terminal group (T-3.10): the plain terminal, the OS terminal, the ad-hoc custom command,
  // then the user's saved launchers. Everything here is Tier 3 — launch-only, never a session.
  const termLabel = document.createElement('div');
  termLabel.className = 'popover-group-label';
  termLabel.textContent = 'Terminal';
  popover.appendChild(termLabel);

  popover.appendChild(termBtn);

  // External terminal — launch the OS terminal in the project directory
  // (launch-and-forget; not monitored/shown in the app).
  const extTermBtn = document.createElement('button');
  extTermBtn.className = 'popover-option popover-option-terminal';
  extTermBtn.innerHTML = EXTERNAL_TERMINAL_POPOVER_ICON + ' External Terminal';
  extTermBtn.onclick = () => { popover.remove(); window.api.openExternalTerminal(project.projectPath); };
  popover.appendChild(extTermBtn);

  // Ad-hoc custom command (T-3.5) — a one-off command in a terminal tab.
  const customCmdBtn = document.createElement('button');
  customCmdBtn.className = 'popover-option popover-option-terminal';
  customCmdBtn.innerHTML = TERMINAL_POPOVER_ICON + ' Custom command…';
  customCmdBtn.title = 'Run any command once in a terminal tab';
  customCmdBtn.onclick = () => { closeForDialog(); showCustomCommandDialog(project); };
  popover.appendChild(customCmdBtn);

  // Saved launchers (T-3.10) — the effective global ⊕ project list for THIS project, behind ONE entry
  // (#616). Printed inline they pushed everything under them — File Explorer included — towards the
  // bottom of a short window, and the list grows with every tool a project saves.
  //
  // The flyout is the pattern `terminal/terminal-context-menu.js` already carries, and its
  // `openSubmenu`/`closeSubmenu` own the geometry: fixed positioning, flip left at the right edge,
  // shift up off the bottom. Both files are index.html-only and the call happens on hover, so the
  // reference resolves at call time whatever the tag order is. A copy of that clamping here is how the
  // two menus would start opening in different directions.
  //
  // The project's VS Code tasks follow under their own `From VS Code` label (#616 step 2): read-only, a
  // `VS Code` tag and the command line under the name. A task that cannot run here (a typed task, a
  // variable with no value outside the editor) stays listed and disabled, its reason in place of the
  // command line — hidden, it would leave the user hunting for a task that is in their file.
  //
  // No entry when there is nothing under it — the same rule the group labels above follow.
  if (launchers.length || vscodeTasks.length) {
    const parent = document.createElement('div');
    parent.className = 'popover-option popover-option-terminal has-submenu';
    parent.tabIndex = 0;
    parent.setAttribute('role', 'button');
    parent.setAttribute('aria-haspopup', 'true');
    parent.setAttribute('aria-expanded', 'false');
    parent.title = vscodeTasks.length
      ? 'Commands saved under Settings → Custom launchers, and this project’s VS Code tasks'
      : 'Commands saved under Settings → Custom launchers';

    const label = document.createElement('span');
    label.className = 'popover-submenu-label';
    label.innerHTML = TERMINAL_POPOVER_ICON + '<span class="popover-option-text">Custom commands</span>';
    const arrow = document.createElement('span');
    arrow.className = 'submenu-arrow';
    arrow.textContent = '›';
    parent.appendChild(label);
    parent.appendChild(arrow);

    const sub = document.createElement('div');
    sub.className = 'popover-submenu';
    for (const launcher of launchers) {
      const btn = document.createElement('button');
      btn.className = 'popover-option popover-option-terminal popover-option-launcher';
      btn.innerHTML = (launcher.runMode === 'external' ? EXTERNAL_TERMINAL_POPOVER_ICON : TERMINAL_POPOVER_ICON)
        + `<span class="popover-option-text">${escapeHtml(launcher.name)}</span>`;
      btn.title = launcher.runMode === 'external'
        ? `${launcher.command} — runs in an external window (not monitored)`
        : `${launcher.command} — runs in a terminal tab`;
      btn.onclick = () => { popover.remove(); runCustomLauncher(project, launcher); };
      sub.appendChild(btn);
    }
    if (vscodeTasks.length) {
      const taskLabel = document.createElement('div');
      taskLabel.className = 'popover-group-label';
      taskLabel.textContent = 'From VS Code';
      sub.appendChild(taskLabel);
    }
    for (const task of vscodeTasks) {
      const btn = document.createElement('button');
      btn.className = 'popover-option popover-option-terminal popover-option-launcher popover-option-task';
      const under = task.disabled ? (task.reason || 'Cannot run here.') : (task.commandLine || '');
      btn.innerHTML = TERMINAL_POPOVER_ICON
        + '<span class="popover-option-lines">'
        +   `<span class="popover-option-line"><span class="popover-option-text">${escapeHtml(task.name || '')}</span>`
        +   '<span class="popover-option-tag">VS Code</span></span>'
        +   `<span class="popover-option-subline">${escapeHtml(under)}</span>`
        + '</span>';
      if (task.disabled) {
        btn.disabled = true;
        btn.title = `${task.name} — ${under} (from .vscode/tasks.json, read-only)`;
      } else {
        btn.title = `${task.commandLine} — runs in a terminal tab (from .vscode/tasks.json, read-only)`;
        // The row runs like a saved in-app launcher; the fields are the ones main already resolved.
        btn.onclick = () => {
          popover.remove();
          const launcher = { id: task.id, name: task.name, command: task.command, runMode: 'in-app' };
          if (Array.isArray(task.args) && task.args.length) launcher.args = task.args;
          if (task.cwd) launcher.cwd = task.cwd;
          if (task.env) launcher.env = task.env;
          launchTerminalSession(project, launcher);
        };
      }
      sub.appendChild(btn);
    }
    parent.appendChild(sub);

    // `role="button"` promises an activation, so the row answers Enter and Space as well as the
    // pointer — a row that says it is a button and does nothing when pressed is the worse half of
    // having the role at all. `aria-expanded` is written on every open and close, by all three paths.
    // `closeSubmenu` resets nested `.terminal-context-submenu` elements only, so a flyout nested inside
    // THIS one would not be reset and would reappear unhovered — the VS Code tasks are a section of this
    // flyout for that reason, not a flyout of their own.
    const openFlyout = () => { openSubmenu(parent, sub); parent.setAttribute('aria-expanded', 'true'); };
    const closeFlyout = () => { closeSubmenu(sub); parent.setAttribute('aria-expanded', 'false'); };
    parent.addEventListener('mouseenter', openFlyout);
    parent.addEventListener('focusin', openFlyout);
    parent.addEventListener('mouseleave', closeFlyout);
    parent.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowRight') {
        e.preventDefault();
        openFlyout();
        const first = sub.querySelector('.popover-option:not(:disabled)');
        if (first) first.focus();
      } else if (e.key === 'Escape') {
        closeFlyout();
      }
    });
    popover.appendChild(parent);
  }

  // Open the project directory in the OS file explorer.
  const explorerBtn = document.createElement('button');
  explorerBtn.className = 'popover-option';
  explorerBtn.innerHTML = '<svg class="popover-option-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 002-2V8a2 2 0 00-2-2h-7.9a2 2 0 01-1.69-.9L9.6 3.9A2 2 0 007.93 3H4a2 2 0 00-2 2v13c0 1.1.9 2 2 2z"/></svg> Open in File Explorer';
  explorerBtn.onclick = () => { popover.remove(); window.api.openPath(project.projectPath); };
  popover.appendChild(explorerBtn);

  // Position relative to anchor, flip upward if it would overflow
  document.body.appendChild(popover);
  const rect = anchorEl.getBoundingClientRect();
  const popoverHeight = popover.offsetHeight;
  if (rect.bottom + 4 + popoverHeight > window.innerHeight) {
    popover.style.top = (rect.top - popoverHeight - 4) + 'px';
  } else {
    popover.style.top = (rect.bottom + 4) + 'px';
  }
  popover.style.left = rect.left + 'px';

  // Close on click outside. Capture phase (true): xterm stops propagation on
  // terminal mousedowns, so a bubble-phase listener never fires when the user
  // clicks into the terminal and the popover would stay open (#93).
  function onClickOutside(e) {
    if (!popover.contains(e.target) && e.target !== anchorEl) {
      popover.remove();
      document.removeEventListener('mousedown', onClickOutside, true);
    }
  }
  setTimeout(() => document.addEventListener('mousedown', onClickOutside, true), 0);
}

// `launcher` (optional, T-3.10/T-3.5): a Tier-3 custom launcher, or the ad-hoc custom command. It
// spawns the SAME monitored PTY tab as a plain terminal — main just types the command into the
// shell once it is up. The session stays a terminal session: no transcript, so nothing downstream
// (scanner, cache, badge) has anything to trip over.
async function launchTerminalSession(project, launcher = null, { hostShellOnly = false } = {}) {
  const sessionId = crypto.randomUUID();
  const projectPath = project.projectPath;
  const session = {
    sessionId,
    summary: launcher ? launcher.name : 'Terminal',
    firstPrompt: '',
    projectPath,
    name: null,
    starred: 0,
    archived: 0,
    messageCount: 0,
    modified: new Date().toISOString(),
    created: new Date().toISOString(),
    type: 'terminal',
  };

  // Track as pending
  const folder = encodeProjectPath(projectPath);
  pendingSessions.set(sessionId, { session, projectPath, folder });

  // Inject into cached project data
  sessionMap.set(sessionId, session);
  injectPendingSession(session, projectPath, folder);
  refreshSidebar();

  const entry = createTerminalEntry(session);

  const sessionOptions = { type: 'terminal' };
  if (launcher) sessionOptions.launcher = launcher;
  if (hostShellOnly) sessionOptions.hostShellOnly = true;
  const result = await window.api.openTerminal(sessionId, projectPath, true, sessionOptions);
  if (!result.ok) {
    writeEntryError(entry, result.error);
    entry.closed = true;
    pendingSessions.delete(sessionId); // else the row sorts as starting forever while its chip says Exited (#255)
    showSession(sessionId); // surface the failure instead of leaving it in an invisible terminal (issue #78)
    return;
  }
  entry.pathShell = result.pathShell || null; // how a pasted or dropped path is quoted (#700)

  syncPtySize(sessionId); // PTY spawned at 120x30 — push the real dimensions (#81)
  showSession(sessionId);
  pollActiveSessions();
}

/**
 * A command main built, in a terminal tab (#977: installing an MCP server). It runs in `cwd`; the project only says
 * where the tab is listed: the one asked for, else the one the user is in, else the first whose folder is there.
 * Never in a WSL shell: the command is for this machine.
 */
async function runCommandTab({ projectPath, name, command, cwd }) {
  const active = focusedActionSession();
  const usable = [...cachedProjects, ...cachedAllProjects].filter(p => p && p.projectPath && !p.missing).map(p => p.projectPath);
  const at = projectPath || usable.find(p => active && p === active.projectPath) || usable[0];
  if (!at) {
    showControlMessage({ title: 'No project for the terminal tab', message: 'Add a project first, or copy the command and run it in your own terminal.' });
    return;
  }
  await launchTerminalSession({ projectPath: at }, { id: 'run-command-tab', name, command, cwd }, { hostShellOnly: true });
}
if (window.api && typeof window.api.onRunCommandTab === 'function') window.api.onRunCommandTab(runCommandTab);

// Shared permission-mode picker for the New-session and Resume dialogs (#79).
// Owns the mode list, grid HTML, selection state, and click handling; callers
// embed html() in their dialog markup, bind() the mounted grid element, and
// applyTo() the launch options on confirm.
//
// `modes` (#761 E5): the CLI's launchable modes from `cliLaunchModesOf`, passed only when it has both a terminal
// and a GUI mode. The dialog then opens with a Terminal | GUI switch that redraws the fields for that mode and
// starts it; nothing else in the dialog changes.
async function showGeneratedConfigDialog(project, backend, modes = null) {
  const effective = await window.api.getEffectiveSettings(project.projectPath);
  // An option the core reads from the settings alone (`perSession: false`, #731) has no per-session value to set.
  const perSessionFields = (b) => ((schemaBackendOf(b) || {}).configFields || []).filter(f => f.perSession !== false);
  let saved = storedDefaultsFor(effective, backend);
  let fields = perSessionFields(backend);

  const overlay = document.createElement('div');
  overlay.className = 'new-session-overlay';
  const dialog = document.createElement('div');
  dialog.className = 'new-session-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Configure session');

  // Every option carries the same per-option marker the settings pages have (#149/#163) — the fourth and
  // last place where "set" and "not set" could still be confused. Here it means something slightly
  // different, and the difference matters:
  //
  //   ticked (ALWAYS the starting state) = use what already applies — your settings, or the CLI's own
  //   unticked                           = override, for this session only, with the value shown
  //
  // It is NOT "use the backend's default": the value on display may well be one the user stored, and
  // calling that "the backend's default" would be a lie. Nor may a stored value start the box unticked,
  // which is what a first cut did — it looked like the user had changed something when they had not.
  //
  // Opening this dialog and pressing Start changes NOTHING. That is the whole promise of the marker.
  //
  // A label under the control says where the shown value comes from, so "what will happen" is readable
  // without opening the settings.
  const fieldsHtml = () => fields.map((f, i) => {
    const fromSettings = saved[f.id] !== undefined;
    const val = fromSettings ? saved[f.id] : f.default;
    const id = `gcd-${i}`;
    let control;
    if (f.type === 'select') {
      const opts = (f.choices || []).map(c =>
        `<option value="${escapeHtml(String(c))}" ${String(val) === String(c) ? 'selected' : ''}>${escapeHtml(String((f.choiceLabels || {})[c] || c))}</option>`
      ).join('');
      control = `<select class="settings-select" id="${id}"${window.modelChoices.selectAttrs(f, backend.id)} disabled>${opts}</select>`;
    } else if (f.type === 'toggle') {
      control = `<label class="settings-toggle"><input type="checkbox" id="${id}" ${val ? 'checked' : ''} disabled><span class="settings-toggle-slider"></span></label>`;
    } else {
      control = textControlHtml(id, f, val, backend.id, true);
    }
    // A backend's own quirks belong on screen (#160): the description comes from the descriptor, so a
    // CLI's caveat ("at your own risk", "only applies with the local provider above") reaches the user
    // where the decision is made, instead of living in a comment nobody reads.
    return `
      <div class="settings-field settings-field-wide" ${f.requires ? `data-requires="${escapeHtml(f.requires)}"` : ''}>
        <div class="settings-field-info">
          <div class="settings-field-header">
            <span class="settings-label">${escapeHtml(f.label || f.id)}</span>${window.modelChoices.helpButtonHtml(f)}
            <label class="settings-use-global">
              <input type="checkbox" class="gcd-inherit" data-for="${id}" checked>
              Use the current setting
            </label>
          </div>
          ${f.description ? `<div class="settings-description">${escapeHtml(f.description)}</div>` : ''}
          ${window.modelChoices.moreHtml(f)}
          <div class="settings-description gcd-source">${fromSettings ? 'From your settings.' : `${escapeHtml(backend.label)} decides.`}</div>
        </div>
        <div class="settings-field-control">${control}</div>
      </div>`;
  }).join('');

  // The OPTIONS scroll, the title and the buttons do not.
  //
  // This dialog is generated from the backend's configFields, and those grew (#160): Codex went from
  // three options to nine, so the dialog simply grew past the bottom of the screen — taking Start and
  // Cancel with it. A dialog whose only way out is off-screen is not a dialog. Nothing here caps its
  // own height, so the cap belongs to the frame, not to whichever backend happens to declare the most.
  //
  // The mode switch is the Resume dialog's View switch (the file viewer's mode buttons), drawn inside the
  // options list so the list's rounded ends stay where they are.
  const projectName = project.projectPath.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
  const modeHtml = modes ? `
    <div class="settings-field settings-field-wide">
      <div class="settings-field-info">
        <span class="settings-label">Mode</span>
        <div class="settings-description">Which way this ${escapeHtml(modes.cliLabel)} session starts.</div>
      </div>
      <div class="settings-field-control">
        <div class="viewer-mode-group new-session-mode-switch" role="group" aria-label="Mode">
          <button type="button" class="fp-toolbar-btn viewer-mode-btn" data-mode="${escapeHtml(modes.terminal.id)}">${escapeHtml(modes.terminalLabel)}</button>
          <button type="button" class="fp-toolbar-btn viewer-mode-btn" data-mode="${escapeHtml(modes.gui.id)}">${escapeHtml(modes.guiLabel)}</button>
        </div>
      </div>
    </div>` : '';
  dialog.classList.add('new-session-dialog-scroll');
  dialog.innerHTML = `
    <h3 class="new-session-dialog-title"></h3>
    <div class="new-session-dialog-body"></div>
    <div class="new-session-actions">
      <button class="new-session-cancel-btn">Cancel</button>
      <button class="new-session-start-btn">Start</button>
    </div>
  `;
  // What the user took over, by field id, so it survives the Terminal | GUI switch: the other mode's fields with the
  // same id take it, and a field only this mode has is kept for the way back. A ticked "Use the current setting" is
  // no entry: the mode that follows shows its own stored value for it.
  const typed = {};
  // Field ids whose kept value the new mode could not take (a type or choice it lacks). They stay ticked there, and
  // that tick is not the user's, so the way back must not forget the kept value.
  const skipped = new Set();
  function rememberTyped() {
    fields.forEach((f, i) => {
      const el = dialog.querySelector(`#gcd-${i}`);
      const inheritCb = dialog.querySelector(`.gcd-inherit[data-for="gcd-${i}"]`);
      if (!el || !inheritCb) return;
      if (inheritCb.checked) {
        if (!skipped.has(f.id)) delete typed[f.id];
      } else {
        skipped.delete(f.id);
        typed[f.id] = { type: f.type, value: f.type === 'toggle' ? el.checked : el.value };
      }
    });
  }
  function restoreTyped() {
    skipped.clear();
    fields.forEach((f, i) => {
      const kept = typed[f.id];
      if (!kept) return;
      const el = dialog.querySelector(`#gcd-${i}`);
      const inheritCb = dialog.querySelector(`.gcd-inherit[data-for="gcd-${i}"]`);
      if (!el || !inheritCb) return;
      const accepts = kept.type === f.type
        && (f.type !== 'select' || [...el.options].some(o => o.value === kept.value));
      if (!accepts) { skipped.add(f.id); return; }
      if (f.type === 'toggle') el.checked = !!kept.value;
      else el.value = kept.value;
      inheritCb.checked = false;
      el.disabled = false;
    });
  }
  function render() {
    // With both modes on, the title names the CLI and the mode the switch shows ("New Claude Code GUI Session").
    const title = modes
      ? `${modes.cliLabel} ${modes.gui && backend.id === modes.gui.id ? modes.guiLabel : modes.terminalLabel}`
      : backend.label;
    dialog.querySelector('.new-session-dialog-title').textContent = `New ${title} Session — ${projectName}`;
    dialog.querySelector('.new-session-dialog-body').innerHTML = modeHtml
      + (fieldsHtml() || '<div class="settings-description">This backend has no launch options.</div>');
    dialog.querySelectorAll('.new-session-mode-switch [data-mode]').forEach(btn => {
      const on = btn.dataset.mode === backend.id;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.addEventListener('click', () => {
        const next = btn.dataset.mode === modes.gui.id ? modes.gui : modes.terminal;
        if (next.id === backend.id) return;
        rememberTyped();
        backend = next;
        saved = storedDefaultsFor(effective, backend);
        fields = perSessionFields(backend);
        render();
        restoreTyped();
        const pressed = [...dialog.querySelectorAll('.new-session-mode-switch [data-mode]')].find(b => b.dataset.mode === backend.id);
        if (pressed) pressed.focus();
      });
    });
    bindModelDiscovery(dialog);
  }
  render();
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  const releaseFocus = trapControlDialogFocus(overlay, dialog);

  // Un-ticking "use the backend's default" hands the option to the user: the control comes alive at the
  // value it was already showing, and that value will be sent. Re-ticking it hands it back — the same
  // gesture, and the same meaning, as on every settings page.
  dialog.addEventListener('change', (e) => {
    const cb = e.target.closest && e.target.closest('.gcd-inherit');
    if (!cb) return;
    const control = dialog.querySelector('#' + cb.dataset.for);
    if (!control) return;
    const fieldAt = fields[Number(String(cb.dataset.for).replace('gcd-', ''))];
    if (fieldAt) skipped.delete(fieldAt.id);
    control.disabled = cb.checked;
    if (!cb.checked) control.focus();
  });

  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    releaseFocus();
  }
  async function start() {
    // Start from what would happen ANYWAY — the cascade, resolved for this backend and project — and lay
    // this session's overrides on top. The dialog is a layer above the settings, not a replacement for
    // them: a field the user did not take over must keep whatever they stored, and if they stored
    // nothing, must stay off the command line entirely so the CLI keeps its own.
    //
    // It used to send every field it displayed, so pressing Start without touching anything put
    // `-a on-request -s workspace-write` on Codex' command line and overruled the user's own config.toml
    // — a choice nobody made, from a dialog nobody filled in.
    const options = await resolveLaunchOptionsFor(project, backend.id);

    fields.forEach((f, i) => {
      const el = dialog.querySelector(`#gcd-${i}`);
      const inheritCb = dialog.querySelector(`.gcd-inherit[data-for="gcd-${i}"]`);
      if (!el) return;
      const v = f.type === 'toggle' ? el.checked : el.value.trim();
      if (!isSessionOverride(f, v, !inheritCb || inheritCb.checked)) return;
      options[f.id] = v;
    });

    close();
    launchNewSession(project, options);
  }
  function onKey(e) {
    if (e.key === 'Escape') close();
    // Enter on the mode switch presses that button; it must not start the session as well.
    else if (e.key === 'Enter' && !(e.target && e.target.closest && e.target.closest('.new-session-mode-switch'))) start();
  }
  dialog.querySelector('.new-session-cancel-btn').onclick = close;
  dialog.querySelector('.new-session-start-btn').onclick = start;
  overlay.onclick = (e) => { if (e.target === overlay) close(); };
  document.addEventListener('keydown', onKey);
}

// The Configure dialog for a new session. Generated from the backend's `configFields` for EVERY
// backend (00 §4a) — Claude used to have a purpose-built form here; its fields ARE its configFields
// now, so the generic dialog shows them all, plus the ones the old form silently omitted (Model, IDE
// emulation). A new backend needs no dialog code: it declares its schema.
//
// Called with no backendId, it configures the first LAUNCHABLE backend — it used to reach for Claude,
// which with Claude disabled offered a Configure dialog for a backend that cannot start (#212).
async function showNewSessionDialog(project, backendId) {
  const backend = (backendId && window.getBackend ? window.getBackend(backendId) : null)
    || (window.getBackend ? window.getBackend(firstLaunchableId()) : null);
  if (!backend) return;
  // A CLI with both modes enabled gets the Terminal | GUI switch (#761 E5); any other gets the dialog as before.
  const modes = backend.isProfile ? null : cliLaunchModesOf(backend.id);
  return showGeneratedConfigDialog(project, backend, modes && modes.terminal && modes.gui ? modes : null);
}

// The modes of the CLI a backend belongs to that can start now (#761 E5), or null for a backend in no CLI group
// (a template) or with no launchable mode. Grouped by `backendModes.cliGroups` over the full registry, so the
// picker and the Configure dialog derive no group of their own; a mode counts when it is ready and enabled, the
// rule `launchableBackends` applies. `terminal` is the owner's mode, `gui` the first launchable driver's; labels
// are the group's mode labels (`modeLabel`), `cliLabel` the owner's. No backend is named here.
//
// `primary` is the mode the picker row starts and the Configure dialog opens on (#761 E6 d): the CLI's stored
// `pickerModeByBackend` entry through `backendModes.pickerModeOf`, so a preference that is unknown or switched
// off falls back to the terminal mode. A stored GUI mode is the `gui` this returns when it can launch.
function cliLaunchModesOf(backendId) {
  const byId = window._backendsById || {};
  const canLaunch = (b) => !!(b && b.status === 'ready' && b.enabled);
  const group = backendModes.cliGroups(Object.values(byId)).find(g => g.ids.includes(backendId));
  if (!group) return null;
  const launchable = Object.fromEntries(group.ids.map(id => [id, canLaunch(byId[id])]));
  const stored = ((typeof appGlobalSettings !== 'undefined' && appGlobalSettings && appGlobalSettings.pickerModeByBackend) || {})[group.owner.id];
  const preferred = backendModes.pickerModeOf(group, stored, launchable);
  const terminalMode = group.modes.find(m => m.kind === 'terminal' && launchable[m.id]);
  const guiMode = group.modes.find(m => m.kind === 'driver' && m.id === preferred)
    || group.modes.find(m => m.kind === 'driver' && launchable[m.id]);
  if (!terminalMode && !guiMode) return null;
  return {
    primary: byId[preferred] || null,
    key: group.owner.id,
    cliLabel: group.owner.label || group.owner.id,
    terminal: terminalMode ? byId[terminalMode.id] : null,
    terminalLabel: terminalMode ? terminalMode.label : '',
    gui: guiMode ? byId[guiMode.id] : null,
    guiLabel: guiMode ? guiMode.label : '',
    ids: [terminalMode, guiMode].filter(Boolean).map(m => m.id),
  };
}

// The Terminal / GUI pair a session can open in (#670), or null when there is no choice to offer.
//
// A row's owner is the backend whose transcript it is (`ownerBackendId` from the projects payload); a GUI is
// a backend that declares `transcriptsOf: <owner>` (`backends-list`). Both have to be able to launch right
// now — ready, enabled and not known to be missing — or nothing is offered (#670 E8). Templates are never
// part of a pair: a template declares no `transcriptsOf` and its rows are its own. No backend is named here.
function viewPairFor(session) {
  const byId = window._backendsById || {};
  const canLaunch = (b) => !!(b && b.status === 'ready' && b.enabled && b.available !== false);
  const current = (typeof sessionBackendId === 'function' ? sessionBackendId(session) : session && session.backendId) || '';
  const currentBackend = byId[current];
  const ownerId = (session && session.ownerBackendId) || (currentBackend && currentBackend.transcriptsOf) || current;
  const owner = byId[ownerId];
  if (!owner || owner.isProfile || owner.transcriptsOf || !canLaunch(owner)) return null;
  // The driver the session is on now, if it is one; otherwise the first launchable one (one per owner today).
  const isDriver = (b) => b && !b.isProfile && b.transcriptsOf === ownerId && canLaunch(b);
  const gui = isDriver(byId[current]) ? byId[current] : Object.values(byId).find(isDriver);
  if (!gui) return null;
  return { terminal: owner, gui, current: current === gui.id ? gui.id : owner.id };
}

// Is this session DORMANT in this window — no process behind it and no surface holding it? The View field is
// offered only then (#670): a running session's Resume just shows its tab, and switching a running one is its
// own act.
function sessionIsDormant(session) {
  const id = session && session.sessionId;
  if (!id) return false;
  if (typeof window.isSessionDetached === 'function' && window.isSessionDetached(id)) return false;
  if (typeof openSessions !== 'undefined' && openSessions.has(id) && !openSessions.get(id).closed) return false;
  if (typeof activePtyIds !== 'undefined' && activePtyIds.has(id)) return false;
  return true;
}

// Which view of its pair a session opens in, and which one is the OTHER (#670) — the one answer the sidebar
// row's symbol, its switch button and the command palette all read, so the symbol and the offer cannot
// disagree. Null for a row with no pair to choose from: a plain terminal, a subagent transcript, a template,
// a backend with no driver, or a pair one of whose halves cannot launch right now (E8). Null means the row
// shows its ordinary backend badge and nothing about views at all; a stored choice stays stored.
//
// `inGui` is read off `viewPairFor`, which reads the effective opener the core stamped on the row
// (`backendId`) — the renderer compares it with the pair and derives nothing about a backend itself.
function sessionViewOf(session) {
  if (!session || session.type === 'terminal' || session.parentSessionId) return null;
  const pair = viewPairFor(session);
  if (!pair) return null;
  const inGui = pair.current === pair.gui.id;
  return {
    pair,
    inGui,
    otherId: inGui ? pair.terminal.id : pair.gui.id,
    // The wording is fixed by #670 E9: the pair is Terminal / GUI.
    otherLabel: inGui ? 'terminal' : 'GUI',
  };
}

// The backend the sidebar's provider badge NAMES for a session: the pair's OWNER when `sessionViewOf` answers (the
// driver is another view of the same CLI, shown by the view glyph), else the backend the core stamped on the row. The one
// answer the row's badge and the Flow export's header both read. `view` may be passed when the caller already asked.
function sessionBadgeBackendId(session, view) {
  const v = view === undefined ? sessionViewOf(session) : view;
  return v ? v.pair.terminal.id : (window.sessionBackendId ? window.sessionBackendId(session) : '');
}

// How a surface NAMES a session's backend in words (#683): the pair's owner and the view it opens in, the way
// the sidebar row shows it with a badge and a glyph — "Claude (GUI)", "Pi (terminal)". Brackets, not a
// middle dot: the tooltips join their fields with one, and "Claude · GUI" read as two fields. A session with no pair
// to choose from is named by the backend it opens with, as before. The tooltips of the tab strip and the
// session bar read this, so a GUI session no longer reads as its driver there while the sidebar names the CLI.
function sessionBackendName(session) {
  const view = sessionViewOf(session);
  if (view) return `${view.pair.terminal.label || view.pair.terminal.id} (${view.inGui ? 'GUI' : 'terminal'})`;
  const id = (typeof sessionBackendId === 'function' ? sessionBackendId(session) : session && session.backendId) || '';
  const backend = (typeof window.getBackend === 'function') ? window.getBackend(id) : null;
  return (backend && backend.label) || null;
}

// Open a DORMANT session in the other view of its pair, and remember that choice (#670 E5 — every explicit
// choice is stored; main stores it once the spawn succeeded). Asked again here rather than trusted from the
// caller: the row or the palette may have been drawn while the session was dormant and it has started since.
// A running session is not switched by this (that is its own act, with a busy gate) — nothing happens.
function openSessionInOtherView(session) {
  if (!session || !sessionIsDormant(session)) return false;
  const view = sessionViewOf(session);
  if (!view) return false;
  openSession(session, null, { openerChoice: view.otherId });
  return true;
}

// --- Switching a RUNNING session to the other view (#670, step S3) ---
// The existing acts, chained: stop the process, wait until its exit has been handled, open the session again
// with the other view as an explicit choice. The spawn validates and stores that choice as for a dormant
// session, so nothing new crosses to main. The switch keeps the session's tab or pane: its exit is taken by
// `takeViewSwitchExit` (shell/session-ipc.js), which leaves out the exit banner and the tab close a stop
// would otherwise bring. What this does not do is check the target BEFORE stopping: a launch that fails is
// reported the way any failed resume is, and the session is then stopped rather than running in the old view.
const viewSwitchExits = new Map(); // sessionId -> resolve, while a switch waits for that session's exit
const VIEW_SWITCH_EXIT_TIMEOUT_MS = 15000;

// Called by the exit handler: true when this exit belongs to a view switch, which then takes it from here.
function takeViewSwitchExit(sessionId) {
  const resolve = viewSwitchExits.get(sessionId);
  if (!resolve) return false;
  viewSwitchExits.delete(sessionId);
  resolve();
  return true;
}

// Is this session running in THIS window, on a surface it holds? A detached session is switched only in the
// window that renders it, where this answers yes.
function sessionIsRunningHere(session) {
  const id = session && session.sessionId;
  if (!id) return false;
  if (typeof window.isSessionDetached === 'function' && window.isSessionDetached(id)) return false;
  if (typeof activePtyIds === 'undefined' || !activePtyIds.has(id)) return false;
  const entry = typeof openSessions !== 'undefined' ? openSessions.get(id) : null;
  return !!(entry && !entry.closed);
}

// Why a running session may not be switched right now, or null. A turn in progress would be cut off, and an
// open approval or question would be dropped unanswered. A session still pending has no transcript the index
// has read — Claude writes one only with the first turn — so the reopen would resume a conversation that does
// not exist. With no busy signal at all (a backend that reports none) this answers null and the confirmation
// below is the only guard.
function viewSwitchBlocker(sessionId) {
  if (typeof pendingSessions !== 'undefined' && pendingSessions.has(sessionId)) return 'has no conversation yet';
  if (typeof sessionBusyState !== 'undefined' && sessionBusyState.get(sessionId)) return 'is working on a turn';
  if (typeof attentionSessions !== 'undefined' && attentionSessions.has(sessionId)) return 'is waiting for an answer';
  return null;
}

// Is the other view on offer for this session: dormant (it opens there), or running here and idle (it is
// stopped and opened there)?
function canSwitchSessionView(session) {
  if (!session || !sessionViewOf(session)) return false;
  return sessionIsDormant(session) || sessionIsRunningHere(session);
}

async function switchSessionView(session) {
  if (!session) return false;
  if (sessionIsDormant(session)) return openSessionInOtherView(session);
  if (!sessionIsRunningHere(session)) return false;
  const view = sessionViewOf(session);
  if (!view) return false;
  const id = session.sessionId;
  const name = sessionViewSubjectName(session) || id;
  const say = (message) => { if (typeof showControlToast === 'function') showControlToast({ message }); };
  // One switch at a time per session: a second one would take over the first one's exit.
  if (viewSwitchExits.has(id)) return false;
  const blocked = viewSwitchBlocker(id);
  const later = (why) => (why === 'has no conversation yet' ? 'Switch its view after its first turn.' : 'Switch its view once it is idle.');
  if (blocked) { say(`“${name}” ${blocked}. ${later(blocked)}`); return false; }
  const confirmed = await showControlDialog({
    title: `Open in ${view.otherLabel}`,
    message: `The running process is stopped and the session opens again in the ${view.otherLabel}, in the same tab. Text typed but not sent is lost.`,
    confirmLabel: `Switch to ${view.otherLabel}`,
    details: { Session: name },
  });
  if (!confirmed) return false;
  // The dialog was open for a while: the session may have ended, moved or started a turn meanwhile, or a
  // second switch of it may have gone ahead.
  if (!sessionIsRunningHere(session) || viewSwitchExits.has(id)) return false;
  const late = viewSwitchBlocker(id);
  if (late) { say(`“${name}” ${late}. ${later(late)}`); return false; }
  let ended = false;
  const exited = new Promise((resolve) => viewSwitchExits.set(id, () => { ended = true; resolve(); }));
  let stopped = null;
  try { stopped = await window.api.stopSession(id); } catch { stopped = null; }
  // A refused stop is "not running" when the process ended on its own between the confirmation and the stop.
  // That exit came to this switch, so it goes on and opens the session in the other view; otherwise nothing
  // happened and nothing is waited for.
  if ((!stopped || !stopped.ok) && !ended) {
    viewSwitchExits.delete(id);
    say(`“${name}” could not be stopped, so its view was not switched.`);
    return false;
  }
  activePtyIds.delete(id);
  let timer = null;
  const timedOut = await Promise.race([
    exited.then(() => false),
    new Promise((resolve) => { timer = setTimeout(() => resolve(true), VIEW_SWITCH_EXIT_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (timedOut) {
    // A re-key between the stop and the exit lands here too: the exit names the new id, the ordinary exit
    // path takes it, and the session is left stopped. Opening it from the sidebar recovers it.
    viewSwitchExits.delete(id);
    say(`“${name}” was stopped but did not end in time, so it was not opened again. Open it from the sidebar.`);
    return false;
  }
  // Unmounted here rather than by `openSession`, which would drop the pane tab with it: the tab stays where it
  // was, and the reopen below mounts the other view into it.
  if (typeof destroySession === 'function') destroySession(id, { keepTab: true });
  // The live-owner guard may still list the process this switch just stopped — its cache outlives the exit —
  // and would ask whether to resume a session "running elsewhere". It was this app's own.
  await openSession((typeof sessionMap !== 'undefined' && sessionMap.get(id)) || session, null,
    { openerChoice: view.otherId, ignoreLiveOwner: true });
  return true;
}

// The pane menu's entry (#670): in its Session group, beside where the session renders. panes-view.js knows
// nothing about views or backends; it hands over the session id and its `item` builder.
window.appendViewSwitchItem = function (sessionId, item) {
  const session = (typeof sessionMap !== 'undefined' && sessionMap.get(sessionId))
    || (typeof openSessions !== 'undefined' && openSessions.get(sessionId) && openSessions.get(sessionId).session) || null;
  if (!canSwitchSessionView(session)) return;
  const view = sessionViewOf(session);
  item(`Open in ${view.otherLabel}`, () => switchSessionView(session), {
    disabled: sessionIsRunningHere(session) && !!viewSwitchBlocker(sessionId),
  });
};

// Take back the view the user chose, so the session opens the automatic way again (#670). Main clears it and
// pushes projects-changed, because the automatic view is derived there (`openerFor`) and cannot be here.
async function resetSessionView(session) {
  if (!session || !session.sessionId || !window.api || typeof window.api.resetSessionView !== 'function') return false;
  let result = null;
  try { result = await window.api.resetSessionView(session.sessionId); } catch (err) { result = { ok: false, error: err && err.message }; }
  if (!result || !result.ok) {
    if (typeof showControlToast === 'function') {
      showControlToast({ message: (result && result.error) || 'The stored view could not be cleared.' });
    }
    return false;
  }
  const known = typeof sessionMap !== 'undefined' ? sessionMap.get(session.sessionId) : null;
  if (known) known.openerStored = false;
  return true;
}

// The palette's name for a session, so the row says WHICH one it means (renderer rule, #473).
function sessionViewSubjectName(session) {
  if (!session) return '';
  const raw = session.name || session.aiTitle || session.summary || '';
  return (typeof cleanDisplayName === 'function' ? cleanDisplayName(raw) : raw) || session.sessionId || '';
}

// The command palette's half of #670. Both act on the FOCUSED session (`focusedActionSession`, app.js), are
// absent where they do not apply — no pair, both halves not launchable (E8), neither dormant nor running here,
// nothing stored — and ask again inside `run`, because the palette may have been open while the session started
// or ended. A running session is switched through `switchSessionView`, which refuses a busy one and asks first.
if (typeof registerCommandAction === 'function') {
  registerCommandAction({
    id: 'session.view.open-other',
    title: () => {
      const session = focusedActionSession();
      const view = sessionViewOf(session);
      const label = view ? view.otherLabel : 'the other view';
      const name = sessionViewSubjectName(session);
      return name ? `Open “${name}” in ${label}` : `Open in ${label}`;
    },
    group: 'View',
    keywords: 'view terminal gui conversation native switch open in',
    available: () => {
      const session = focusedActionSession();
      return canSwitchSessionView(focusedActionSession());
    },
    run: () => {
      const session = focusedActionSession();
      if (session) return switchSessionView(session);
    },
  });
  registerCommandAction({
    id: 'session.view.reset',
    title: () => {
      const name = sessionViewSubjectName(focusedActionSession());
      return name ? `Use the default view for “${name}”` : 'Use the default view for this session';
    },
    group: 'View',
    keywords: 'view terminal gui default automatic reset forget clear',
    available: () => {
      const session = focusedActionSession();
      return !!(session && session.openerStored && sessionViewOf(session));
    },
    run: () => {
      const session = focusedActionSession();
      if (session && session.openerStored && sessionViewOf(session)) return resetSessionView(session);
    },
  });
}

async function showGeneratedResumeDialog(session, initialBackend) {
  const effective = await window.api.getEffectiveSettings(session.projectPath);
  const sessionName = session.name || session.aiTitle || session.summary || String(session.sessionId).slice(0, 8);
  // The View field (#670): Terminal (the owner) or GUI (a driver of it), preselected with the view the session
  // opens in today. Offered only for a dormant session whose pair can both launch.
  const pair = sessionIsDormant(session) ? viewPairFor(session) : null;
  const initialView = pair ? pair.current : null;
  let backend = pair ? (initialView === pair.gui.id ? pair.gui : pair.terminal) : initialBackend;
  let fields = [];
  // What each field showed when it was drawn, so Resume can tell a field the user changed from one left as it
  // was (#760): only a changed field counts as chosen for this launch.
  let shown = [];
  // The options a resume of this session would carry from its backend — the model it last ran on (#760). Asked
  // once per backend the dialog is drawn for (the View switch can draw the other one), never per row.
  const previews = new Map();
  // Asked with the options a plain resume sends from settings — the same resolver and the same deletions as
  // `openSession` — because the backend may answer differently for them (a `[1m]` variant the setting names).
  const previewFor = (b) => {
    if (!previews.has(b.id)) {
      const ask = (async () => {
        if (!window.api || typeof window.api.getResumeLaunchPreview !== 'function') return null;
        const sent = await resolveLaunchOptionsFor({ projectPath: session.projectPath }, b.id);
        delete sent.backendId; delete sent.worktree; delete sent.worktreeName;
        return window.api.getResumeLaunchPreview(session.sessionId, session.projectPath, b.id, sent);
      })().catch(() => null);
      previews.set(b.id, ask);
    }
    return previews.get(b.id);
  };
  const fieldValue = (f, el) => (f.type === 'toggle' ? el.checked : el.value.trim());

  const overlay = document.createElement('div');
  overlay.className = 'new-session-overlay';
  const dialog = document.createElement('div');
  dialog.className = 'new-session-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Resume session');

  function fieldsHtml(b, last) {
    const saved = storedDefaultsFor(effective, b);
    const lastOptions = last && last.options && typeof last.options === 'object' ? last.options : {};
    fields = ((schemaBackendOf(b) || {}).configFields || []).filter(f => f.perSession !== false);
    return fields.map((f, i) => {
      let val = saved[f.id] !== undefined ? saved[f.id] : f.default;
      // The session's own last value replaces the settings' one, marked as such. A select that does not offer it
      // gets it as one more option, so the dialog shows what an untouched Resume launches with.
      const fromSession = Object.prototype.hasOwnProperty.call(lastOptions, f.id);
      if (fromSession) val = lastOptions[f.id] === null ? '' : lastOptions[f.id];
      const choices = f.type === 'select' && fromSession && val !== '' && !(f.choices || []).some(c => String(c) === String(val))
        ? [...(f.choices || []), val] : (f.choices || []);
      const id = `grd-${i}`;
      let control;
      if (f.type === 'select') {
        const opts = choices.map(c =>
          `<option value="${escapeHtml(String(c))}" ${String(val) === String(c) ? 'selected' : ''}>${escapeHtml(String((f.choiceLabels || {})[c] || c))}</option>`
        ).join('');
        control = `<select class="settings-select" id="${id}"${window.modelChoices.selectAttrs(f, b.id)}>${opts}</select>`;
      } else if (f.type === 'toggle') {
        control = `<label class="settings-toggle"><input type="checkbox" id="${id}" ${val ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>`;
      } else {
        control = textControlHtml(id, f, val, b.id, false);
      }
      // A backend's own quirks belong on screen (#160): the description comes from the descriptor, so a
      // CLI's caveat ("at your own risk", "only applies with the local provider above") reaches the user
      // where the decision is made, instead of living in a comment nobody reads.
      const badge = fromSession
        ? ` <span class="resume-last-used-badge" data-last-used="${i}" title="What this session last ran with. Leave it as it is to keep it; change it to choose for this launch.">last used</span>`
        : '';
      return `
      <div class="settings-field settings-field-wide" ${f.requires ? `data-requires="${escapeHtml(f.requires)}"` : ''}>
        <div class="settings-field-info">
          <div class="settings-field-header">
            <span class="settings-label">${escapeHtml(f.label || f.id)}${badge}</span>${window.modelChoices.helpButtonHtml(f)}
          </div>
          ${f.description ? `<div class="settings-description">${escapeHtml(f.description)}</div>` : ''}
          ${window.modelChoices.moreHtml(f)}
        </div>
        <div class="settings-field-control">${control}</div>
      </div>`;
    }).join('') || '<div class="settings-description">This backend has no launch options.</div>';
  }

  // Two choices, so a two-way switch rather than a select — the file viewer's mode buttons, reused as they are.
  const viewHtml = pair ? `
    <div class="settings-field settings-field-wide">
      <div class="settings-field-info">
        <span class="settings-label">View</span>
        <div class="settings-description">Changing it is remembered for this session. Left as it is, nothing is stored.</div>
      </div>
      <div class="settings-field-control">
        <div class="viewer-mode-group resume-view-switch" role="group" aria-label="View">
          <button type="button" class="fp-toolbar-btn viewer-mode-btn" data-view="${escapeHtml(pair.terminal.id)}">Terminal</button>
          <button type="button" class="fp-toolbar-btn viewer-mode-btn" data-view="${escapeHtml(pair.gui.id)}">GUI</button>
        </div>
      </div>
    </div>` : '';

  // The OPTIONS scroll, the title and the buttons do not — the New Session dialog's frame, for the same
  // reason: Claude's options plus the View field are taller than a laptop screen.
  dialog.classList.add('new-session-dialog-scroll');
  dialog.innerHTML = `
    <h3 class="resume-dialog-title"></h3>
    <div class="resume-dialog-fields new-session-dialog-body"></div>
    <div class="new-session-actions">
      <button class="new-session-cancel-btn">Cancel</button>
      <button class="new-session-start-btn">Resume</button>
    </div>
  `;
  // The dialog is built for ONE backend, so choosing the other view rebuilds its options and its title. The
  // View field is rendered with the options, inside one list, so the list's rounded ends stay where they are.
  // The View switch can be pressed again while the other backend's answer is on its way: the last press wins, and
  // a render whose press was overtaken draws nothing.
  let renderTarget = null;
  async function renderFor(b) {
    renderTarget = b;
    const last = await previewFor(b);
    if (renderTarget !== b) return;
    backend = b;
    dialog.querySelector('.resume-dialog-title').textContent = `Resume ${b.label} — ${sessionName}`;
    dialog.querySelector('.resume-dialog-fields').innerHTML = viewHtml + fieldsHtml(b, last);
    shown = fields.map((f, i) => {
      const el = dialog.querySelector(`#grd-${i}`);
      return el ? fieldValue(f, el) : undefined;
    });
    // The mark says "this is what the session had": it goes away while the field holds something else.
    dialog.querySelectorAll('[data-last-used]').forEach(badgeEl => {
      const i = Number(badgeEl.dataset.lastUsed);
      const el = dialog.querySelector(`#grd-${i}`);
      if (!el) return;
      const sync = () => { badgeEl.hidden = fieldValue(fields[i], el) !== shown[i]; };
      el.addEventListener('input', sync);
      el.addEventListener('change', sync);
    });
    dialog.querySelectorAll('.resume-view-switch [data-view]').forEach(btn => {
      const on = btn.dataset.view === b.id;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.addEventListener('click', () => {
        const next = btn.dataset.view === pair.gui.id ? pair.gui : pair.terminal;
        if (!renderTarget || next.id !== renderTarget.id) renderFor(next);
      });
    });
    bindModelDiscovery(dialog);
  }
  // Drawn before it is shown, so the fields do not change under the user: the backend's answer is bounded by the
  // resume hook's own timeout.
  await renderFor(backend);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  const releaseFocus = trapControlDialogFocus(overlay, dialog);

  function close() {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    releaseFocus();
  }
  function resume() {
    // No backendId is sent — main reapplies the session's RECORDED backend (§5.11). We only carry this
    // backend's own options, plus the view when the user CHANGED it (#670 E17): left at its preselected value,
    // nothing is stored, so opening the dialog and pressing Resume does not pin today's automatic route.
    const options = {};
    const chosen = [];
    fields.forEach((f, i) => {
      const el = dialog.querySelector(`#grd-${i}`);
      if (!el) return;
      const v = fieldValue(f, el);
      // A field the user changed is their choice for this launch; one left as it was drawn is not (#760).
      if (v !== shown[i]) chosen.push(f.id);
      // An empty text field means "not set". A `false` toggle does NOT — it means the user turned the
      // option OFF, and for an option whose default is ON (Claude's IDE emulation) dropping the false is
      // the difference between honouring their choice and silently overriding it. Same rule the stored
      // defaults follow (applyBackendDefaultsToOptions).
      if (v === '') return;
      options[f.id] = v;
    });
    if (pair && backend.id !== initialView) options.openerChoice = backend.id;
    options.resumeChosen = chosen;
    close();
    openSession(session, options);
  }
  function onKey(e) {
    if (e.key === 'Escape') close();
    // Enter on a View button toggles it; it must not also start the session.
    else if (e.key === 'Enter' && !e.target.matches('input') && !e.target.closest('.resume-view-switch')) resume();
  }
  dialog.querySelector('.new-session-cancel-btn').onclick = close;
  dialog.querySelector('.new-session-start-btn').onclick = resume;
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  document.addEventListener('keydown', onKey);
}

// Resume-with-configure. §5.11: resume is binary-bound — no backend chooser, no endpoint change; it
// only adjusts the recorded backend's own configFields. The dialog is generated from that schema for
// EVERY backend, Claude included (00 §4a: "this replaces today's hardcoded Claude Configure form").
async function showResumeSessionDialog(session) {
  // Resume is binary-bound (§5.11): the Configure form can only be the RECORDED backend's, never another's.
  // `sessionBackendId` returns the id the row actually carries (a deleted template's id survives here); the
  // `firstLaunchableId` fallback only covers a session with no provenance at all. No second fallback to
  // Claude — reaching for it (as this once did) showed Claude's configFields for a session that is not
  // Claude's, and every value the user then set was written against the wrong schema.
  const recordedId = (typeof sessionBackendId === 'function' ? sessionBackendId(session) : null) || firstLaunchableId();
  const backend = window.getBackend ? window.getBackend(recordedId) : null;
  if (backend) return showGeneratedResumeDialog(session, backend);

  // The recorded backend is not in the registry, so there is no honest form to show. A gear that does
  // nothing reads as a broken button, though — so say WHY instead of returning in silence (#226). Two
  // causes, told apart by whether the registry has loaded at all:
  const loaded = window._backendsById && Object.keys(window._backendsById).length > 0;
  if (!loaded) {
    // Cold start: the backend probes have not answered yet. Transient — pressing again works.
    if (typeof showControlToast === 'function') {
      showControlToast({ message: 'Backends are still loading — press Configure again in a moment.' });
    }
    return;
  }
  // Removed: the registry has loaded but this session's backend is gone — almost always a template that has
  // since been deleted. Name it; never offer another backend's form. Same informational shape as the
  // "Cannot fork this session yet" message above (showControlMessage + tone: 'warning').
  if (typeof showControlMessage === 'function') {
    showControlMessage({
      title: 'Backend unavailable',
      tone: 'warning',
      message: `This session ran on "${recordedId}", which is no longer available — most likely a template that has since been deleted. `
        + `Configure cannot show launch options for a backend that is gone; start a fresh session `
        + `(or recreate the template) to change how it launches.`,
      details: [{ label: 'Backend', value: recordedId }],
    });
  }
}

// Add Project (#675: plus its name, its tags, and "Add & Edit").
//
// The order is the contract: the PATH is settled first — validation, `addProject`, its refusal shown in the
// dialog — and only a project that was added gets a name, tags or a settings window. Every one of those is
// keyed on the path `addProject` ANSWERS with (the register's spelling), not on what was typed.
//
// - Name: the display name, written exactly the way the Projects manager's rename writes it
//   (`startRename` in panels/projects-admin.js) — a read-modify-write of `project:<the row's own path>`.
//   Identity, not a cascading setting, so no `settingsOwnerPath` (CLAUDE.md reflex 17). Empty = not written.
// - Tags: the project tag chip editor from panels/settings-project-tags.js, the same one the settings
//   window uses, minus the colour picker (settings-tags.js is not loaded here) — a new tag takes its
//   default colour, a typed name of an existing tag keeps that tag's (`readChipTags`, resolved against
//   the definitions fetched at write time). Written to `settingsOwnerPath(addedPath)` (shared/worktree-path.js),
//   NOT the row's own path: a worktree's tags are its project's — the key the settings window's tag editor
//   edits, since that window opens a worktree as its project (owner decision, #675). So adding a worktree
//   with tags tags the project it belongs to, while its NAME stays on the worktree's own row. Merged into
//   the tags that owner already has, because `projectTagsSet` REPLACES the set and re-adding a listed
//   project must not drop its tags. No projects-changed push follows a tag write, so the tag filter bar is
//   refreshed here.
// - Add & Edit opens the settings window only AFTER both writes landed: that window is a snapshot seeded
//   on open (renderer rule #146).
//
// Dismissal: once the name or tags hold input a backdrop click no longer closes the dialog (Escape still
// does). Enter submits, except in the tag input, where it makes a chip.
function showAddProjectDialog() {
  const overlay = document.createElement('div');
  overlay.className = 'add-project-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'add-project-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Add project');

  dialog.innerHTML = `
    <h3>Add Project</h3>
    <div class="add-project-hint">Select a folder to create a new project. To start a session in an existing project, use the + on its project header.</div>
    <div class="folder-input-row">
      <input type="text" id="add-project-path" placeholder="/path/to/project" autocomplete="off" spellcheck="false">
      <button class="add-project-browse-btn">Browse</button>
    </div>
    <div class="add-project-field">
      <label class="add-project-field-label" for="add-project-name">Name <span class="add-project-optional">optional</span></label>
      <input type="text" class="settings-input" id="add-project-name" placeholder="The folder name" autocomplete="off" spellcheck="false">
    </div>
    <div class="add-project-field">
      <label class="add-project-field-label" for="sv-project-tags-input">Tags <span class="add-project-optional">optional</span></label>
      <div id="sv-project-tags" class="settings-tag-editor">
        <span id="sv-project-tags-chips" class="settings-tag-chips"></span>
        <input type="text" id="sv-project-tags-input" class="settings-tag-input" placeholder="Add a tag…"
               autocomplete="off" role="combobox" aria-expanded="false" aria-autocomplete="list"
               aria-controls="sv-project-tags-suggest">
        <div id="sv-project-tags-suggest" class="settings-tag-suggest" role="listbox" hidden></div>
      </div>
    </div>
    <div class="add-project-error" id="add-project-error"></div>
    <div class="add-project-actions">
      <button class="add-project-cancel-btn">Cancel</button>
      <button class="add-project-edit-btn" title="Add the project, then open its settings">Add &amp; Edit</button>
      <button class="add-project-add-btn">Add</button>
    </div>
  `;

  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  const releaseFocus = trapControlDialogFocus(overlay, dialog);

  const pathInput = dialog.querySelector('#add-project-path');
  const nameInput = dialog.querySelector('#add-project-name');
  const tagsInput = dialog.querySelector('#sv-project-tags-input');
  const chipsBox = dialog.querySelector('#sv-project-tags-chips');
  const errorEl = dialog.querySelector('#add-project-error');
  pathInput.focus();

  // The tag editor's click-away listener hangs off this; close() takes it with it.
  const listeners = new AbortController();
  // Deterministic tag hue, shared with session-tag chips (bookmarks-tags.js) — the settings panel's rule.
  const tagColor = (tag) => (window.bookmarksTags && typeof window.bookmarksTags.pickColor === 'function')
    ? window.bookmarksTags.pickColor(tag)
    : '#61afef';
  // The suggestions are filled in when the tag definitions arrive; the editor reads the array per keystroke.
  const allProjectTags = [];
  const tagEditor = window.settingsProjectTags.create({ body: dialog, allProjectTags, tagColor, signal: listeners.signal });
  tagEditor.initProjectTagsEditor();
  Promise.resolve(window.api.projectTagsListAll ? window.api.projectTagsListAll() : [])
    .then((rows) => {
      // The settings panel's filter: hidden means "stop showing it", disabled means "not assignable".
      for (const r of (rows || [])) {
        if (r && r.tag && !r.hidden && !r.disabled) allProjectTags.push({ tag: r.tag, color: r.color || null });
      }
    })
    .catch(() => {});

  const holdsInput = () => !!(nameInput.value.trim() || tagsInput.value.trim() || chipsBox.querySelector('.settings-tag-chip'));

  function close() {
    listeners.abort();
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    releaseFocus();
  }

  let busy = false;   // Enter and a click can both land while the first add is still awaiting main
  async function addProject({ edit = false } = {}) {
    if (busy) return;
    const projectPath = pathInput.value.trim();
    if (!projectPath) {
      errorEl.textContent = 'Please enter a folder path.';
      errorEl.style.display = 'block';
      return;
    }
    errorEl.style.display = 'none';
    busy = true;
    try {
      const result = await window.api.addProject(projectPath);
      if (result.error) {
        errorEl.textContent = result.error;
        errorEl.style.display = 'block';
        return;
      }
      // The spelling the register holds, which is what the sidebar, the tags and the settings key on.
      const addedPath = result.projectPath || projectPath;
      // A tag still being typed counts, the way leaving the field would have made it a chip.
      if (tagsInput.value.trim()) tagsInput.blur();
      const name = nameInput.value.trim();
      // Resolved against the definitions as they are NOW, not the suggestion list (which may not have
      // arrived): a typed name of an existing tag keeps that tag's colour instead of recolouring it.
      const hasChips = !!chipsBox.querySelector('.settings-tag-chip');
      const defs = hasChips ? ((await window.api.projectTagsListAll().catch(() => [])) || []) : [];
      const tags = tagEditor.readChipTags(defs);
      close();

      const failed = [];
      if (name) {
        try {
          // The row's OWN path, as `startRename` writes it: a display name is identity, not a setting.
          const settingsKey = 'project:' + addedPath;
          const existing = (await window.api.getSetting(settingsKey)) || {};
          existing.displayName = name;
          await window.api.setSetting(settingsKey, existing);
        } catch (err) {
          failed.push({ label: 'Name', value: (err && err.message) || String(err) });
        }
      }
      if (tags.length) {
        try {
          // A worktree's tags are its PROJECT's — the same key the settings window's tag editor edits.
          const tagsOwner = settingsOwnerPath(addedPath) || addedPath;
          const current = (await window.api.projectTagsGet(tagsOwner).catch(() => [])) || [];
          const have = new Set(current.map(t => t.tag));
          // The project's own tags go back with their stored colour — null writes none, so nothing is recoloured.
          const merged = current.map(t => ({ tag: t.tag, color: t.color || null }))
            .concat(tags.filter(t => !have.has(t.tag)));
          await window.api.projectTagsSet(tagsOwner, merged);
        } catch (err) {
          failed.push({ label: 'Tags', value: (err && err.message) || String(err) });
        }
      }

      await loadProjects();
      if (tags.length) window._refreshProjectTagFilter?.();

      if (failed.length && typeof showControlMessage === 'function') {
        showControlMessage({
          title: 'Project added',
          tone: 'warning',
          message: 'The project was added, but not everything could be saved with it. You can set it in the project settings.',
          details: failed,
        });
      }
      if (edit) window.api.openSettingsWindow('project', addedPath);
    } finally {
      busy = false;
    }
  }

  dialog.querySelector('.add-project-browse-btn').onclick = async () => {
    const folder = await window.api.browseFolder();
    if (folder) pathInput.value = folder;
  };

  dialog.querySelector('.add-project-cancel-btn').onclick = close;
  dialog.querySelector('.add-project-add-btn').onclick = () => addProject();
  dialog.querySelector('.add-project-edit-btn').onclick = () => addProject({ edit: true });
  // A stray click beside the dialog must not throw away a name and tags somebody typed.
  overlay.addEventListener('click', (e) => { if (e.target === overlay && !holdsInput()) close(); });

  function onKey(e) {
    if (e.key === 'Escape') close();
    // In the tag input Enter makes a chip (the editor only preventDefaults it), so it must not also add.
    // On a focused button Enter is that button's own click — Add & Edit must not turn into a plain Add.
    if (e.key === 'Enter' && e.target !== tagsInput && !(e.target.closest && e.target.closest('button'))) addProject();
  }
  document.addEventListener('keydown', onKey);
}
