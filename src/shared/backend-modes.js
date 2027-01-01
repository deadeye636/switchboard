// --- CLI groups, mode choices and shared launch defaults (#761) ---
//
// The ONE answer to "which backends are the same CLI driven in different ways" (Claude and the GUI that
// drives it over a pipe, Pi and its GUI), "which mode choices does a CLI offer", "which launch fields are
// stored once under the owner", "what does a launch read", "where does the default launch target go
// when the mode changes" and "which mode does the New Session picker row start". It is meant to be read by the launch-option readers in main and the renderer, the
// Backends panel, the welcome tour and the default-target fallback, so none of them derives a group of its
// own (#761 wires them step by step; this file names no caller). `cliOwnerOf` in `src/backends/index.js` answers the same owner for every
// descriptor; `test/backend-modes.test.js` compares the two.
//
// Everything is derived from descriptors handed in as arguments: an owner is a backend with no
// `transcriptsOf`, a driver names its owner in `transcriptsOf` and declares its mode word in `modeLabel`.
// No backend id is named here. A third mode is one more driver descriptor, nothing in this file.
//
// Pure data work: no fs, no DOM, no settings access. Written for both processes: require()d in
// node (`module.exports`), and in a classic <script> it adds ONE global, `backendModes`, carrying the
// exported functions. The helpers stay inside the function so they do not join the renderer's shared scope.

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.backendModes = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const OWNER_MODE_LABEL = 'Terminal';
  // Joins the ids of one choice into its value. Opaque to callers: they hand it back, never take it apart.
  const TOKEN_SEP = '|';

  // What leaves the machine, and what is not a barrier. Read by the global page below and by every backend's own text
  // (`src/backends/app-tool-texts.js`), so a warning is worded once.
  const APP_TOOL_CONSENT = Object.freeze({
    discoveryWhat: 'The tools list this project\'s sessions, search them by text, read the last turns of one or the turns around a hit, and list and read its handoff packets.',
    discoveryReach: 'What an agent reads there may come from sessions of ANY backend in the same project, so ',
    otherVendor: 'The prompt and any file of this project that the other agent reads go to that backend\'s vendor, and the run uses that backend\'s account and quota.',
    taskNotSandbox: 'The worktree and the questions are what Switchboard asks of that CLI, not a sandbox: its own allow rules can let an edit or a command through without a question, and a path outside the worktree is not blocked.',
  });

  // The launch toggles that offer a tool group of the app's OWN MCP server (#970), by field id. They are the app's,
  // not a CLI's, so they have one global switch each below every backend's own setting. The words fit every backend:
  // `description` is the line, `more` what the "?" opens.
  // `test/app-tool-groups.test.js` compares this list with what a launch gates on and what the descriptors declare.
  const APP_TOOL_GROUPS = Object.freeze([
    { id: 'diffTool', label: 'Diff tool', description: 'Lets the agent show you a proposed change to accept or reject.',
      more: 'Switchboard never edits your files: an accepted change is applied by the agent\'s own tool. When you take longer than about 45 seconds the agent goes on without your decision and asks for it later. Where Switchboard can reach the running session, it then sends the agent a short message, which starts a turn and costs tokens. A diff left open for 10 minutes counts as not decided.' },
    { id: 'discoveryTools', label: 'Session discovery tools', description: 'Read-only tools to list, search and read a project\'s sessions and handoff packets, from any backend.',
      more: `${APP_TOOL_CONSENT.discoveryWhat} ${APP_TOOL_CONSENT.discoveryReach}a conversation of one vendor can reach another vendor's model.` },
    { id: 'reviewTools', label: 'Review tools', description: 'Lets the agent ask another backend\'s agent for a read-only review, on that backend\'s account.',
      more: `The tools are startReview, reviewResult and cancelReview. ${APP_TOOL_CONSENT.otherVendor} The other agent runs read-only, one review at a time, for at most 10 minutes. Read-only is that CLI's own mode, not always a sandbox. Where it is a sandbox, a command your own rules in that CLI always allow, and a tool of an MCP server that says it only reads, still run outside it and can change files. On Windows such a sandbox has to be set up, or the reviewer can hardly read anything.` },
    { id: 'taskTools', label: 'Task tools', description: 'Lets the agent hand a file-changing task to another backend\'s agent, on that backend\'s account.',
      more: `The tools are startTask, taskResult and cancelTask. The other agent works in a git worktree on a branch of its own, and each question it asks waits for you. ${APP_TOOL_CONSENT.otherVendor} Nothing is merged into the project. ${APP_TOOL_CONSENT.taskNotSandbox} It starts only in a project the target backend already trusts. One task at a time, for at most 30 minutes.` },
    { id: 'browserTools', label: 'Browser tools', description: 'Gives the agent a browser inside Switchboard that you can watch.',
      more: 'The agent can open web pages, read them, click, type, take pictures, read the console and the network list, and run JavaScript in the page. A globe button in the session\'s toolbar shows that a browser is open and shows the page. Local addresses open at once. For any other address Switchboard asks you first: once, always or not at all. What a page says goes to the agent and with it to the agent\'s vendor, and a page can contain text that tries to steer the agent. A page you allowed can contact other addresses itself. Sign-ins are kept for this project, apart from your own browser. This is not a barrier for an agent that has a shell: it can reach the network without this browser.' },
    { id: 'sshTools', label: 'SSH tools', description: 'Lets the agent use the SSH hosts you set up for the project.',
      more: 'The agent sees the hosts by name, runs commands there and copies files. It never sees an address, a user name or a key. You set the hosts up under SSH hosts in the settings. The first use of a host in a project asks you: once, always or not at all; a host marked as production asks before every command and every copy. What a host answers goes to the agent and with it to the agent\'s vendor. Your keys stay in your password manager or in their files. This does not stop an agent that has a shell from calling ssh itself, and an unlocked password manager answers it.' },
    { id: 'contextTools', label: 'Context tools', description: 'Lets the agent see its context and your usage limits, and ask for a compaction.',
      more: 'The tools are contextStatus, requestCompaction and usageLimits. The first answers the figures the session sidebar shows: used tokens, window, percent, where the CLI compacts by itself, and how old the figures are. The second asks Switchboard to compact this session after the running turn, and the agent can leave itself a prompt that is sent afterwards. It works only in a session driven over a pipe (GUI), and only when "Compaction requested by the agent" in the settings, under Session idle maintenance, is not off. The third answers how much of the usage limits is used and left and when they reset, so that the agent can pause in time: the figures of the status bar, for the backend of the session and for your other enabled backends. It makes no request of its own, and account names and amounts of money are not in the answer. A backend gets only the tools it can answer. The first two reach only the session that calls them.' },
    { id: 'docsTools', label: 'Documentation tools', description: 'Lets the agent search and read this project\'s documentation by section.',
      more: 'The tools are searchDocs, readDocSection and docOutline. They only read, and only Markdown and reStructuredText files of the folder the session is started in; files that git ignores are left out, except in folders the project\'s settings name. Nothing is stored on disk and no model is asked. What they return goes to the agent and with it to the agent\'s vendor.' },
  ].map(Object.freeze));

  function byIdOf(backendsById) {
    if (backendsById && typeof backendsById.get === 'function') return id => backendsById.get(id) || null;
    return id => (backendsById && Object.prototype.hasOwnProperty.call(backendsById, id) ? backendsById[id] : null);
  }

  function isSet(v) {
    return v !== undefined && v !== null;
  }

  function fieldsOf(b) {
    return b && Array.isArray(b.configFields) ? b.configFields : [];
  }

  function modeOf(b) {
    const label = b.transcriptsOf ? (b.modeLabel || b.label || b.id) : OWNER_MODE_LABEL;
    return { id: b.id, label, kind: b.transcriptsOf ? 'driver' : 'terminal' };
  }

  /**
   * The CLI groups of a backend list: ready, non-template backends only. An owner (no `transcriptsOf`) heads a
   * group, the drivers that name it follow in list order; a driver whose owner is absent or not ready stands
   * alone, as does everything with no twin.
   *
   * @param {Array<object>} backends descriptors, as `backends.list()` returns them
   * @returns {Array<{ owner: object, drivers: object[], modes: {id:string,label:string,kind:string}[], ids: string[] }>}
   */
  function cliGroups(backends) {
    const ready = (Array.isArray(backends) ? backends : []).filter(b => b && b.status === 'ready' && !b.isProfile);
    const ownerIds = new Set(ready.filter(b => !b.transcriptsOf).map(b => b.id));
    const groups = [];
    const byOwner = new Map();
    for (const b of ready) {
      if (b.transcriptsOf && ownerIds.has(b.transcriptsOf)) continue;
      const g = { owner: b, drivers: [], modes: [modeOf(b)], ids: [b.id] };
      groups.push(g);
      byOwner.set(b.id, g);
    }
    for (const b of ready) {
      const g = b.transcriptsOf && byOwner.get(b.transcriptsOf);
      if (!g) continue;
      g.drivers.push(b);
      g.modes.push(modeOf(b));
      g.ids.push(b.id);
    }
    return groups;
  }

  function singleChoice(mode) {
    return { value: mode.id, label: mode.label, ids: [mode.id] };
  }

  /**
   * The mode choices: each single mode, then one entry for all of them ("Both" for two modes, "All" from
   * three). A group with a single mode has no choice to offer, so no entries.
   *
   * @returns {{ value: string, label: string, ids: string[] }[]}
   */
  function modeChoices(group) {
    const modes = group && group.modes ? group.modes : [];
    if (modes.length < 2) return [];
    const all = { value: modes.map(m => m.id).join(TOKEN_SEP), label: modes.length === 2 ? 'Both' : 'All', ids: modes.map(m => m.id) };
    return [...modes.map(singleChoice), all];
  }

  /**
   * The entry that matches the enabled set; a synthetic read-only one (`readOnly: true`, label such as
   * "Terminal + GUI") for a subset the choices cannot represent; `null` for none enabled.
   */
  function choiceFor(group, enabledMap) {
    const modes = group && group.modes ? group.modes : [];
    const on = modes.filter(m => enabledMap && enabledMap[m.id] === true);
    if (!on.length) return null;
    if (modes.length < 2) return singleChoice(modes[0]);
    const found = modeChoices(group).find(c => c.ids.length === on.length && c.ids.every(id => on.some(m => m.id === id)));
    if (found) return found;
    return { value: on.map(m => m.id).join(TOKEN_SEP), label: on.map(m => m.label).join(' + '), ids: on.map(m => m.id), readOnly: true };
  }

  /**
   * The `backendEnabled` values a choice stands for, one boolean per id of the group. An unknown value, and
   * the empty one, switch every id off.
   *
   * @returns {Object<string, boolean>}
   */
  function enabledForChoice(group, value) {
    const ids = group && group.ids ? group.ids : [];
    const choice = modeChoices(group).find(c => c.value === value) || (value && ids.length === 1 && ids[0] === value ? singleChoice(group.modes[0]) : null);
    const out = {};
    for (const id of ids) out[id] = !!choice && choice.ids.includes(id);
    return out;
  }

  function choiceValues(f) {
    if (!Array.isArray(f.choices)) return null;
    return f.choices.map(c => (c && typeof c === 'object' ? c.value : c)).map(String).sort();
  }

  function sameField(a, b) {
    if (a.type !== b.type) return false;
    if (JSON.stringify(a.default === undefined ? null : a.default) !== JSON.stringify(b.default === undefined ? null : b.default)) return false;
    if (a.choicesFrom !== b.choicesFrom) return false;
    return JSON.stringify(choiceValues(a)) === JSON.stringify(choiceValues(b));
  }

  /**
   * The field ids two descriptors can store once (D10): the same id, the same `type`, the same `default` and,
   * for a select, the same set of choices. Label and description may differ. Computed, never listed.
   *
   * @returns {string[]} in the owner's declaration order
   */
  function sharedFieldIds(owner, driver) {
    const theirs = new Map(fieldsOf(driver).map(f => [f.id, f]));
    return fieldsOf(owner).filter(f => theirs.has(f.id) && sameField(f, theirs.get(f.id))).map(f => f.id);
  }

  /**
   * The field ids stored once under the owner for a whole group: shared between the owner and EVERY driver
   * (D10 applied across the group). The one answer the page (`fieldSplit`), a launch (`launchLayer`) and the
   * migration read, so they cannot disagree. A group with no driver shares nothing.
   *
   * @returns {Set<string>}
   */
  function sharedIdsOfGroup(group) {
    let ids = null;
    for (const d of (group && group.drivers) || []) {
      const pair = new Set(sharedFieldIds(group.owner, d));
      ids = ids ? new Set([...ids].filter(id => pair.has(id))) : pair;
    }
    return ids || new Set();
  }

  /**
   * What the CLI's page shows once and what it shows per mode. Shared fields (`sharedIdsOfGroup`) carry the
   * owner's declaration plus a note for each driver whose description differs (`{ id, label, description }`,
   * data from the descriptor), and `moreModes` (each mode's own `more`, labelled) when the modes' `more` differ. `own` holds, per id, the fields that id's section shows: its declared fields
   * that are not shared, in declaration order.
   *
   * @returns {{ shared: { field: object, notes: object[], moreModes: { id: string, label: string, more: string }[] }[], own: Object<string, object[]> }}
   */
  function fieldSplit(group) {
    const owner = group.owner;
    const drivers = group.drivers || [];
    const sharedIds = sharedIdsOfGroup(group);
    const shared = fieldsOf(owner).filter(f => sharedIds.has(f.id)).map(field => {
      const notes = [];
      for (const d of drivers) {
        const theirs = fieldsOf(d).find(f => f.id === field.id);
        if (theirs && (theirs.description || '') !== (field.description || '')) {
          const mode = group.modes.find(m => m.id === d.id);
          notes.push({ id: d.id, label: mode ? mode.label : d.id, description: theirs.description || '' });
        }
      }
      // The longer text (`more`) per mode, only when the modes disagree: the page draws one "?" for a shared field,
      // so a mode's own `more` would be lost unless it is listed with its label.
      const moreModes = [];
      let moreDiffers = false;
      for (const m of group.modes) {
        const member = m.id === owner.id ? owner : drivers.find(d => d.id === m.id);
        const f = member ? fieldsOf(member).find(x => x.id === field.id) : null;
        const more = (f && f.more) || '';
        if (more !== (field.more || '')) moreDiffers = true;
        if (more) moreModes.push({ id: m.id, label: m.label, more });
      }
      return { field, notes, moreModes: moreDiffers ? moreModes : [] };
    });
    const own = {};
    for (const b of [owner, ...drivers]) own[b.id] = fieldsOf(b).filter(f => !sharedIds.has(f.id));
    return { shared, own };
  }

  /**
   * The layer under every stored scope (#970): the global switches of the app's own tool groups, as far as `backend`
   * declares them. Every reader of launch options puts this below the global `launchLayer`. Only a real boolean of a
   * listed group counts, and only for a field the backend (a template: its base) declares, so a group on globally
   * never reaches a backend that does not offer it.
   *
   * @param {Object<string, boolean>} appToolDefaults `appToolDefaults` of the GLOBAL settings blob
   * @param {object} backend the descriptor launching
   * @param {Object<string, object>|Map<string, object>} backendsById registry by id, to resolve a template's base
   * @returns {Object<string, boolean>}
   */
  function appToolLayer(appToolDefaults, backend, backendsById) {
    let eff = backend || null;
    if (eff && eff.baseId) eff = byIdOf(backendsById)(eff.baseId) || eff;
    const out = {};
    if (!appToolDefaults || typeof appToolDefaults !== 'object') return out;
    const declared = new Set(fieldsOf(eff).map(f => f.id));
    for (const { id } of APP_TOOL_GROUPS) {
      if (declared.has(id) && typeof appToolDefaults[id] === 'boolean') out[id] = appToolDefaults[id];
    }
    return out;
  }

  /**
   * The options one scope contributes to a launch of `backend` (D17): its own entry, with the owner's value
   * laid over it for every field the whole group shares (`sharedIdsOfGroup`). A template resolves through its `baseId`. `undefined` and
   * `null` mean "not set" (an owner without a value lets the driver's own stand); `''` and `false` are values.
   *
   * @param {Object<string, object>} defaultsById `backendDefaults` of one scope
   * @param {object} backend the descriptor launching
   * @param {Object<string, object>|Map<string, object>} backendsById the FULL registry list by id, NOT filtered
   *   by enabled: the group is built from it, and a driver loses the shared values stored under its owner when
   *   the owner is switched off and left out
   * @returns {object} a new object, free of unset values
   */
  function launchLayer(defaultsById, backend, backendsById) {
    const get = byIdOf(backendsById);
    const defaults = defaultsById || {};
    let eff = backend || null;
    if (eff && eff.baseId) eff = get(eff.baseId) || eff;
    if (!eff) return {};
    const clean = o => {
      const out = {};
      if (o && typeof o === 'object') for (const k of Object.keys(o)) if (isSet(o[k])) out[k] = o[k];
      return out;
    };
    const result = clean(defaults[eff.id]);
    if (eff.transcriptsOf) {
      const all = backendsById instanceof Map ? [...backendsById.values()] : Object.values(backendsById || {});
      const group = cliGroups(all).find(g => g.drivers.some(d => d.id === eff.id));
      if (group) {
        const ownerEntry = clean(defaults[group.owner.id]);
        for (const id of sharedIdsOfGroup(group)) if (id in ownerEntry) result[id] = ownerEntry[id];
      }
    }
    return result;
  }

  /**
   * Where the default launch target goes after the mode changed (D6, D18): a target of the group that is no
   * longer enabled moves to the first enabled mode of the group; otherwise it stays.
   *
   * @param {string} target
   * @param {object} group
   * @param {Object<string, boolean>} enabledAfter
   * @returns {string}
   */
  function targetAfterModeChange(target, group, enabledAfter) {
    if (!group || !group.ids || !group.ids.includes(target)) return target;
    if (enabledAfter && enabledAfter[target] === true) return target;
    const twin = group.modes.find(m => enabledAfter && enabledAfter[m.id] === true);
    return twin ? twin.id : target;
  }

  /**
   * The mode the New Session picker row starts when more than one mode of the CLI is on (#761 E6 d): the
   * stored preference while it is a mode of the group and enabled, else the terminal mode when enabled, else
   * the first enabled mode. `''` when nothing of the group is enabled. One answer for the Backends list, the
   * tour and the picker, so an unknown or switched-off preference falls back the same way everywhere.
   *
   * @param {object} group a `cliGroups` entry
   * @param {string} [stored] `pickerModeByBackend[<owner id>]`
   * @param {Object<string, boolean>} enabledMap
   * @returns {string}
   */
  function pickerModeOf(group, stored, enabledMap) {
    const modes = group && group.modes ? group.modes : [];
    const on = m => !!(enabledMap && enabledMap[m.id] === true);
    const pick = modes.find(m => m.id === stored && on(m))
      || modes.find(m => m.kind === 'terminal' && on(m))
      || modes.find(on);
    return pick ? pick.id : '';
  }

  return {
    cliGroups, modeChoices, choiceFor, enabledForChoice, sharedFieldIds, sharedIdsOfGroup, fieldSplit, launchLayer, targetAfterModeChange,
    pickerModeOf, APP_TOOL_GROUPS, APP_TOOL_CONSENT, appToolLayer,
  };
});
