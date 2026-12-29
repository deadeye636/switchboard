// backends/index.js — the backend REGISTRY + the contract every layer talks to.
//
// A "backend" is a way to start and monitor a coding session (00-architecture §1). Claude Code is
// just the default backend. Each backend is a DESCRIPTOR (static capability data: id/label/tier/
// axis/status/monogram/colour/configFields) plus a set of HOOKS (functions the app calls):
//
//   buildLaunch({ cwd, resume, sessionId, resumeRef, forkFrom, options, profile, terminalTag }) -> { command, args, env, cwd?, spawnMode }
//   discoverSessions()   -> [handle]        handle = {kind:'file', path, ...} | {kind:'db', ref}
//   parseSession(handle) -> normalised session row (the shape session-cache expects, incl. cwd)
//   watchTargets()       -> [target]        STORE-level: {kind:'dir', path} | {kind:'db', path}
//   deriveState(events)  -> busy/idle/subagent  (may be null for backends that derive state elsewhere)
//
// Discovery is DUAL-MODE and first-class from Phase 1 (00 §4): file backends yield {kind:'file'}
// handles, a db backend (Hermes, Phase 5) yields {kind:'db'} handles — the scanner/watcher iterate
// handles/targets generically, so the SQLite source plugs in with no seam change.
//
// Phase 1 registers `claude` (ready, the real adapter) plus the not-yet-built Axis-B binaries as
// `planned` dummies so the registry shape is exercised against the full set. Phases 4–6 replace the
// codex/hermes/pi dummies with real `ready` descriptors; Gemini stays planned. Axis-A providers
// (DeepSeek/GLM/OpenRouter) are NOT registered here — they are presets (data) instantiated as user
// profiles in Phase 2, which `backends.list()` will then union in (T-2.1).
'use strict';

const registry = new Map();

// Injected by main.js (T-2.1) so the registry can merge user state without importing electron:
//   getGlobalSettings() -> the global settings blob (holds backendEnabled.<id> + defaultLaunchTarget)
//   profiles            -> the profiles module (user-created Axis-A backends)
// Left un-injected (unit tests), list() simply returns the built-ins with default enabled flags.
let _getGlobalSettings = () => ({});
let _profiles = null;

function init({ getGlobalSettings, profiles } = {}) {
  if (typeof getGlobalSettings === 'function') _getGlobalSettings = getGlobalSettings;
  if (profiles) _profiles = profiles;
}

// Options that belong to SWITCHBOARD, not to any one CLI — so they are added here, once, instead of
// being copied into four descriptors and drifting.
//
// `preLaunchCmd` was Claude's, which was never a decision: it is a raw shell prefix (`nvm use 20 &&`,
// `aws-vault exec profile --`) and has nothing to do with Claude. It was gated on the claude binary
// because only Claude spawns through a SHELL — the Axis-B backends use argv mode (no shell to prefix,
// because Windows shell quoting mangles their arguments). The fix is not to make the option Claude's
// forever; it is to spawn through the shell when, and only when, someone actually sets one. main.js does
// that, and the argv path stays the default for everyone who does not.
const UNIVERSAL_FIELDS = [
  {
    id: 'preLaunchCmd',
    label: 'Pre-launch command',
    type: 'text',
    default: '',
    // Applied by main.js at the spawn site: it PREFIXES the command line, so it is not part of the argv
    // this backend's buildLaunch returns.
    appliesAt: 'spawn',
    description: 'A shell command that runs on the same line, right before the CLI, e.g. nvm use 20 &&.',
    more: 'Another example: aws-vault exec profile --. Setting one makes the session start through a shell instead of '
      + 'spawning the binary directly.',
  },
];

/** A descriptor as the app sees it: its own options, plus the ones Switchboard adds to every backend. */
function withUniversalFields(descriptor) {
  const own = Array.isArray(descriptor.configFields) ? descriptor.configFields : [];
  // A backend driven over a pipe (#568) has no shell to put a pre-launch command in front of, so the field
  // would be a control that promises a shell start and then refuses every launch that uses it.
  if (descriptor.transport) return descriptor;
  const missing = UNIVERSAL_FIELDS.filter(u => !own.some(f => f.id === u.id));
  if (!missing.length) return descriptor;
  return { ...descriptor, configFields: [...own, ...missing] };
}

// Register (or replace) a descriptor. Later phases swap a `planned` dummy for the real `ready` one.
function register(descriptor) {
  if (!descriptor || typeof descriptor.id !== 'string' || descriptor.id === '') {
    throw new Error('backend descriptor needs a non-empty string id');
  }
  registry.set(descriptor.id, withUniversalFields(descriptor));
  return descriptor;
}

// Is a backend user-activated? `backendEnabled.<id>` (global-only, §5.8). Default: only `claude` for
// built-ins; a template is enabled on creation. `planned` can never be enabled.
//
// Claude is NOT exempt (#162). It never was here — `id === 'claude'` is only the default when nothing is
// stored — but the UI pretended otherwise, and the model was not ready for the truth. It is now.
//
// A TEMPLATE follows its base backend: disabling a backend disables the templates that run on it, because
// a template runs that backend's binary and there is nothing left to launch. Deliberate and uniform: a
// DeepSeek template runs the *claude* binary, so disabling Claude stops it too.
function isEnabled(descriptor, enabledMap, seen) {
  if (descriptor.status === 'planned') return false;

  if (descriptor.isProfile) {
    const base = registry.get(descriptor.baseId || 'claude');
    // Guard against a cycle even though a template's base must be a built-in — a future change that
    // allowed a template on a template must not spin here.
    const chain = seen || new Set();
    if (base && !chain.has(base.id)) {
      chain.add(descriptor.id);
      if (!isEnabled(base, enabledMap, chain)) return false;
    }
  }

  const stored = enabledMap ? enabledMap[descriptor.id] : undefined;
  if (stored !== undefined) return !!stored;
  return descriptor.isProfile ? true : descriptor.id === 'claude';
}

// A user profile (Axis-A) IS a backend — the same shape as a built-in (10-phase-1 key decision: no
// parallel profile/backend abstractions). It has NO own launch: buildLaunch delegates to Claude and
// merely merges the profile's env bundle over it (00 §4 "Axis-A composition"). The bundle's `$VAR`
// refs are resolved at spawn by the caller (main.js), never here and never on disk.
function profileToDescriptor(p) {
  // The BASE backend this template runs on (#161). It used to be `registry.get('claude')`, always — a
  // template could not say what it ran on, and the editor never said either.
  const baseId = p.backendId || 'claude';
  const base = registry.get(baseId);

  // A template whose base is gone (unregistered, or a `planned` dummy) must not throw on launch — the
  // old code dereferenced `claude.buildLaunch` unguarded. It stays visible in Settings, says what is
  // wrong, and simply cannot be started.
  const usable = !!base && base.status === 'ready';

  return {
    id: p.id,
    label: p.name,
    tier: 1,
    // 'A' is the historical name for "runs another backend's binary". It is no longer Claude-specific:
    // the axis says the template has no store of its own, not which binary it borrows.
    axis: 'A',
    status: usable ? 'ready' : 'planned',
    isProfile: true,
    baseId,
    baseLabel: base ? base.label : baseId,
    icon: p.icon || null,
    monogram: null,           // renderer derives the glyph from icon/id
    colour: p.icon || 'default',
    // The template's own option values — the TOP layer of the cascade (default → global → project →
    // template). Only what it explicitly set; the rest falls through to the base backend's own defaults.
    templateOptions: p.options || {},
    templateEnv: p.env || {},
    caveat: usable ? base.caveat : `Its backend (${baseId}) is not available, so this template cannot start.`,
    // Same binary -> same launch options. The template's own values live in `backendDefaults.<templateId>`
    // and cascade over the base backend's (see dialogs.js `storedDefaultsFor`).
    configFields: usable ? base.configFields : [],
    PARSER_SCHEMA_VERSION: base ? base.PARSER_SCHEMA_VERSION : undefined,
    supportsFork: base ? base.supportsFork : false,
    // Page keys belong to the binary the template runs, exactly like its launch options.
    pageKeyTarget: base ? base.pageKeyTarget : 'pty',
    // So does the newline chord (#493): the composer reading it is the base's, not the template's.
    newlineKeySequence: base ? base.newlineKeySequence : null,
    // And the wheel on the alternate screen (#775): the TUI reading the reports is the base's.
    altScreenWheel: base ? base.altScreenWheel : undefined,
    supportsSubagents: base ? base.supportsSubagents === true : false,   // #230
    // …and the three hooks that flag answers for (#605). The core looks the descriptor up by the ROW's
    // backendId, which for a template session is the template — so `supportsSubagents: true` with none of
    // these declared is a descriptor claiming a capability it cannot deliver, the same pairing #603 fixed
    // one field along. Same binary, same store, same delegated child sessions.
    ...(base && typeof base.listSubagents === 'function' ? { listSubagents: base.listSubagents } : {}),
    ...(base && typeof base.subagentMeta === 'function' ? { subagentMeta: base.subagentMeta } : {}),
    ...(base && typeof base.subagentSessionId === 'function' ? { subagentSessionId: base.subagentSessionId } : {}),
    // A template runs the base's binary, so it can do exactly what the base can (#439). The matrix gives
    // it no column of its own for that reason — a column would be a copy under another name — but the
    // answers still have to be here, or anything asking a template's capabilities gets a wall of gaps.
    capabilities: base ? base.capabilities : undefined,
    transcriptAccess: base ? base.transcriptAccess : undefined,
    // …and the READER that declaration promises (#605). `transcriptAccess: 'export'` says "this store is
    // not a text file, ask `readMessages` instead", and main.js's transcript path checks for BOTH before
    // it takes that branch. Forwarding the declaration without the reader failed that check and dropped
    // through to the file branch, which for a template on agy means its `.db` read as JSONL — the comment
    // at that branch says what that produces: garbage in the viewer, and a binary blob handed to a fresh
    // agent by the handoff pre-fill. Hermes has no file at all and reached the axis-B "cannot say" reply.
    ...(base && typeof base.readMessages === 'function' ? { readMessages: base.readMessages } : {}),
    // A template's sessions are written by the base binary, into the base's store, in the base's format —
    // so the base is also the one that can move them and delete them. Without these two the project
    // manager treated every template like Hermes: the remap left its sessions behind at the old path, and
    // the Remove dialog offered no switch for them and blamed a read-only database that does not exist.
    // Absent on a base that declares neither (Hermes), which is the honest answer, not a silent no-op.
    ...(base && typeof base.rewriteProjectPath === 'function' ? { rewriteProjectPath: base.rewriteProjectPath } : {}),
    // A session whose working directory is gone (#862): the base's transcript, the base's answer.
    ...(base && base.resumeCwd ? { resumeCwd: base.resumeCwd } : {}),
    // #927: a template on Claude resumes Claude's transcripts under the same login, so it is asked the same question.
    ...(base && base.resumeAccount ? { resumeAccount: base.resumeAccount } : {}),
    // #935: the same binary asks the same start question about a template's extra directories.
    ...(base && typeof base.startupPrompt === 'function' ? { startupPrompt: base.startupPrompt } : {}),
    ...(base && typeof base.deleteSessions === 'function' ? { deleteSessions: base.deleteSessions } : {}),
    // Announcing its turns is the base's too (#603). The binding writes a per-spawn settings file and
    // appends `--settings <file>` to a launch the base composed anyway, so it works for a template for
    // exactly the reason the launch options do: same binary. Measured before the fix — a template session
    // logged no `[clear-bind]` line at all, produced no busy/ready edge, no inbox entry and no chime,
    // while the same binary under its own id did.
    //
    // It was invisible because the notice for #305 asks the same question: `liveBindingMissing` is true
    // only where `supportsLiveRebinding` is declared, and a template declared it nowhere — so it was
    // neither bound nor flagged, and the silence read as "this session is fine".
    //
    // `readTurnQueue` comes with them rather than after them. It is what holds a `Stop` that arrives
    // while a queued prompt is still waiting (#495), and it only matters once a backend reports turns at
    // all — forwarding the binding without it would announce turns for a template with a defect its base
    // no longer has.
    supportsLiveRebinding: base ? base.supportsLiveRebinding === true : false,
    ...(base && typeof base.buildLiveBinding === 'function' ? { buildLiveBinding: base.buildLiveBinding } : {}),
    ...(base && typeof base.readBindSignal === 'function' ? { readBindSignal: base.readBindSignal } : {}),
    ...(base && typeof base.releaseLiveBinding === 'function' ? { releaseLiveBinding: base.releaseLiveBinding } : {}),
    ...(base && typeof base.readTurnQueue === 'function' ? { readTurnQueue: base.readTurnQueue } : {}),
    // The document conventions offered inside the session (#569), forwarded for the same reason as the
    // binding above: a template is the SAME binary over the same store, started the same way, and the
    // conventions belong to the project rather than to which profile launched it. A template without
    // them would answer `/plan` in one tab and not in the next, with nothing on screen saying why.
    // The pair travels together — the release hook alone would leak a directory per spawn, the build
    // hook alone would never clean one up.
    providesPromptTemplates: base ? base.providesPromptTemplates === true : false,
    ...(base && typeof base.buildPromptTemplates === 'function' ? { buildPromptTemplates: base.buildPromptTemplates } : {}),
    ...(base && typeof base.releasePromptTemplates === 'function' ? { releasePromptTemplates: base.releasePromptTemplates } : {}),
    // The subagent tool (#634), the pair together for the same reason. It is off unless the options say
    // otherwise, and a template's options cascade like any other launch's, so forwarding it offers
    // nothing a template's user did not switch on.
    providesSessionResources: base ? base.providesSessionResources === true : false,
    ...(base && typeof base.buildSessionResources === 'function' ? { buildSessionResources: base.buildSessionResources } : {}),
    ...(base && typeof base.releaseSessionResources === 'function' ? { releaseSessionResources: base.releaseSessionResources } : {}),
    // …and the WRITER, where the base has one (#605). Pi is told its queue depth by push and remembers it
    // for the pull the core makes (#530), and main looks that writer up by the row's backendId. So a
    // template got the reader and not the recorder: the extension reported, nothing kept it, and
    // `readTurnQueue` then answered `null` for every turn — "cannot tell", which is the safe answer and
    // also the one that puts the session back on the #495 defect its base no longer has.
    ...(base && typeof base.noteTurnQueue === 'function' ? { noteTurnQueue: base.noteTurnQueue } : {}),
    // The rest of what the BINARY decides, each unforwarded for no reason anyone wrote down (#605):
    // the line printed while it boots, how long to wait before typing into it, why its history cannot be
    // deleted, and how its transcript entries are shaped for the viewer. Every one of them describes the
    // CLI a template is running, so answering differently from the base was the descriptor disagreeing
    // with itself — a template on Hermes had text seeded before the TUI was up, and one on Pi had its
    // entries handed to the viewer unnormalized.
    ...(base && base.startupHint ? { startupHint: base.startupHint } : {}),
    ...(base && base.seedGraceMs !== undefined ? { seedGraceMs: base.seedGraceMs } : {}),
    ...(base && base.announcesSessionReady ? { announcesSessionReady: true } : {}),
    // The first prompt on the command line (#888) is the binary's grammar, so a template running it takes it too.
    ...(base && 'initialPromptArgs' in base ? { initialPromptArgs: base.initialPromptArgs } : {}),
    ...(base && base.deleteBlockedReason ? { deleteBlockedReason: base.deleteBlockedReason } : {}),
    ...(base && typeof base.normalizeTranscriptEntries === 'function'
      ? { normalizeTranscriptEntries: base.normalizeTranscriptEntries } : {}),
    // HOW the base is driven (#568). A template on the runtime-driven Pi borrows its launch, and that
    // launch is `--mode rpc` — spawned into a PTY it would print JSON at a terminal nobody can use. So the
    // transport and the protocol half that drives it travel with the launch they belong to.
    ...(base && base.transport ? { transport: base.transport } : {}),
    ...(base && base.rpc ? { rpc: base.rpc } : {}),
    // …and the trust gate that launch needs (#655): a template runs the same CLI the same way, so it asks
    // nobody either. A gate a template could step around would not be a gate.
    ...(base && base.trustBeforeStart === true ? { trustBeforeStart: true } : {}),
    // …and its per-spawn extension, the pair together (the marker, and the approval gate a template's
    // sessions need exactly as much as the base's).
    providesRuntimeExtension: base ? base.providesRuntimeExtension === true : false,
    ...(base && typeof base.buildRuntimeExtension === 'function' ? { buildRuntimeExtension: base.buildRuntimeExtension } : {}),
    ...(base && typeof base.releaseRuntimeExtension === 'function' ? { releaseRuntimeExtension: base.releaseRuntimeExtension } : {}),
    // Per-spawn MCP injection (spec 34): a template launches the base's binary, so the base's answer is its
    // answer. The flag, the pair and the transport declaration travel together — the declaration without
    // the hook it promises would be a half.
    // The recent turns as neutral messages (#507): the transcript is the base's, so its reader is the template's.
    ...(base && typeof base.readTurnDigest === 'function' ? { readTurnDigest: base.readTurnDigest } : {}),
    // The session's flow (spec 46, O3): the transcript is the base's, so the pair is the base's, forwarded together.
    // Neither asks a list: it is called for one session's row, on demand.
    ...(base && typeof base.sessionFlow === 'function' ? { sessionFlow: base.sessionFlow } : {}),
    ...(base && typeof base.readSessionFlow === 'function' ? { readSessionFlow: base.readSessionFlow } : {}),
    // Spec 47 (#870): the transcript is the base's, so is what its parser reads of it.
    reportsChanges: base ? base.reportsChanges === true : false,
    reportsTurns: base ? base.reportsTurns === true : false,
    keepOldSearchText: base ? base.keepOldSearchText : () => '',
    // Spec 48 (#877): a template's rows are the base's, in the base's format, so the figures mean what the base's mean.
    cacheAccounting: base ? base.cacheAccounting : null,
    costSettled: base && typeof base.costSettled === 'function' ? base.costSettled : () => false,
    providesMcpInjection: base ? base.providesMcpInjection === true : false,
    ...(base && typeof base.buildMcpInjection === 'function' ? { buildMcpInjection: base.buildMcpInjection } : {}),
    ...(base && typeof base.releaseMcpInjection === 'function' ? { releaseMcpInjection: base.releaseMcpInjection } : {}),
    // #912: a template's session is the same CLI over the same store, so a message gets in the same way.
    ...(base && typeof base.messageRunningSession === 'function' ? { messageRunningSession: base.messageRunningSession } : {}),
    ...(base && Array.isArray(base.acceptsMcpTransports) ? { acceptsMcpTransports: base.acceptsMcpTransports } : {}),
    // Per-spawn MCP prune (spec 36): the same binary prunes the same way, so the flag and the hook travel together.
    providesMcpPrune: base ? base.providesMcpPrune === true : false,
    ...(base && typeof base.buildMcpPrune === 'function' ? { buildMcpPrune: base.buildMcpPrune } : {}),
    // What external MCP servers the same binary takes (spec 36); `null` is "no channel".
    externalMcpTakes: base && base.externalMcpTakes ? base.externalMcpTakes : null,
    buildLaunch(ctx) {
      if (!usable) throw new Error(`Template '${p.name}' runs on '${baseId}', which is not available.`);
      const launch = base.buildLaunch(ctx);
      // The template's env bundle wins over the base's. That is the whole point of an Axis-A template:
      // same binary, different endpoint. `$VAR` refs are resolved at spawn (main.js), never here.
      return { ...launch, env: { ...(launch.env || {}), ...(p.env || {}) } };
    },
    // A template has NO store of its own: it shares its base's entirely. The scanner skips it for
    // exactly that reason (session-cache.js), and its sessions carry the template's id as provenance
    // through the launch overlay, not through the scan.
    discoverSessions: usable ? base.discoverSessions : () => [],
    parseSession: usable ? base.parseSession : () => null,
    watchTargets: usable ? base.watchTargets : () => [],
    deriveState: base ? base.deriveState : null,
    // A template's sessions are written by the base binary in the base's format, so lineage reads exactly
    // like the base's (#193). Without forwarding this the neutral sink would skip a template's rows and a
    // forked template session would silently lose its "continued from" — the parser used to stamp it
    // regardless of backendId, so this restores that for the descriptor era.
    resolveLineage: base ? base.resolveLineage : undefined,
    // Same reason for the opening-command answer (#229): a template's rows are written by the base binary
    // in the base's format, so what counts as "opened with a command" there is the base's answer.
    openedWithCommand: base ? base.openedWithCommand : undefined,
    // The context window (#620) is the base's answer over the base's rows — with ONE difference a template
    // brings: its own env. A template that sets `ANTHROPIC_MODEL` launches its sessions on that model, so
    // its bundle is layered over whatever the caller passes, in the order the launch applies them, and its
    // `$VAR` references are resolved the way the spawn resolves them (an unset one is dropped). The base
    // layers the result over this process's environment itself.
    ...(base && typeof base.contextWindow === 'function'
      ? { contextWindow: (row, opts = {}) => base.contextWindow(row, { ...opts, env: p.env ? { ...((opts && opts.env) || {}), ...require('./env-refs').resolveEnv(p.env) } : ((opts && opts.env) || {}) }) }
      : {}),
    // …and the same without a synchronous read (the Flow tab's request path, #826), with the same env layering.
    ...(base && typeof base.contextWindowAsync === 'function'
      ? { contextWindowAsync: (row, opts = {}) => base.contextWindowAsync(row, { ...opts, env: p.env ? { ...((opts && opts.env) || {}), ...require('./env-refs').resolveEnv(p.env) } : ((opts && opts.env) || {}) }) }
      : {}),
    // The report about the window comes from the base's binary, in the base's format (#931).
    readContextReport: base ? base.readContextReport : undefined,
    // The same binary compacts at the same point (#957).
    compactionPoint: base ? base.compactionPoint : () => null,
    // A template's rows are the base's rows in the base's store, so the transcript path and the
    // per-project config/meta are the base's too (#211) — forward both, exactly like rewriteProjectPath
    // and resolveLineage. Without transcriptPathFor a template's remap/delete could not find its files.
    transcriptPathFor: base ? base.transcriptPathFor : undefined,
    // NOT projectMeta (#211): it is the base's ~/.claude.json projects table, keyed by PROJECT PATH, not by
    // backend — a template shares the base's config, it does not add a second entry. Forwarding it made a
    // Claude-based template a second "meta backend", so the Projects admin doubled Claude's Info column and
    // showed two identical Remove-config checkboxes. The base is always launchable when its template is, so
    // listBackendsWithMeta() covers the config through the base alone.
    // Plans + memory/instruction files are the base's too (#227): a template writes into the base's store
    // and works in the same project tree, so it exposes the base's plans dir and instruction files.
    plansDir: base ? base.plansDir : () => null,
    memorySources: base ? base.memorySources : () => [],
    // A template's binary IS the base's, writing into the base's store — so the CLI-home isolation is the
    // base's too (#241). Without forwarding it, a template launched from an isolated instance would write
    // into the user's real store while its base backend wrote into the demo one.
    cliHomeEnv: base && typeof base.cliHomeEnv === 'function' ? base.cliHomeEnv : () => null,
    // …and so is what that home is given before a launch (#938): a template starts in the same store.
    prepareIsolatedHome: base ? base.prepareIsolatedHome || null : null,
    probe: base && typeof base.probe === 'function' ? base.probe : undefined,
    // A template's CLI reads the base's customization directories, because it IS the base's binary
    // reading the base's home (#605). Left off, `app/skills.js` — which resolves the descriptor from the
    // SESSION's backendId — could offer a template session none of its CLI's skills, only Switchboard's
    // own, and `app/backend-resources.js` answered "not supported" for every read.
    //
    // The settings screen does NOT grow a second inventory from this: `backends-panel.js` skips the
    // resources disclosure for a profile, because the rows would be the base's own listing under another
    // name — the `projectMeta` argument from #211, one hook along. The declaration lives here so the
    // session-scoped consumer works; the duplicate is refused at the surface that would show it.
    ...(base && typeof base.listResources === 'function' ? { listResources: base.listResources } : {}),
    contextFiles: base ? base.contextFiles || null : null, // #964: the base's binary reads the base's files
    ...(base && typeof base.expandResource === 'function' ? { expandResource: base.expandResource } : {}),
    ...(base && base.resourceEditing ? { resourceEditing: base.resourceEditing } : {}),
    ...(base && base.resourceScaffolds ? { resourceScaffolds: base.resourceScaffolds } : {}),
    // And what a skill is CALLED in this CLI's prompt — the answer is the binary's, like the rest.
    ...(base && typeof base.skillInvocation === 'function' ? { skillInvocation: base.skillInvocation } : {}),
    // Which models this CLI offers is the binary's answer too (#605). `modelDiscovery` in the
    // backends-list payload is literally `typeof b.listModels === 'function'`, so leaving it off did not
    // merely fail — it reported to the Configure dialog that this backend has no model list, and a
    // template on agy or pi got a bare text field where its base gets suggestions.
    ...(base && typeof base.listModels === 'function' ? { listModels: base.listModels } : {}),
    // What the binary says about a typed option value (#925): a template's options go to the same CLI, and its
    // fields carry `notesOnValue` from the base, so the hook that answers them travels with them.
    ...(base && typeof base.optionNotes === 'function' ? { optionNotes: base.optionNotes } : {}),
    // Whether the CLI trusts a project is recorded in the BASE's own config file, keyed by path — so a
    // template asks and writes the same entry, exactly as it does for the sessions in that store (#605).
    // `projects.js` filters `launchable()`, which contains templates, so a remap carried the trust for
    // every built-in backend and silently not for a template.
    ...(base && base.projectTrust ? { projectTrust: base.projectTrust } : {}),
    // #632: a template on Pi launches Pi, so it takes over another backend's resources exactly as its base
    // does, and the same trust rule decides the project half. What a backend OFFERS (`sharedResources`) is
    // not forwarded — see NOT_INHERITED in test/template-descriptor-shape.test.js.
    ...(base && Array.isArray(base.acceptsSharedResources) ? { acceptsSharedResources: base.acceptsSharedResources } : {}),
    ...(base && typeof base.trustsProjectResources === 'function' ? { trustsProjectResources: base.trustsProjectResources } : {}),
    // #639: which accepted kind this launch declines (a source's agents while the subagent tool is off). The
    // template's options carry that switch the same way the base's do.
    ...(base && typeof base.declinesSharedResource === 'function' ? { declinesSharedResource: base.declinesSharedResource } : {}),
    // Is something OUTSIDE Switchboard already running this session (#172, #607)? The answer comes from
    // asking the BASE's CLI about its own sessions, and a template's sessions are in that same store
    // under that same CLI — so the question applies unchanged (#605). `app/live-owners.js` selects the
    // backends to poll by whether they declare `refreshLiveOwners`, so a template was not merely
    // unanswered, it was never asked: no conflict warning before a resume, and no stop button.
    ...(base && typeof base.liveOwnersCached === 'function' ? { liveOwnersCached: base.liveOwnersCached } : {}),
    ...(base && typeof base.refreshLiveOwners === 'function' ? { refreshLiveOwners: base.refreshLiveOwners } : {}),
    ...(base && typeof base.liveOwnerStopTarget === 'function' ? { liveOwnerStopTarget: base.liveOwnerStopTarget } : {}),
    liveRefFor: base ? base.liveRefFor : undefined,
    liveState: base ? base.liveState : undefined,
    matchLiveSession: base ? base.matchLiveSession : undefined,
    // A template on Hermes is Hermes: the same store, the same moves to a child row, and the same shared
    // gateway its stop must not take down (#864). Both are plain declarations of the base.
    ...(base && typeof base.followLiveSession === 'function' ? { followLiveSession: base.followLiveSession } : {}),
    ...(base && base.sharedDescendants ? { sharedDescendants: base.sharedDescendants } : {}),
    // The same binary in the same kind of terminal, so the same reports (#936).
    programStatus: base ? base.programStatus : null,
    // WHEN the record appears is a property of the STORE, and a template writes into its base's store —
    // so it answers what the base answers (#512, #527). Left off, a template's sessions were dated from
    // their spawn while the base's were dated from their first turn, which put the two back on different
    // clocks in the one place they compete for the same records.
    recordAppearsAt: base ? base.recordAppearsAt : undefined,
    sessionBucketPath: base ? base.sessionBucketPath : undefined,
  };
}

// Resolve a backend id -> descriptor. Looks through built-ins first, then user profiles, so
// `backends.get(sessionOptions.backendId)` works uniformly for both.
function get(id) {
  const builtin = registry.get(id);
  if (builtin) return builtin;
  if (_profiles) {
    const p = _profiles.get(id);
    if (p) return profileToDescriptor(p);
  }
  return null;
}

/**
 * Which backend OPENS a stored row (#568).
 *
 * A row's `backendId` says whose transcript it is, and that stays true however the session was driven: the
 * scan reconciles per backend, so the owner is the one that can find the row again. Two backends can drive
 * one binary, though — Pi in a terminal and Pi over its RPC mode — and a session the second one drove should
 * open there again. The owner's parser records how it was driven (`row.transport`); a backend that declares
 * `transcriptsOf: <owner>` and the same `transport` claims such a row.
 *
 * Only a backend that could LAUNCH claims it. Switched off, the row goes back to its owner, which runs the
 * same binary over the same transcript — the session opens in a terminal instead of not opening at all.
 * Cheap on purpose: `projects-view.js` asks once per row, and only a row that carries a transport or a stored
 * choice gets past the first lines.
 *
 * **A stored choice wins (#670).** The user can pick, per session, which of the pair opens it: the owner
 * ("Terminal") or a driver of the owner ("GUI"). `storedChoice` is that pick (`session_meta.opener`). It is
 * accepted when it names the owner itself, or a LAUNCHABLE built-in driver whose `transcriptsOf` is the
 * owner — without the transport match the marker branch needs, because choosing a view is exactly what
 * the marker cannot express. Anything else (a driver switched off or not installed, an id that is neither
 * owner nor driver) falls through to the marker routing below, and the stored value is left alone by the
 * caller: it takes effect again once its backend is back. A stored "Terminal" with the owner switched off
 * falls through too, and the marker then decides as it would for a row nobody chose for.
 *
 * `launchable` is the set of ids that may launch right now — ready AND enabled AND `available !== false` —
 * resolved ONCE per build by the caller (`launchableIds()`), because this runs per row. Left out, it is
 * resolved here from the enable switches alone (ready AND enabled, no probe), which is what this function
 * asked before #670 and what a caller that never resolves availability still gets.
 *
 * **Templates are never owner or driver here.** A template row's owner is the template's own id, a
 * template does not inherit `transcriptsOf` (`test/template-descriptor-shape.test.js`), and only built-ins
 * are walked — so a template row answers its own id, whatever is stored for it. Deliberate, not a gap.
 */
function openerFor(row, storedChoice, launchable) {
  const owner = row && row.backendId;
  if (!owner) return owner || null;
  const transport = row.transport;
  if (!transport && !storedChoice) return owner;
  const canLaunch = launchable && typeof launchable.has === 'function'
    ? (b) => launchable.has(b.id)
    : (() => {
      const enabledMap = (_getGlobalSettings() || {}).backendEnabled || {};
      return (b) => b.status === 'ready' && isEnabled(b, enabledMap);
    })();
  if (storedChoice) {
    if (storedChoice === owner) {
      const own = registry.get(owner);
      if (!own || canLaunch(own)) return owner;
    } else {
      const driver = registry.get(storedChoice);
      if (driver && driver.transcriptsOf === owner && canLaunch(driver)) return driver.id;
    }
  }
  if (!transport) return owner;
  for (const b of registry.values()) {
    if (b.transcriptsOf === owner && b.transport === transport && canLaunch(b)) {
      return b.id;
    }
  }
  return owner;
}

/**
 * The ids that may launch right now in the sense #670 uses throughout: ready AND enabled AND not known to
 * be missing (`available !== false`). One `list()`, so a caller that asks per row resolves it once per
 * build and hands the Set to `openerFor` / `isOpenerFor`.
 */
function launchableIds() {
  const out = new Set();
  for (const b of list()) {
    if (b.status === 'ready' && b.enabled && b.available !== false) out.add(b.id);
  }
  return out;
}

/**
 * May `candidate` open a row owned by `owner` as an explicit choice (#670)? The owner itself, or a
 * launchable built-in driver of it. The spawn path asks this before it accepts a requested view; a refusal
 * there is a sentence, never a silent fallback. The owner is accepted whether or not it launches — the
 * spawn's own gate refuses a disabled one with its usual reason.
 */
function isOpenerFor(owner, candidate, launchable) {
  if (!owner || !candidate) return false;
  if (candidate === owner) return true;
  const d = registry.get(candidate);
  if (!d || d.transcriptsOf !== owner) return false;
  const set = launchable && typeof launchable.has === 'function' ? launchable : launchableIds();
  return set.has(d.id);
}

/**
 * Which descriptor can answer questions about a session's RECORD in the store — `liveRefFor` above all
 * (#568). Normally the backend itself. A backend that only drives another's binary (`transcriptsOf`) keeps
 * no record of its own, so the owner answers: whether Pi has written a session yet is Pi's store's answer
 * however the session was driven. Without this the fork and resume guards simply did not run for it.
 */
function recordOwnerOf(b) {
  if (!b) return null;
  if (typeof b.liveRefFor === 'function' || !b.transcriptsOf) return b;
  return registry.get(b.transcriptsOf) || b;
}

/**
 * Whose ROW is a session of this backend (#658)? The backend itself, unless it only drives another's
 * binary (`transcriptsOf`) — then the owner's, however the session was driven. Asked with the id a launch
 * recorded, so a stored row names the backend whose scan can find it again, and `openerFor` decides the
 * driver from the row's `transport`.
 *
 * Not `recordOwnerOf`: that one answers who keeps the RECORD for the fork and resume guards, and answers
 * the driver itself as soon as it declares `liveRefFor`. A template keeps its own id — it does not declare
 * `transcriptsOf`, and its sessions are its own.
 */
function rowOwnerOf(id) {
  if (!id) return null;
  // Asked on the stamp path of every Claude row: a registry that cannot answer (a profiles store that
  // throws) keeps the id it was given, which is what the stamp did before this existed.
  let b = null;
  try { b = get(id); } catch { return id; }
  return b && b.transcriptsOf ? b.transcriptsOf : id;
}

/**
 * Which CLI's own config a backend answers with — its trust file above all (#655). A driver answers with its
 * owner's (`transcriptsOf`), a template with its base's, and a template on a driver with the driver's owner:
 * pi-native and a template on it both read Pi's `trust.json`. Everything else answers with its own. The id,
 * for `oneAskerPerCli`'s dedupe; `cliOwnerOf` below gives the descriptor, whose label is what a question
 * about that answer must name.
 */
function cliOwnerIdOf(b) {
  if (!b) return null;
  if (b.transcriptsOf) return b.transcriptsOf;
  if (b.isProfile) return rowOwnerOf(b.baseId || b.id);
  return b.id;
}

function cliOwnerOf(b) {
  const id = cliOwnerIdOf(b);
  if (!id || !b || id === b.id) return b || null;
  let owner = null;
  try { owner = get(id); } catch { owner = null; }
  return owner || b;
}

/**
 * Which backends' STORES are read — scanned and watched — right now (#658, owner decision E12 on #653).
 *
 * A backend's own switch, and also the switch of any backend that drives its binary: a driver keeps no
 * store of its own, so with its owner switched off nothing would ever pick up a session the driver writes,
 * and it would never reach the sidebar. Answers the owner ids. Only a launchable backend counts, so a
 * driver switched off reads nothing, and a store nobody can launch against is left alone as before.
 */
function storesRead() {
  const ids = new Set();
  for (const b of launchable()) ids.add(b.transcriptsOf || b.id);
  return ids;
}

/**
 * Which backends' subscription USAGE is read right now (#885): the descriptors that declare `usage.fetch`
 * and whose own switch is on, or that have a launchable driver (`transcriptsOf`), the way `storesRead()`
 * treats the store. One reading per CLI and it stays the OWNER's (its id, its label), so claude-native over
 * a switched-off Claude shows the subscription once, under Claude. A driver declares no `usage` of its own,
 * and a template never counts: it does not inherit `usage` (it may sit on its own endpoint or key).
 * Returns descriptors from `list()`, so each carries its merged `enabled`.
 */
function usageReaders() {
  const all = list();
  const driven = new Set();
  for (const b of all) {
    if (b.transcriptsOf && b.status === 'ready' && b.enabled) driven.add(b.transcriptsOf);
  }
  return all.filter(b => !b.isProfile && b.usage && typeof b.usage.fetch === 'function'
    && (b.enabled || driven.has(b.id)));
}

function storeIsRead(id) {
  return storesRead().has(id);
}

/**
 * Is a program with this command line a server that all sessions of a CLI share (#986)? Every built-in backend is asked, whichever one's session
 * has started it: an agent of one CLI may well run another. A template is its base's CLI.
 */
function isSharedHelper(commandLine) {
  return [...registry.values()].some((b) => typeof b.isSharedHelper === 'function' && b.isSharedHelper(commandLine));
}

function has(id) {
  return get(id) != null;
}

// The single unified list every UI layer reads: built-ins ∪ user profiles, each carrying its merged
// `enabled` flag. Only `ready && enabled` entries may appear in launch surfaces / be scanned (§5.8);
// the callers apply that filter, this returns the full set (Settings needs the disabled/planned rows).
// Is the backend's binary actually there? A descriptor may declare a `probe()`; the answer rides on
// every list() so Settings can say "not installed" instead of letting the user enable a backend whose
// launch then dies with a raw shell error. Availability is NOT part of the §5.8 launch gate (a probe is
// a heuristic — a false negative must never make a working backend unusable); the spawn path checks it
// and refuses there, with the probe's own reason.
// Cached briefly: list() is on the scan path, and a probe walks PATH.
//
// And refreshed OFF the caller's path once it has an answer (#722). A probe walks every PATH directory for
// every extension, which measured 45-95 ms per backend on a machine with 93 PATH entries — several hundred
// ms for the roster, and over a second under load. With a 15 s lifetime every caller that came less often
// than that paid the whole walk synchronously: the live-owners poll (45 s) held the main thread for 0.5-1.35 s
// on each tick, and `get-usage` the same. A stale answer is now returned at once and renewed in a task of its
// own per backend, so the walk is spread out rather than blocking whoever asked. Only the very first answer
// for a backend is taken synchronously — there is nothing to return before it.
//
// And ONE renewal per turn of the loop (#750). A `setTimeout(..., 0)` per backend was not spread out at all:
// the roster goes stale together, the timers expire together, and Node runs every expired timer in one timers
// phase before it looks at I/O again — the whole roster back to back, measured at 1.1-1.6 s, and a Claude Code
// hook waiting on 127.0.0.1 gave up after its 1 s. The renewals are a queue now, and the next one is taken
// with `setImmediate` only after the last has finished, so the loop polls I/O between any two of them.
const PROBE_TTL_MS = 15000;
const _probeCache = new Map();   // id -> { at, result }
const _probeRefreshing = new Set();
const _probeQueue = [];
let _probeDraining = false;
const { measured } = require('../perf');
const { forgetPathIndex } = require('./file-store');

function runProbe(b) {
  try {
    const p = b.probe();
    return (p && p.ok === false)
      ? { available: false, unavailableReason: p.reason || null }
      : { available: true, unavailableReason: null };
  } catch (err) {
    return { available: false, unavailableReason: err?.message || String(err) };
  }
}

function refreshProbeLater(b) {
  if (_probeRefreshing.has(b.id)) return;
  _probeRefreshing.add(b.id);
  _probeQueue.push(b);
  if (!_probeDraining) {
    _probeDraining = true;
    renewNextProbe();
  }
}

function renewNextProbe() {
  const b = _probeQueue.shift();
  if (!b) { _probeDraining = false; return; }
  // Not `unref`'d: an unreferenced immediate does not keep the poll phase from blocking, so the chain would
  // wait for the next unrelated I/O. It runs on the next turn either way and holds nothing open after that.
  // The chain is continued OUTSIDE the measured wrapper, so nothing the measurement does can stop it.
  const renew = measured(`backends:probe:${b.id}`, () => {
    _probeCache.set(b.id, { at: Date.now(), result: runProbe(b) });
  });
  setImmediate(() => {
    try {
      renew();
    } finally {
      // After the answer is stored: a probe that asks list() itself must not queue its own renewal again.
      _probeRefreshing.delete(b.id);
      renewNextProbe();
    }
  });
}

/** Drop the shared PATH listing before a launch acts on a probe (#750) — see `forgetPathIndex`. */
function forgetPathListing() {
  forgetPathIndex();
}

function availability(b) {
  if (typeof b.probe !== 'function') return { available: true, unavailableReason: null };
  const hit = _probeCache.get(b.id);
  if (!hit) {
    const result = runProbe(b);
    _probeCache.set(b.id, { at: Date.now(), result });
    return result;
  }
  if (Date.now() - hit.at >= PROBE_TTL_MS) refreshProbeLater(b);
  return hit.result;
}

function list() {
  const g = _getGlobalSettings() || {};
  const enabledMap = g.backendEnabled || {};
  const out = [];
  for (const b of registry.values()) {
    out.push({ ...b, enabled: isEnabled(b, enabledMap), ...availability(b) });
  }
  if (_profiles) {
    for (const p of _profiles.list()) {
      const d = profileToDescriptor(p);
      out.push({ ...d, enabled: isEnabled(d, enabledMap), ...availability(d) });
    }
  }
  return out;
}

// May this backend be spawned/scanned at all? The §5.8 gate: `ready` (built) AND `enabled` (activated
// by the user). A `planned` binary or a disabled backend must never spawn and never have its roots
// scanned. Note: disable ≠ erase — a disabled backend's ALREADY-CACHED sessions stay visible; only
// launching and re-scanning stop.
function isLaunchable(id) {
  const d = list().find(b => b.id === id);
  return !!(d && d.status === 'ready' && d.enabled);
}

// Every backend that may currently be spawned or scanned.
function launchable() {
  return list().filter(b => b.status === 'ready' && b.enabled);
}

/**
 * One asker per underlying CLI (#605).
 *
 * A consumer whose question is answered by the BINARY — "is a process of yours holding this session?",
 * "does your config file trust this project?" — must not ask a template and its base separately. They run
 * one binary against one store and one config file, so they return the SAME answer: asking both spawns
 * the same probe twice, moves the same trust entry twice, and renders the same row twice. That is the
 * #211 failure ("a template became a second meta backend and doubled Claude's Info column") reproduced
 * one hook along, and it is what happened when the capabilities themselves were forwarded.
 *
 * So the capability travels — a template CAN answer, which is what makes the session-scoped readers work
 * — and the refusal sits at the surface that would show the duplicate. This is that refusal, once, rather
 * than an `isProfile` test written out at each call site.
 *
 * A built-in always wins where it is present. A TEMPLATE stands in for a base that is not in the list —
 * a base can be switched off while a template on it stays on (#162), and then the template is the only
 * entry that can still answer for that CLI. Filtering profiles outright would lose that case silently.
 *
 * A backend that DRIVES another's binary (`transcriptsOf`, #568) is the same case one relation along
 * (#655): pi-native forwards Pi's trust, so Pi and pi-native answered the same trust file twice and the
 * Projects manager drew two chips for one answer. It stands in for its owner the way a template stands in
 * for its base — dropped while the owner is listed, the one entry for that CLI while the owner is off.
 */
function oneAskerPerCli(list) {
  const out = [];
  const answeredFor = new Set();
  const standsIn = (b) => b.isProfile || !!b.transcriptsOf;
  for (const b of list || []) {
    if (!b || standsIn(b) || answeredFor.has(b.id)) continue;
    answeredFor.add(b.id);
    out.push(b);
  }
  // Second pass, so a built-in wins whatever order the caller's list happens to be in.
  for (const b of list || []) {
    if (!b || !standsIn(b)) continue;
    const owner = cliOwnerIdOf(b);
    if (answeredFor.has(owner)) continue;
    answeredFor.add(owner);
    out.push(b);
  }
  return out;
}

// The one backend/profile a plain new-session action launches (00 §4). Falls back to `claude` when
// unset or when the stored target no longer exists / isn't launchable.
// The target a plain "new session" launches. It must be one that can ACTUALLY launch (#162): this used
// to fall back to a hardcoded 'claude' even when Claude was disabled, handing every caller a target the
// spawn gate would then refuse. With Claude disableable, that fallback is a dead end, not a safety net.
//
// Order: the user's stored choice, then Claude (still the default backend when it is available), then
// whatever else is launchable — a Codex-only user has a working default without ever setting one. If
// NOTHING is launchable, return null and let the caller say so; inventing a target here would only move
// the error somewhere less explainable.
function getDefaultLaunchTarget() {
  const g = _getGlobalSettings() || {};
  const all = list();
  const launchable = (id) => {
    const d = all.find(b => b.id === id);
    return !!(d && d.status === 'ready' && d.enabled);
  };

  const id = g.defaultLaunchTarget;
  if (typeof id === 'string' && id && launchable(id)) return id;

  // The stored target belongs to a CLI whose mode was switched off (D6, D18): follow it to the
  // CLI's other enabled mode before any fallback that knows nothing about the pairing.
  if (typeof id === 'string' && id) {
    const modes = require('../shared/backend-modes');
    const group = modes.cliGroups(all).find(g => g.ids.includes(id));
    if (group) {
      const enabled = {};
      for (const b of all) if (b.status === 'ready' && b.enabled) enabled[b.id] = true;
      const twin = modes.targetAfterModeChange(id, group, enabled);
      if (twin !== id && launchable(twin)) return twin;
    }
  }

  if (launchable('claude')) return 'claude';

  const first = all.find(b => b.status === 'ready' && b.enabled);
  return first ? first.id : null;
}

// The core terminal env shared by every backend spawn (00 §4 spawn pseudo:
// ptyEnv = {...cleanPtyEnv, ...backendCoreEnv(port), ...resolveEnv(launch.env)}). Mirrors the
// existing Claude injectors (main.js:3110-3117): iTerm identity (so Claude emits OSC 9) + the MCP
// IDE-bridge port when one was started for this session.
function backendCoreEnv({ mcpPort } = {}) {
  const env = {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'iTerm.app',
    TERM_PROGRAM_VERSION: '3.6.6',
    FORCE_COLOR: '3',
    ITERM_SESSION_ID: '1',
    // A GUI app started from this session's shell must not write into this session's terminal (#478).
    //
    // An Electron app launched with no stdio of its own — `Start-Process` on a GUI executable — calls
    // AttachConsole(ATTACH_PARENT_PROCESS) and reopens stdout on CONOUT$. That console is the ConPTY of
    // the terminal that started it, so two processes then write one stream: the CLI repainting its TUI,
    // and a stranger emitting log lines with absolute cursor moves among them. The TUI loses. Measured
    // in a terminal doing nothing but starting such an app: 23089 bytes of foreign output in 40 s.
    //
    // It sits HERE, in the env every backend spawn shares, and not in the base env every PTY gets,
    // because the two cases want opposite things. A backend session renders a TUI and shows no console
    // output of its own, so suppressing the attach costs nothing. A plain terminal is the user's own
    // shell, where `npm start` or `electron .` in the FOREGROUND is a thing people type and the console
    // output is the point — and it is lost with this set, measured: a probe app printed both its lines
    // without the variable and neither with it.
    //
    // There is NO way for a backend to opt out of this today, and saying so is the point: Electron reads
    // presence, NOT value — an empty string counts as set and still suppresses, measured — so a merge
    // cannot undo this key, only a deletion can. A descriptor that needs the attach back therefore needs
    // a hook that makes this line skip, which is a change here rather than an env of its own.
    // Nothing has needed it: a backend session renders a TUI, and console output in that PTY IS the
    // corruption. The plain terminal, where such output is wanted, never gets this env at all.
    ELECTRON_NO_ATTACH_CONSOLE: '1',
  };
  if (mcpPort != null) env.CLAUDE_CODE_SSE_PORT = String(mcpPort);
  return env;
}

// --- planned Axis-B dummy factory (00 §5.8): a "Coming soon" backend, never spawned/scanned. A guard
// (T-3.6) blocks `planned` (or disabled) ids from the spawn + scan paths. Kept — and exported — because
// the app's shape must survive an unbuilt backend, and the tests exercise that guard against one. No
// built-in is planned any more: agy (Google's Antigravity CLI) became a real `ready` descriptor in #192
// (backends/agy), so the seed registers it like every other binary.
function plannedDummy({ id, label, monogram, colour }) {
  return {
    id, label, tier: 1, axis: 'B', status: 'planned', monogram, colour,
    configFields: [],
    buildLaunch() { throw new Error(`backend '${id}' is planned (not built yet) — cannot launch`); },
    discoverSessions() { return []; },
    parseSession() { return null; },
    watchTargets() { return []; },
    deriveState: null, // uniform with claude.js: null = "state derived elsewhere / not applicable"
    transcriptPathFor: (row) => (row && row.filePath) || null, // #211: uniform hook, even for a stub
    plansDir: () => null,        // #227
    memorySources: () => [],     // #227
    contextFiles: null,          // #964
    supportsSubagents: false,    // #230
  };
}

// --- test hook: wipe + re-seed the registry deterministically.
function _resetForTests() {
  registry.clear();
  // A renewal queued by one test must not run into the next one's registry.
  _probeCache.clear();
  _probeRefreshing.clear();
  _probeQueue.length = 0;
}

// Seed the default registry: the real adapters (Claude default + Codex, Phase 4) + the planned dummies.
// A `ready` backend still needs the user to ENABLE it (§5.8) — only `claude` is on out of the box.
function _seedDefaults() {
  registry.clear();
  register(require('./claude'));
  register(require('./codex'));
  // Antigravity (agy) is the next Axis-B binary and Codex' closest sibling, so it sits right under Codex
  // in the Settings > Backends list (which renders built-ins in registration order). A real `ready`
  // file-mode descriptor whose transcript happens to be a SQLite DB (#192, backends/agy).
  register(require('./agy'));
  register(require('./hermes'));   // Phase 5 — the first non-file (SQLite) backend
  register(require('./pi'));       // Phase 6 — file mode again, the payoff of the abstraction
  // #568 — the same binary over its RPC mode. After `pi` on purpose: it forwards that descriptor's store
  // and format answers, and it sits beside it in Settings > Backends.
  register(require('./pi-native'));
  // #653 — Claude over its stream-json pipe. Last, like pi-native: it forwards `claude`'s store and format
  // answers, and appending keeps every existing row where it was in Settings > Backends.
  register(require('./claude-native'));
  // #734 — Codex over its app-server protocol. Last, for the reasons the two above it give.
  register(require('./codex-native'));
}

_seedDefaults();

/**
 * The backend's declared integrations as this instance shows them. A field marked `isolatedOnly` (#938) means something
 * only where the CLI runs on a home of its own, so a normal instance does not get it. Null when nothing is left.
 */
function integrationsOf(b) {
  const spec = b && b.integrations;
  if (!spec) return null;
  const isolated = typeof b.cliHomeEnv === 'function' && b.cliHomeEnv() !== null;
  const fields = (spec.fields || []).filter(f => isolated || !f.isolatedOnly);
  return fields.length ? { ...spec, fields } : null;
}

module.exports = {
  init, register, get, has, list, isSharedHelper, backendCoreEnv, integrationsOf,
  getDefaultLaunchTarget, forgetPathListing, isEnabled, isLaunchable, launchable, launchableIds, isOpenerFor, oneAskerPerCli, openerFor, recordOwnerOf, rowOwnerOf, cliOwnerOf, storesRead, usageReaders, storeIsRead, profileToDescriptor,
  _resetForTests, _seedDefaults, plannedDummy,
};
