// Settings: the blob on disk, the cascade that turns it into what a launch actually uses, and the
// export/import pair (#145).
//
// THE TRUST BOUNDARY IS scrubBlobForDisk: nothing a RENDERER supplied reaches the disk without it. The
// scrub lives on the main side of the IPC on purpose, because the renderer can be bypassed — which is also
// why it cannot be the renderer that decides to call it.
//
// TWO doors take renderer input, and both go through it (#221): `set-setting` (via persistSettingsBlob,
// which adds the backend re-arm) and `merge-setting` (which must NOT re-arm — it fires on every sidebar
// drag). This comment used to say the second one walked around the guard; it no longer does, and the test
// in test/backend-env.test.js drives both channels rather than reading this paragraph.
//
// windows.js (window bounds, zoom) and projects.js also call ctx.db.setSetting directly, and stay that
// way ON PURPOSE: neither takes a blob from the renderer. They read-modify-write a blob that was already
// scrubbed on its way in and add values the MAIN process computed (a window rectangle, a zoom factor, the
// project register). Routing them through the scrub would cost a walk of every launcher and backendEnv
// entry on every window move and buy nothing — there is no untrusted input on that path. If one of them
// ever starts writing something a renderer handed it, it belongs on one of the two doors above.
//
// THE CASCADE IS PER OPTION, not per blob (#149). `backendDefaults` used to be taken as one object
// whenever the project's was non-empty, which froze every backend's defaults at the moment a project
// overrode a single Codex option — later changes to the global defaults could never reach it again.
//
// Electron arrives through ctx (the two file dialogs are the only thing here that needs it), and so does
// the DB. That keeps this file loadable in `node --test`. It is not tidiness: `test/backend-env.test.js`
// used to pull `stripBackendEnvSecrets` out of main.js's SOURCE TEXT and run it through `new Function`,
// and `test/settings-cascade.test.js` did the same for the merge — both only because main.js needs
// Electron and could never be required. They require this module now.
// (The DB has a second reason: db.js resolves DATA_DIR at module load, so a top-level require here would
// run before main.js sets it — see main.js:81-85 and test/main-modules-no-db.test.js.)
'use strict';

const fs = require('fs');
const profiles = require('../backends/profiles');
// The descriptor registry, for the one question this file asks a backend: has it retired a launch option's
// value, and what does a blob that still holds one become (#617). No backend id is spelled here.
const backends = require('../backends');
const settingsTransfer = require('./settings-transfer');
// Initialised by main.js with the settings accessors before any dialog can open (#843).
const dialogDirs = require('./dialog-dirs');
// A thrown fs error names the file it failed on, and this one is a path the user picked (#457).
const { readableError } = require('./readable-error');
const { settingsOwnerPath } = require('../shared/worktree-path');
const docsFolders = require('./docs-folders');
const { DOCS_LIMITS, docsLimitValue } = require('../shared/docs-limits');
const { validateExternalMcpServers } = require('../shared/external-mcp-validate');
const { SETTING_KEY: EXTERNAL_MCP_KEY, PRUNE_KEY: EXTERNAL_MCP_PRUNE_KEY } = require('./external-mcp');
const { launchLayer, appToolLayer, cliGroups, sharedIdsOfGroup } = require('../shared/backend-modes');

let ctx = null;

/**
 * @param {object} context
 * @param {object} context.db  getSetting/setSetting/deleteSetting/listSettings + getProjectStates/setProjectState.
 *   `setProjectState` is NOT the raw store call: main.js wraps it so the register row is resolved first
 *   (#566). An import carries whatever spelling its file was written with, and `project_meta` upserts on
 *   the path string, so a raw write would open a second row beside the listed one and report success.
 *   Wrapped there rather than resolved here because `projects.js` requires this module — the direct
 *   import would be a cycle.
 * @param {object} context.dialog  Electron's, injected so this module needs no electron require
 * @param {(sender: any) => any} context.getParentWindow  the window that ASKED — the export/import
 *   buttons also render in the standalone settings pop-out, so the dialog must not always parent to main
 * @param {() => void} context.broadcastSettingsChanged
 * @param {() => void} context.startBackendWatchers
 * @param {{ postReconcile: () => void }} context.indexWorker
 * @param {() => void} context.notifyRendererProjectsChanged
 * @param {() => void} [context.applySpellCheck]
 * @param {(ownerPath: string, changed: { list: boolean, prune: boolean }) => void} [context.noteMcpSettings]
 *   a project's external MCP list or prune flag changed on a write (#910); main.js hands it to `mcp-reload.js`
 * @param {object} context.log
 */
function init(context) {
  ctx = context;
}

// NOTE: Claude's launch options (permissionMode, worktree, chrome, addDirs, preLaunchCmd,
// mcpEmulation, afkTimeoutSec, …) are NOT here. They are a backend's launch options like any other
// backend's and live under `backendDefaults.claude` (§4a) — see migrateClaudeLaunchDefaults below.
// What remains here is what belongs to the app, not to a CLI.
const SETTING_DEFAULTS = {
  // 10, not 5 (#237). This said 5 for as long as it existed and reached nobody: the sidebar — the only
  // consumer — reads the RAW `global` blob, so with the key unsaved it kept the renderer's own 10, and the
  // 5 only ever left here through get-effective-settings, whose callers (launch dialogs, spawn) do not
  // read it. Correcting the dead value to what actually applies keeps every existing sidebar as it is;
  // choosing 5 would have shortened everyone's session list without them touching anything.
  visibleSessionCount: 10,
  // Idle maintenance (spec 45). Off until someone asks for it, because each action is a real model turn. A refresh interval
  // of 0 means the backend's own bound; a limit and a ceiling above the scheduler's hard caps are cut down there.
  idleMaintenanceMode: 'off',
  idleMaintenanceIdleMinutes: 10,
  idleMaintenanceRefreshMinutes: 0,
  idleMaintenanceRefreshLimit: 3,
  idleMaintenanceCeilingMinutes: 180,
  idleMaintenanceBestEffortCompact: false,
  // May a session's own agent have it compacted (#963, spec 56): 'off' | 'ask' (the user confirms each request) | 'auto'. Any other
  // stored value reads as 'off'.
  agentCompaction: 'off',
  // What the documentation tools index at most, and the project-relative folders they leave out (#1005, spec 59). Defaults and
  // ranges: src/shared/docs-limits.js.
  ...Object.fromEntries(DOCS_LIMITS.map(({ key, fallback }) => [key, fallback])),
  docsExclude: [],
  // A project's GitHub or GitLab issues in Tasks & notes (#816): off until someone asks for them, because it
  // starts a CLI that talks to a server. The binary paths are not here: they are global only, see forge-issues.js.
  forgeIssuesEnabled: false,
  forgeProvider: 'auto',
  forgeRemote: 'origin',
  // What happens when a session asks for another project's sessions or a review/task there and holds no grant (#918,
  // spec 51 O3): 'ask' shows the question, 'refuse' refuses without one. Global only; any other stored value reads as
  // 'ask' (`askModeOf` in project-access.js). The grant itself is the project key `mcpAccess`, not a default.
  mcpAccessAsk: 'ask',
  sidebarWidth: 340,
  // Whether a session sidebar starts open in a session that has no stored state of its own (#831): 'open' | 'closed'.
  sessionSidebarDefault: 'closed',
  // Where a session sidebar's state (open, width, open groups) applies (#893): 'session' | 'project' | 'global'. The
  // states themselves are written by the sidebar and have no default.
  sessionSidebarScope: 'session',
  // How many tasks, and how many issues, a session sidebar shows before "Show more" (#950), 5 to 200.
  sessionSidebarTaskRows: 30,
  terminalTheme: 'switchboard',
  shellProfile: 'auto',
  // T-2.5/T-3.7: the Terminal bucket's shell (in-app plain terminal + External Terminal).
  // 'inherit' = use the CLI shell (`shellProfile`) — the default, so behaviour is unchanged.
  terminalShellProfile: 'inherit',
  conptyBackend: 'bundled',
  // What the plan picker types into the prompt (#453). A template rather than a fixed sentence: what
  // a CLI should be told about a plan is a matter of taste and of which CLI it is. `{path}`,
  // `{title}` and `{filename}` are substituted; the plan itself is never inserted.
  //
  // In the cascade, so a project whose agents want a different phrasing can say so — the same reason
  // a saved variable carries its own insert template rather than one global one.
  planInsertTemplate: 'Follow the plan at {path}',
  // Where a project keeps its own plan documents (#450). Relative to the project root, because that is
  // the only kind of path Claude's own `plansDirectory` will accept — and a convention that only works
  // for one CLI is not one. In the cascade: a project that keeps them somewhere else says so.
  planDir: '.plans',
  // What the skill picker types when the backend in the terminal cannot run a skill from its prompt
  // (#462) — and what EVERY Switchboard skill inserts, because those belong to no CLI. `{path}` and
  // `{name}` are substituted. In the cascade for the same reason the plan template is: how a CLI should
  // be told about a document is a matter of taste and of which CLI it is.
  skillInsertTemplate: 'Use the skill at {path}',
  // What the task picker and the session sidebar's task rows type (#857). `{title}`, `{id}`, `{status}` and
  // `{note}` are substituted. In the cascade, like the skill and plan templates: a project whose agents want a
  // different phrasing says so. The default is the text a task row inserted before the template existed.
  taskInsertTemplate: '{title} (task #{id})',
  // Where the app's own skills live (#462). Unset means the `skills` directory beside the database,
  // which is the case that needs no decision from anyone. A value set here is a path: absolute as given,
  // otherwise resolved against the project when there is one and against the data directory when there
  // is not — so a project can keep its skills in the repository without every other project inheriting
  // a relative path that means nothing there.
  skillsDir: '',
  // Whether picking a skill presses Enter (#462). It does, and that is deliberately the opposite of the
  // variable and plan pickers: those insert material INTO a sentence the user is still writing, while
  // picking a skill is asking for it to run. Off leaves the line in the prompt with the cursor after it.
  submitSkillOnPick: true,
  // The directory names the Plans list looks for in a project (#454). Read-only discovery: whatever is
  // found is listed, nothing is created. A list rather than one name, because the point is to recognise
  // what a project ALREADY does instead of insisting it does what we would have chosen.
  planDirNames: ['.plans', 'docs/plans', 'plans', '.agent/plans'],
  // Where a project's handoff packets are READ from (#468). Same shape and same reason as the plans list
  // above: a handoff skill has been writing markdown into projects for longer than this app has known
  // about it, so the job is to recognise those directories rather than insist on one of ours.
  //
  // `prompts/` is deliberately not here although the skills write there first: in many repositories that
  // directory is prompt assets, and scanning it would offer files that are not handoffs at all. A project
  // that does keep them there adds it.
  //
  // Neither is any backend's own folder, and that is a rule rather than an omission: where a CLI keeps
  // things is a DECLARED capability. A backend that has a handoff directory of its own says so through
  // `handoffDirs()` on its descriptor, and `src/app/handoffs.js` reads both.
  handoffDirNames: ['.handoffs', 'docs/handoffs', 'handoffs', '.agent/handoffs'],
  // …and where a NEW packet is written. Its own setting rather than "the first entry of the list above",
  // because reordering a read list must not silently move where future packets land. Relative to the
  // project root, and a dot-directory by default for the reason `planDir` is one: a packet is full of
  // paths and machine names, so the default is the one that cannot leak into a repository unnoticed.
  handoffDir: '.handoffs',
  // What the handoff picker types into the prompt (#469). `{path}`, `{title}` and `{filename}` are
  // substituted; the packet itself is never inserted — it runs to hundreds of lines and belongs in the
  // agent's context through its own file tools.
  handoffInsertTemplate: 'Continue from the handoff at {path}',
};
// NOT IN THE CASCADE (#239): `sessionMaxAgeDays` and `autoHideDays`. They read like per-project settings
// — one project is an archive worth keeping visible, another is noise — but they are how the sidebar as a
// WHOLE is trimmed, and a per-project answer would mean the same list is pruned by different rules
// depending on which project a row belongs to, with nothing showing which rule applied. They stay global
// and are set in Settings. Revisit only together with a UI that makes such an override visible.
//
// Their DEFAULTS still live in one place, here — being global-only is not a licence to scatter them. They
// were spread over four literals across three files (app.js, settings-panel.js twice, projects.js), which
// is exactly the shape #237 had to be dug out of: independent numbers that happen to agree until one of
// them is edited. The renderer cannot require this module, so its literals are pinned against these by
// test/settings-defaults.test.js — same technique as visibleSessionCount.
const GLOBAL_ONLY_DEFAULTS = {
  sessionMaxAgeDays: 3,   // hide sessions older than N days; 0 = no limit
  autoHideDays: 0,        // auto-hide inactive projects after N days; 0 = off
  // How stale a project has to be to start collapsed in `auto` mode (#278); 0 = collapse nothing.
  // Deliberately NOT sessionMaxAgeDays: that one decides which SESSIONS of a project are folded away,
  // this one decides whether the PROJECT starts open, and tying both to one number means neither can be
  // tuned. The default matches sessionMaxAgeDays so a fresh install behaves as it always has; an install
  // that had chosen a different value keeps it through the migration that seeds this key.
  sidebarCollapseAgeDays: 3,
};

/**
 * A settings blob may carry `customLaunchers[].env` (Tier-3, T-3.10). Those values follow the same rule
 * as a profile's: a `$VAR` reference (resolved at spawn) or a plain literal — but NEVER a raw key. This
 * drops any value that looks like one, so a pasted token cannot reach the disk.
 * Returns { value, removed[] }; `value` is the original object when nothing was stripped.
 */
function stripLauncherSecrets(blob) {
  const removed = [];
  if (!blob || typeof blob !== 'object' || !Array.isArray(blob.customLaunchers)) return { value: blob, removed };

  const launchers = blob.customLaunchers.map(l => {
    if (!l || typeof l !== 'object' || !l.env || typeof l.env !== 'object') return l;
    const env = {};
    for (const [k, v] of Object.entries(l.env)) {
      if (typeof v === 'string' && profiles.looksLikeRawSecret(v, k)) {
        removed.push(`${l.name || l.id || 'launcher'}.${k}`);
        continue;   // dropped: an unresolved $VAR is dropped at spawn too, so this fails visibly, not silently
      }
      env[k] = v;
    }
    return { ...l, env };
  });

  if (!removed.length) return { value: blob, removed };
  return { value: { ...blob, customLaunchers: launchers }, removed };
}

/**
 * The same rule for a BACKEND's own env bundle (`backendEnv.<id>`). It goes to disk exactly like a
 * launcher's and a template's, so it gets exactly the same guard: a value that looks like a pasted key is
 * dropped here, at the trust boundary, and never written. A `$VAR` reference is the supported way — it is
 * resolved at spawn and lives only in the user's environment.
 */
function stripBackendEnvSecrets(blob) {
  const removed = [];
  if (!blob || typeof blob !== 'object' || !blob.backendEnv || typeof blob.backendEnv !== 'object') {
    return { value: blob, removed };
  }
  const out = {};
  for (const [backendId, env] of Object.entries(blob.backendEnv)) {
    if (!env || typeof env !== 'object') continue;
    const clean = {};
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string' && profiles.looksLikeRawSecret(v, k)) {
        removed.push(`${backendId}.${k}`);
        continue;   // an unresolved $VAR is dropped at spawn too, so this fails visibly, not silently
      }
      clean[k] = v;
    }
    out[backendId] = clean;
  }
  if (!removed.length) return { value: blob, removed };
  return { value: { ...blob, backendEnv: out }, removed };
}

/**
 * A CLI can RETIRE a value this app used to offer, and then a blob written before that holds a value the
 * launch cannot use — Codex dropped `untrusted` and `on-failure` from `--ask-for-approval`, and a session
 * started with either died at spawn (#617).
 *
 * The replacement is the BACKEND's answer, never the core's: a select field declares `retiredChoices`
 * ({ dead: surviving }) and this walks `backendDefaults` asking the descriptor. So no backend id and no
 * CLI's vocabulary is spelled here (`.claude/rules/backends.md`), and the next CLI that drops a value
 * needs one line in its own folder.
 *
 * It rewrites the STORED blob rather than substituting at launch — the correction happens once, in
 * whichever scope holds the dead value, and the settings screen then shows what will actually be sent.
 * Pure: returns { value, changed[] }, and `value` is the original object when nothing was rewritten.
 */
/**
 * One options object against one descriptor's fields. Returns a NEW object when something was rewritten
 * and null when nothing was, so a caller can tell "unchanged" from "changed to the same thing" and leave
 * an untouched store alone. Every note it appends names the field and both values, because the log line is
 * the only place a user ever learns their choice was moved.
 */
function rewriteRetiredIn(descriptor, opts, label, changed) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) return null;
  let replaced = null;
  for (const field of (descriptor && descriptor.configFields) || []) {
    const retired = field && field.retiredChoices;
    if (!retired || typeof retired !== 'object') continue;
    const value = (replaced || opts)[field.id];
    if (typeof value !== 'string' || !Object.prototype.hasOwnProperty.call(retired, value)) continue;
    replaced = replaced || { ...opts };
    replaced[field.id] = retired[value];
    changed.push(`${label}.${field.id}: ${value} -> ${retired[value]}`);
  }
  return replaced;
}

function rewriteRetiredChoices(blob) {
  const changed = [];
  const stored = blob && typeof blob === 'object' ? blob.backendDefaults : null;
  if (!stored || typeof stored !== 'object') return { value: blob, changed };

  const next = {};
  for (const [backendId, opts] of Object.entries(stored)) {
    // An id nothing is registered under (a backend that was removed, a template this process has not been
    // told about) answers null — leave its options exactly as they are rather than guessing at them.
    next[backendId] = rewriteRetiredIn(backends.get(backendId), opts, backendId, changed) || opts;
  }

  if (!changed.length) return { value: blob, changed };
  return { value: { ...blob, backendDefaults: next }, changed };
}

/**
 * The same rewrite over every store that can hold one, and there are TWO of them.
 *
 * The settings blobs: `global` AND every `project:` blob, because the cascade stores an option wherever
 * the user set it — a project that overrode one option holds that one and nothing else.
 *
 * And a TEMPLATE's own options, which are not in a settings blob at all: a template is one record —
 * base, name, icon, options, env — kept in `profiles.json` (`backends/profiles.js`), and its options sit
 * at the TOP of the cascade, so a template saved with a value the CLI has since retired sends it in
 * preference to every scope above. That store was nearly left out of this on the grounds that it needs
 * Electron, and it does not: this module has required it since long before #617, and its Electron use is
 * a lazy require inside the path resolver. A template's fields belong to the backend it RUNS ON, so the
 * base descriptor is what answers for them.
 *
 * Called once at startup beside the Claude migration (`app/lifecycle.js`), before any window has read
 * settings, so no form is ever open against a value this is about to change. Idempotent: a second pass
 * finds nothing and writes nothing.
 */
function migrateRetiredChoices() {
  const notes = [];

  // Collecting the scopes is itself two reads that can fail, and each is guarded separately: an
  // unreadable `global` must not cost the project blobs, and neither must cost the templates.
  const scopes = [];
  try { scopes.push({ key: 'global', value: ctx.db.getSetting('global') }); }
  catch (err) { ctx.log.warn('[settings] could not read the global blob:', err?.message || err); }
  try { scopes.push(...ctx.db.listSettings('project:')); }
  catch (err) { ctx.log.warn('[settings] could not list the project blobs:', err?.message || err); }

  for (const scope of scopes) {
    // One try PER SCOPE. A single wrapper around the loop would let one unreadable blob take every scope
    // after it AND the template pass below with it — and the scope that throws is the one nobody can
    // predict, because these blobs come off disk.
    try {
      const { value, changed } = rewriteRetiredChoices(scope.value);
      if (!changed.length) continue;
      ctx.db.setSetting(scope.key, value);
      for (const note of changed) notes.push(`${scope.key} ${note}`);
    } catch (err) {
      ctx.log.warn(`[settings] could not rewrite ${scope.key}:`, err?.message || err);
    }
  }

  try {
    // A save rewrites the WHOLE file from the loader's KEPT state, so any record `ensureLoaded` discarded —
    // one past the cap, a duplicate id, a structurally invalid one — would be erased by this write. That has
    // always been true of a template save, but it has always taken a user pressing Save; doing it from a
    // startup pass would delete records the user has never been told about, as a side effect of a fix to a
    // different field. So the pass declines instead, says so, and leaves the templates to the editor — where
    // the same erasure is at least the user's own act.
    const dropped = profiles.droppedAtLoad();
    if (dropped > 0) {
      ctx.log.warn(`[settings] not rewriting template launch options: profiles.json holds ${dropped} record(s) this app could not load, and a save would drop them`);
    } else {
      for (const profile of profiles.list()) {
        const changed = [];
        const options = rewriteRetiredIn(backends.get(profile.backendId), profile.options, `template:${profile.id}`, changed);
        if (!options) continue;
        // The same leniency the loader reads an existing record with: a template already on disk must not be
        // refused by a heuristic while we are correcting a different field of it.
        const saved = profiles.save({ ...profile, options }, { allowSecrets: true, skipLeakCheck: true });
        if (!saved.ok) { ctx.log.warn(`[settings] could not rewrite template ${profile.id}: ${saved.error}`); continue; }
        // `persisted: false` means the file could not be written. The record is correct in memory, so the app
        // behaves; the note must not claim a disk write that did not happen, or the next start looks like a
        // rewrite that undid itself.
        if (!saved.persisted) { ctx.log.warn(`[settings] template ${profile.id} corrected in memory — profiles.json could not be written`); continue; }
        for (const note of changed) notes.push(note);
      }
    }
  } catch (err) {
    // A template store that cannot be read leaves the settings blobs already corrected above.
    ctx.log.warn('[settings] template launch-option rewrite failed:', err?.message || err);
  }

  if (notes.length) {
    ctx.log.info(`[settings] rewrote launch option(s) the CLI no longer accepts: ${notes.join(', ')}`);
  }
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * One-time move of launch defaults a CLI's modes now store once (#761, D4/D5). A CLI group is an owner plus the
 * drivers that name it (`cliGroups` over the FULL registry, the same rule the settings page and a launch use);
 * the ids stored once are `sharedIdsOfGroup(group)`, never listed here. Per scope, per driver, per shared id:
 *   - the owner has no value (absent or null) and the driver has one: it moves to the owner. `''` and `false` are
 *     values and move;
 *   - the owner has an equal value: the driver's copy is dropped;
 *   - the owner has a different value: the owner wins (O1) and the driver's value is kept under
 *     `backendDefaultsReplaced.<driverId>.<field>` in the same blob, so nothing is dropped silently. The FIRST
 *     value set aside stays: a later conflicting one never overwrites it (it is dropped, and the note says so).
 * A field only one mode has is never touched, nor is an id the registry does not know, a template, or a blob
 * that is not an object. A driver entry left empty is removed. Idempotent: a second pass changes nothing.
 *
 * Pure: returns { value, changed[], detail[] }, `value` is the original object when nothing moved. `changed`
 * notes name the driver, the field and the outcome and NO values (a shared field can hold a path or prompt
 * text, and the callers log them at info); `detail` carries the same with the values, for `debug`.
 * `knownGroups` lets a caller that walks many blobs ask the registry once.
 */
function moveSharedLaunchDefaults(blob, knownGroups) {
  const changed = [];
  const detail = [];
  const stored = isPlainObject(blob) ? blob.backendDefaults : null;
  // Cheap exit before the registry is asked: this runs on every settings write, and most blobs hold no defaults.
  if (!isPlainObject(stored) || !Object.keys(stored).length) return { value: blob, changed, detail };

  let groups = knownGroups;
  if (!groups) {
    try { groups = cliGroups(backends.list() || []); } catch { return { value: blob, changed, detail }; }
  }

  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const isValue = v => v !== undefined && v !== null;
  const next = { ...stored };
  let replaced = null;

  for (const group of groups) {
    const shared = sharedIdsOfGroup(group);
    if (!shared.size) continue;
    const ownerId = group.owner.id;
    if (next[ownerId] != null && !isPlainObject(next[ownerId])) continue;
    for (const driver of group.drivers) {
      const entry = next[driver.id];
      if (!isPlainObject(entry)) continue;
      let driverOpts = null;
      let ownerOpts = null;
      for (const field of shared) {
        if (!has(entry, field) || !isValue(entry[field])) continue;
        driverOpts = driverOpts || { ...entry };
        ownerOpts = ownerOpts || { ...(next[ownerId] || {}) };
        const dv = entry[field];
        delete driverOpts[field];
        if (!isValue(ownerOpts[field])) {
          ownerOpts[field] = dv;
          changed.push(`${driver.id}.${field}: moved to ${ownerId}`);
          detail.push(`${driver.id}.${field}: moved to ${ownerId}: ${JSON.stringify(dv)}`);
        } else if (JSON.stringify(ownerOpts[field]) !== JSON.stringify(dv)) {
          replaced = replaced || { ...(isPlainObject(blob.backendDefaultsReplaced) ? blob.backendDefaultsReplaced : {}) };
          const aside = isPlainObject(replaced[driver.id]) ? replaced[driver.id] : {};
          if (isValue(aside[field])) {
            // The FIRST value set aside stays: a later conflicting one must not overwrite what was kept earlier.
            changed.push(`${driver.id}.${field}: ${ownerId} kept, driver value dropped (an earlier one is already set aside)`);
            detail.push(`${driver.id}.${field}: ${ownerId} ${JSON.stringify(ownerOpts[field])}, dropped ${JSON.stringify(dv)}, set aside earlier ${JSON.stringify(aside[field])}`);
          } else {
            replaced[driver.id] = { ...aside, [field]: dv };
            changed.push(`${driver.id}.${field}: ${ownerId} kept, driver value set aside in backendDefaultsReplaced`);
            detail.push(`${driver.id}.${field}: ${ownerId} ${JSON.stringify(ownerOpts[field])}, set aside ${JSON.stringify(dv)}`);
          }
        }
        // An equal value needs no note: the copy is simply redundant.
      }
      if (!driverOpts) continue;
      next[ownerId] = ownerOpts;
      if (Object.keys(driverOpts).length) next[driver.id] = driverOpts;
      else delete next[driver.id];
    }
  }

  // An equal-value drop leaves no note, but it is still a change to write.
  if (JSON.stringify(next) === JSON.stringify(stored) && !replaced) return { value: blob, changed, detail };
  const value = { ...blob, backendDefaults: next };
  if (replaced) value.backendDefaultsReplaced = replaced;
  return { value, changed, detail };
}

/** One info line per note, no values (a shared field can hold a path or prompt text); the values go to debug. */
function logSharedMove(label, result) {
  for (const note of result.changed) ctx.log.info(`[settings] shared launch default ${label} ${note}`);
  if (typeof ctx.log.debug === 'function') for (const d of result.detail) ctx.log.debug(`[settings] shared launch default ${label} ${d}`);
}

/**
 * The move above over `global` and every `project:` blob, once at startup beside `migrateRetiredChoices`
 * (`app/lifecycle.js`, before any window reads settings). One try per scope, writes only a blob that changed,
 * one `info` line per value moved or kept aside.
 */
function migrateSharedLaunchDefaults() {
  const scopes = [];
  try { scopes.push({ key: 'global', value: ctx.db.getSetting('global') }); }
  catch (err) { ctx.log.warn('[settings] could not read the global blob:', err?.message || err); }
  try { scopes.push(...ctx.db.listSettings('project:')); }
  catch (err) { ctx.log.warn('[settings] could not list the project blobs:', err?.message || err); }

  // The registry is asked once for all scopes, and only when some scope holds launch defaults at all.
  let groups = null;
  for (const scope of scopes) {
    try {
      const stored = isPlainObject(scope.value) ? scope.value.backendDefaults : null;
      if (!isPlainObject(stored) || !Object.keys(stored).length) continue;
      groups = groups || cliGroups(backends.list() || []);
      const result = moveSharedLaunchDefaults(scope.value, groups);
      if (result.value === scope.value) continue;
      ctx.db.setSetting(scope.key, result.value);
      logSharedMove(scope.key, result);
    } catch (err) {
      ctx.log.warn(`[settings] could not move shared launch defaults in ${scope.key}:`, err?.message || err);
    }
  }
}

/**
 * The one way a settings blob reaches the disk. Every writer goes through here — the settings
 * form, and the settings IMPORT (#145). An importer that called setSetting() directly would be a
 * back door around both halves of this: the secret scrub below, and the backend re-arm.
 */
/**
 * THE SCRUB ITSELF — everything a renderer-supplied blob has to survive before it may reach the disk.
 *
 * Custom launchers (Tier-3) carry an env block, and the settings blob goes to DISK. A profile's env is
 * guarded at exactly this boundary (profiles.save rejects a literal key); the launchers promised "the same
 * hygiene" in their own comment and never had it — a pasted key was written out verbatim.
 *
 * Its own function since #221, because there is more than one door: `merge-setting` also takes a partial
 * from the renderer, and it used to write straight through. A guard that sits on only one of two doors is
 * decorative. It never throws — a settings save must not fail on this.
 */
function scrubBlobForDisk(value, { moveShared = true } = {}) {
  try {
    const stripped = stripLauncherSecrets(value);
    if (stripped.removed.length) {
      ctx.log.warn(`[launchers] refused to persist literal secret(s): ${stripped.removed.join(', ')} — use a $VAR reference`);
      value = stripped.value;
    }
    const env = stripBackendEnvSecrets(value);
    if (env.removed.length) {
      ctx.log.warn(`[backends] refused to persist literal secret(s) in backendEnv: ${env.removed.join(', ')} — use a $VAR reference`);
      value = env.value;
    }
    // …and the retired-choice rewrite (#617), because the startup migration alone leaves two ways back in:
    // a settings screen whose form was loaded before the rewrite and then applied, and an IMPORT of a file
    // exported before the CLI dropped the value. Both arrive here, so the dead value cannot be written at
    // all rather than being corrected on the next start.
    const retired = rewriteRetiredChoices(value);
    if (retired.changed.length) {
      ctx.log.warn(`[backends] rewrote launch option(s) the CLI no longer accepts: ${retired.changed.join(', ')}`);
      value = retired.value;
    }
    // A project's documentation folders (#974): only names that can be one are stored. Every read checks them again.
    const named = value && typeof value === 'object' ? value[docsFolders.SETTING_KEY] : undefined;
    if (named !== undefined) value = { ...value, [docsFolders.SETTING_KEY]: docsFolders.normalizeFolders(named).folders };
    // The folders the tools leave out and their limits (#1005), in either scope. No value means "inherit" and stays away.
    for (const key of [docsFolders.EXCLUDE_KEY, ...DOCS_LIMITS.map((l) => l.key)]) {
      const given = value && typeof value === 'object' ? value[key] : undefined;
      if (given === undefined || given === null) continue;
      value = { ...value, [key]: key === docsFolders.EXCLUDE_KEY ? docsFolders.normalizeFolders(given).folders : docsLimitValue(key, given) };
    }
    // …and the shared-launch-default move (#761, R6): an import or a form loaded before the startup move can
    // write a value back under a driver's id that its CLI group now stores once under the owner.
    const moved = moveShared ? moveSharedLaunchDefaults(value) : { value };
    if (moved.value !== value) {
      logSharedMove('(write)', moved);
      value = moved.value;
    }
  } catch { /* never block a settings save on this */ }
  return value;
}

// What of a project blob a running session cares about: the validated external list (entries, enabled flag, backend
// filter) and the prune flag. Per-launch tool-group toggles are launch options and are not here (spec 50, O5).
function mcpSettingsOf(blob) {
  const obj = blob && typeof blob === 'object' && !Array.isArray(blob) ? blob : {};
  return {
    list: JSON.stringify(validateExternalMcpServers(obj[EXTERNAL_MCP_KEY]).servers),
    prune: obj[EXTERNAL_MCP_PRUNE_KEY] === true,
  };
}

function noteMcpSettingsChange(key, before, after) {
  if (before.list === after.list && before.prune === after.prune) return;
  // The key of a project blob is already the settings owner's path; `mcp-reload` compares it with each session's owner.
  const ownerPath = key.slice('project:'.length);
  try {
    ctx.noteMcpSettings(ownerPath, { list: before.list !== after.list, prune: before.prune !== after.prune });
  } catch (err) {
    ctx.log.warn('[settings] the MCP reload was not told of a change:', err?.message || err);
  }
}

function persistSettingsBlob(key, value) {
  value = scrubBlobForDisk(value);

  // The project's app-given MCP settings before the write, to tell a running session what changed (#910, spec 50).
  // A read or compare that throws costs the notice, never the save.
  let mcpBefore = null;
  if (key.startsWith('project:') && ctx.noteMcpSettings) {
    try { mcpBefore = mcpSettingsOf(ctx.db.getSetting(key)); } catch (err) {
      ctx.log.warn('[settings] the MCP settings before the write were not read:', err?.code || 'error');
    }
  }
  ctx.db.setSetting(key, value);
  if (mcpBefore) {
    try { noteMcpSettingsChange(key, mcpBefore, mcpSettingsOf(value)); } catch (err) {
      ctx.log.warn('[settings] the MCP settings change was not compared:', err?.code || 'error');
    }
  }
  // Enabling/disabling a backend changes which stores must be watched and scanned. Re-arm here so
  // the change takes effect immediately instead of only after a restart (§5.8: a newly-enabled
  // `ready` backend must "appear with no code change" — and with no restart either).
  if (key === 'global') {
    try {
      ctx.startBackendWatchers();
      // The roster the worker scans is recomputed per request, so a full reconcile picks up the
      // just-enabled/disabled backend; postReconcile pushes projects-changed itself on apply.
      ctx.indexWorker.postReconcile();
      ctx.notifyRendererProjectsChanged();
    } catch (err) {
      ctx.log.warn('[backends] re-arm after settings change failed:', err?.message || err);
    }
    try {
      if (ctx.applySpellCheck) ctx.applySpellCheck();
    } catch (err) {
      ctx.log.warn('[spell-check] could not apply the setting:', err?.message || err);
    }
  } else if (key.startsWith('project:')) {
    // A project blob carries the display name the sidebar renders (buildProjectsFromCache reads it
    // through getProjectDisplayNames), so a save has to push or the list keeps the old name until an
    // unrelated index event happens to fire — arbitrarily long on an idle app (#433). The push belongs
    // HERE and not in the renderer that saved: the settings pop-out has no project list of its own to
    // reload, and every window's copy is stale, not just the sender's.
    try {
      ctx.notifyRendererProjectsChanged();
    } catch (err) {
      ctx.log.warn('[settings] projects push after project save failed:', err?.message || err);
    }
  }
}

/** A project's stored blob by its owner path: the key is built here, from `settingsOwnerPath` (reflex 17). */
function getProjectBlob(ownerPath) {
  return ctx.db.getSetting('project:' + settingsOwnerPath(ownerPath));
}

/** What the documentation tools read of the settings for a project (spec 59): the cascade, and the project's own folders. */
function docsSettings(projectPath) {
  const effective = effectiveSettings(projectPath);
  const out = { [docsFolders.SETTING_KEY]: (getProjectBlob(projectPath) || {})[docsFolders.SETTING_KEY] };
  for (const key of [docsFolders.EXCLUDE_KEY, ...DOCS_LIMITS.map((l) => l.key)]) out[key] = effective[key];
  return out;
}

/** The write door for a project's blob by owner path: `persistSettingsBlob` (scrub, push), not `set-setting`. */
function persistProjectBlob(ownerPath, value) {
  persistSettingsBlob('project:' + settingsOwnerPath(ownerPath), value);
}

/**
 * A project's cross-project MCP grant (`mcpAccess`, spec 51 P3) has one writer, the grant door in `project-access.js`.
 * A project Save writes a whole blob built from `{}` and the form never carries the key, so every `project:` write the
 * renderer asks for gets the STORED grant put back over whatever it sent (none stored: the key is removed), and a Save
 * that sends its own cannot change it (P8). Not in `persistSettingsBlob`: the grant door writes through that.
 * A value that is no object is left to the ordinary write. `current` is the stored blob (read here when not given).
 * `browserAccess` (#952, the built-in browser's address lists) is the same case, in the global blob too: "Always allow" writes it
 * while a settings window may be open over an older copy. So are `sshHosts` and `sshAccess` (#954, the SSH hosts and what may use them).
 */
function reattachProjectGrant(key, value, current) {
  const owned = key === 'global' ? ['browserAccess', 'sshHosts', 'sshAccess', 'sshPath', 'sshAgent'] : typeof key === 'string' && key.startsWith('project:') ? ['mcpAccess', 'browserAccess', 'sshAccess'] : [];
  if (!owned.length) return value;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  let stored = current;
  if (stored === undefined) {
    try { stored = ctx.db.getSetting(key); } catch { stored = null; }
  }
  const out = { ...value };
  const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  for (const name of owned) {
    if (base[name] !== undefined) out[name] = base[name];
    else delete out[name];
  }
  return out;
}

// Claude's launch options used to live at the top of the settings blob (Sessions & CLI). They are
// launch options like any other backend's, so they now live where every backend's do:
// `backendDefaults.claude.<opt>` (§4a). Move them once, per settings scope, and delete the old keys —
// keeping both would recreate exactly the two-homes-one-setting trap this consolidates away.
//
// `dangerouslySkipPermissions` collapses into the permissionMode CHOICE 'dangerously-skip': the CLI
// treats them as one decision (the skip flag wins over --permission-mode), so the schema models one
// control, not two that can contradict each other.
const LEGACY_CLAUDE_LAUNCH_KEYS = [
  'permissionMode', 'dangerouslySkipPermissions', 'worktree', 'worktreeName',
  'chrome', 'addDirs', 'preLaunchCmd', 'mcpEmulation', 'afkTimeoutSec',
];

function migrateClaudeLaunchDefaults() {
  const scopes = [{ key: 'global', value: ctx.db.getSetting('global') }, ...ctx.db.listSettings('project:')];
  let moved = 0;
  for (const scope of scopes) {
    const blob = scope.value;
    if (!blob || typeof blob !== 'object') continue;
    if (blob.backendDefaults && blob.backendDefaults.claude) continue;            // already migrated
    if (!LEGACY_CLAUDE_LAUNCH_KEYS.some(k => blob[k] !== undefined)) continue;    // nothing to move

    const claude = {};
    for (const k of LEGACY_CLAUDE_LAUNCH_KEYS) {
      const v = blob[k];
      if (v === undefined || v === null) continue;
      if (k === 'dangerouslySkipPermissions') { if (v) claude.permissionMode = 'dangerously-skip'; continue; }
      if (k === 'permissionMode' && claude.permissionMode === 'dangerously-skip') continue;   // skip wins
      claude[k] = v;
    }
    const next = { ...blob, backendDefaults: { ...(blob.backendDefaults || {}), claude } };
    for (const k of LEGACY_CLAUDE_LAUNCH_KEYS) delete next[k];
    ctx.db.setSetting(scope.key, next);
    moved++;
  }
  if (moved) ctx.log.info(`[settings] moved Claude's launch options into backendDefaults.claude (${moved} scope(s))`);
}

// Cascade all settings: default → global → project; null/undefined mean
// "inherit". Single implementation for the get-effective-settings IPC, the
// shell-profile resolution and createTerminalSession (#79).
function effectiveSettings(projectPath) {
  const global = ctx.db.getSetting('global') || {};
  // Two levels, not three. A worktree resolves to the project it belongs to and reads THAT blob: it is a
  // sub-unit, and it has no settings of its own to hold. Before this it looked under its own path, found
  // nothing and fell back to global — so an agent working in a worktree ran under different rules from
  // the same project two directories up, with the shell profile, the terminal shell, the handoff and plan
  // directories and every per-backend launch default quietly reset. (NOT the log level: that one is
  // global-only and never cascaded, and saying otherwise was wrong in two docs and a commit message.)
  const owner = projectPath ? settingsOwnerPath(projectPath) : '';
  const project = owner ? (ctx.db.getSetting('project:' + owner) || {}) : {};
  const effective = { ...SETTING_DEFAULTS };
  for (const key of Object.keys(SETTING_DEFAULTS)) {
    if (global[key] !== undefined && global[key] !== null) effective[key] = global[key];
    if (project[key] !== undefined && project[key] !== null) effective[key] = project[key];
  }
  // Per-backend launch defaults (§4a) cascade **per option**, like every other setting — not as one
  // block. Taking the project's whole blob whenever it was non-empty meant a project that overrode a
  // single Codex option FROZE every backend's defaults at the moment it was saved: later changes to the
  // global defaults could never reach that project again (#149).
  //
  // A project therefore stores only the options it actually overrides.
  effective.backendDefaults = mergeBackendDefaults(global.backendDefaults, project.backendDefaults);
  // The global switches of the app's own tool groups (#970): global blob only, never a project key. A launch layers
  // them under everything else (`appToolLayer`).
  effective.appToolDefaults = global.appToolDefaults && typeof global.appToolDefaults === 'object' ? global.appToolDefaults : {};
  // What a LAUNCH of each backend reads (#761): every scope layered on its own through `launchLayer` (a driver takes
  // the fields its CLI group shares from the owner's entry), then merged per option. It cannot be derived from the
  // merged `backendDefaults` above: a project value under the driver would lose to a global value under the owner.
  // Lazy, because this function is called on many paths that never read it, and `backends.list()` probes
  // availability. Enumerable, so it still crosses IPC; a registry that cannot answer leaves it undefined and the
  // reader falls back to `backendDefaults`.
  let launchMemo;
  Object.defineProperty(effective, 'launchDefaults', {
    enumerable: true, configurable: true,
    get() {
      if (launchMemo === undefined) launchMemo = launchDefaultsOf(effective.appToolDefaults, global.backendDefaults, project.backendDefaults);
      return launchMemo;
    },
  });
  return effective;
}

/** Per backend id of the FULL registry (templates included), what a launch reads from the app's tool switches and the two scopes. */
function launchDefaultsOf(appToolDefaults, globalDefaults, projectDefaults) {
  let list;
  try { list = backends.list() || []; } catch { return undefined; }
  const byId = new Map();
  for (const b of list) if (b && b.id) byId.set(b.id, b);
  const out = {};
  for (const b of byId.values()) {
    out[b.id] = { ...appToolLayer(appToolDefaults, b, byId), ...launchLayer(globalDefaults, b, byId), ...launchLayer(projectDefaults, b, byId) };
  }
  return out;
}

/** global ⊕ project, per backend, per option. The project wins where it has a value of its own. */
function mergeBackendDefaults(globalDefaults, projectDefaults) {
  const g = globalDefaults && typeof globalDefaults === 'object' ? globalDefaults : {};
  const p = projectDefaults && typeof projectDefaults === 'object' ? projectDefaults : {};
  const out = {};
  for (const id of new Set([...Object.keys(g), ...Object.keys(p)])) {
    const gOpts = (g[id] && typeof g[id] === 'object') ? g[id] : {};
    const pOpts = (p[id] && typeof p[id] === 'object') ? p[id] : {};
    const merged = { ...gOpts };
    for (const [opt, value] of Object.entries(pOpts)) {
      if (value === undefined || value === null) continue;   // absent = "inherit this option"
      merged[opt] = value;
    }
    out[id] = merged;
  }
  return out;
}

/**
 * @param {Electron.IpcMain} ipc  passed in, not required — see the header: this module stays
 *   Electron-free so its guards can be required instead of scraped out of source text.
 */
function registerIpc(ipc) {
  ipc.handle('get-setting', (_event, key) => {
    return ctx.db.getSetting(key);
  });

  ipc.handle('set-setting', (_event, key, value) => {
    persistSettingsBlob(key, reattachProjectGrant(key, value));
    return { ok: true };
  });

  // Atomic partial update of an object-valued setting: read-merge-write happens
  // synchronously inside this single handler, so concurrent callers (tab drag,
  // sidebar resize, a second window) can't clobber each other's unrelated keys
  // the way a renderer-side read-modify-write of the whole blob does (issue #75).
  ipc.handle('merge-setting', (_event, key, partial) => {
    const cur = ctx.db.getSetting(key);
    const base = (cur && typeof cur === 'object' && !Array.isArray(cur)) ? cur : {};
    // `partial` is renderer-supplied, so it takes the same scrub set-setting does (#221). Its callers only
    // ever send sidebarWidth/tabOrder today — the point is that the channel enforces it regardless of who
    // calls it next, which is the whole reason the guard is on the main side.
    //
    // Deliberately NOT persistSettingsBlob: that also re-arms the backend watchers and posts a full
    // reconcile on the `global` key, and this handler fires on every sidebar drag and tab reorder. A
    // partial that changes `backendEnabled` would need that re-arm — no caller does, and one that starts
    // to belongs on set-setting.
    // A partial that leaves `backendDefaults` alone skips the shared-launch-default move (#761): the stored
    // blob already went through it, and this handler fires on every drag frame.
    const touchesDefaults = !!(partial && Object.prototype.hasOwnProperty.call(partial, 'backendDefaults'));
    // A project's `mcpAccess` grant is not a partial's to change either (spec 51 P8): the base's own stays.
    const sent = partial && typeof partial === 'object' ? reattachProjectGrant(key, { ...partial }, base) : partial;
    const next = scrubBlobForDisk({ ...base, ...(sent || {}) }, { moveShared: touchesDefaults });
    ctx.db.setSetting(key, next);
    // Skipping persistSettingsBlob skipped the project-list push with it (#434). Gate on the CHANGE and
    // not on the key: `displayName` is the one field of a project blob the list renders
    // (getProjectDisplayNames), and this handler fires per drag frame — a per-project tabOrder through
    // here must not cost a sidebar rebuild each time. The door decides, not its callers, so a future one
    // inherits this without knowing it exists.
    if (key.startsWith('project:') && next.displayName !== base.displayName) {
      try {
        ctx.notifyRendererProjectsChanged();
      } catch (err) {
        ctx.log.warn('[settings] projects push after project merge failed:', err?.message || err);
      }
    }
    return { ok: true };
  });

  ipc.handle('delete-setting', (_event, key) => {
    ctx.db.deleteSetting(key);
    return { ok: true };
  });

  ipc.handle('get-effective-settings', (_event, projectPath) => {
    return effectiveSettings(projectPath);
  });

  // --- IPC: settings export / import (#145) ---
  // Global blob only. What goes in the file and what may come out of it is decided in
  // settings-transfer.js; this pair owns the two things that need Electron — the native file
  // dialogs — and nothing else. The dialog parents to the window that ASKED, because these
  // buttons also render in the standalone settings pop-out.
  ipc.handle('export-settings', async (event) => {
    const parent = ctx.getParentWindow(event.sender);
    const stamp = new Date().toISOString().slice(0, 10);
    // Export and import share one remembered folder (#843): a file exported here is the one imported later.
    const result = await ctx.dialog.showSaveDialog(parent, {
      title: 'Export Settings',
      defaultPath: dialogDirs.defaultSavePath('settingsFile', `switchboard-settings-${stamp}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    dialogDirs.rememberDialogDir('settingsFile', result.filePath);
    try {
      // The project list rides along explicitly now — it is a table, not a settings key (#167).
      const payload = settingsTransfer.buildExportPayload(ctx.db.getSetting('global'), new Date().toISOString(), ctx.db.getProjectStates());
      fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf8');
      ctx.log.info(`[settings] exported ${Object.keys(payload.global).length} global key(s)`);
      return { ok: true, filePath: result.filePath, keys: Object.keys(payload.global).length };
    } catch (err) {
      ctx.log.error('[settings] export failed:', err);
      return { ok: false, error: readableError(err, 'Could not write that file.') };
    }
  });

  ipc.handle('import-settings', async (event) => {
    const parent = ctx.getParentWindow(event.sender);
    const result = await ctx.dialog.showOpenDialog(parent, {
      title: 'Import Settings',
      properties: ['openFile'],
      filters: [{ name: 'JSON', extensions: ['json'] }],
      defaultPath: dialogDirs.lastDialogDir('settingsFile'),
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    dialogDirs.rememberDialogDir('settingsFile', result.filePaths[0]);
    try {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(result.filePaths[0], 'utf8'));
      } catch {
        return { ok: false, error: 'The file is not valid JSON.' };
      }
      const check = settingsTransfer.validateImportPayload(parsed);
      if (!check.ok) return { ok: false, error: check.error };

      // Through the same door a normal save uses: secrets scrubbed, backends re-armed.
      persistSettingsBlob('global', settingsTransfer.mergeImport(ctx.db.getSetting('global'), check.global));

      // The project list (#167). A file that carries none — an older export, or a machine that never had a
      // project — leaves the list here ALONE: importing "nothing" must not mean "wipe it".
      const incoming = settingsTransfer.importProjects(parsed);
      for (const row of incoming) {
        ctx.db.setProjectState(row.projectPath, { registered: 1, hidden: row.hidden, removedAt: null });
      }

      ctx.broadcastSettingsChanged();   // main-initiated: every window re-applies, incl. the sender
      const keys = Object.keys(check.global).length;
      ctx.log.info(`[settings] imported ${keys} global key(s), ${incoming.length} project(s)`);
      if (check.dropped && check.dropped.length) {
        ctx.log.warn(`[settings] import dropped ${check.dropped.join(', ')}: these name something the app runs, so they are never taken from a file`);
      }
      return { ok: true, keys, projects: incoming.length };
    } catch (err) {
      ctx.log.error('[settings] import failed:', err);
      return { ok: false, error: readableError(err, 'Could not read that file.') };
    }
  });
}

module.exports = {
  init,
  registerIpc,
  // main.js's spawn/terminal paths and its lifecycle call these.
  effectiveSettings,
  docsSettings,
  migrateClaudeLaunchDefaults,
  migrateRetiredChoices,
  migrateSharedLaunchDefaults,
  moveSharedLaunchDefaults,
  SETTING_DEFAULTS,
  GLOBAL_ONLY_DEFAULTS,
  // The trust boundary and the cascade. Exported so the tests can REQUIRE them — they used to be
  // scraped out of main.js's source and run through `new Function`, because main.js needs Electron.
  persistSettingsBlob,
  reattachProjectGrant,
  getProjectBlob,
  persistProjectBlob,
  stripLauncherSecrets,
  stripBackendEnvSecrets,
  rewriteRetiredChoices,
  mergeBackendDefaults,
};
