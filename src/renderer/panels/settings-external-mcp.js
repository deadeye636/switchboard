// settings-external-mcp.js — the project's `externalMcpServers` editor: rows over one JSON text area (#789, spec 36).
//
// Since #803 T7 (spec 40 D2) a server is one line of the shared list kit (panels/plugins-kit.js, loaded before this
// file): name, transport, one state (`rowStateWords`) and the switch. Its backends, the check's facts, the validator's
// sentences, Edit and Remove are on the server's own detail page. "Card" below means that row and its page.
//
// The TEXT AREA is the store and the cards are a projection of it (slice B): a card operation (switch, remove)
// parses the text, changes the one RAW entry (never the validator's normalised copy), writes the list back as pretty
// JSON and redraws; a text edit redraws the cards on blur. The list is checked by the same validator the injection
// uses (shared/external-mcp-validate.js, loaded before this file); the cards and the form add no rule of their own.
// Add / Edit open one inline form (#sv-external-mcp-form) over shared/external-mcp-form.js (entryToForm / formToEntry,
// loaded before this file and read at call time): confirm splices the built entry into the parsed raw list, runs the
// WHOLE list through the validator and writes the text only when no entry is newly rejected.
//
// The panel owns the save: `read()` is called by persistSettings, which stores `list` on the project blob
// through the ordinary settings write and REFUSES the save when `problem` is set — an entry that would be
// dropped silently at launch is told to the user now. A literal-secret warning never blocks. Nothing persists
// before Save (the settings window is a snapshot). Loaded in settings.html only. It names no backend.
//
// Facts line (slice D, D-D10): each card shows what `window.api.checkExternalMcp` said about its command, variables and
// backends. The check runs after the backends load, after a card operation or form confirm, on the text area's blur and
// on "Check again"; a sequence number drops a stale reply, a failed one keeps the last facts, and nothing here feeds
// `read()` or `check()`, so the facts never block Save. Reason codes map to sentences in REASON_SENTENCES (no backend name).
//
// Backends chips: an entry's `backends` filter shows as chips on its card (none = every backend, said in words) and is
// edited as toggle chips in the form (none selected = no `backends` key). The choosable backends are every enabled
// non-profile backend `window.api.backends.list()` serves (id, label), fetched once in `bind`; cards draw first and redraw when
// the list resolves, and a failed call leaves the stored ids visible as raw chips. The id -> label mapping comes only
// from that list; a stored id the list does not know is shown as "unknown" and kept on every write.
//
// The GLOBAL scope's "MCP servers" category (#790, spec 38) lives here too (`bindAddons`), because it reuses this file's
// `reasonSentence`, `node` and `cardButton`. It reads the catalog module (shared/mcp-addon-catalog.js, loaded before this
// file: MCP_ADDON_CATALOG, commandLine, probeEntries, readProbe) at call time. Every catalog and registry string is set
// with textContent. The PATH check reuses `checkExternalMcp` with no project; the registry search is
// `window.api.searchMcpRegistry`, only on Search or Enter. It stores nothing and runs nothing. Since #803 T8 catalog entries
// and registry hits are one-line kit rows too (name, runtimes or "Unverified", one state); the commands, Copy, the licence
// and the hand-off are on each entry's page. In a project window `bindAddons(…, { projectAdd })` replaces the picker with
// "Add to this project" (E9), which the shell (T10) wires to this file's own prefilled Add form.
(function () {
  'use strict';

  const SETTING_KEY = 'externalMcpServers';
  const PRUNE_KEY = 'externalMcpPrune';
  const PRUNE_ID = 'sv-external-mcp-prune';
  const PRUNE_LIST_ID = 'sv-external-mcp-prune-list';
  const PRUNE_SUMMARY_ID = 'sv-external-mcp-prune-summary';
  const PRUNE_MORE_ID = 'sv-external-mcp-prune-more';
  const TEXT_ID = 'sv-external-mcp';
  const STATUS_ID = 'sv-external-mcp-status';
  const CARDS_ID = 'sv-external-mcp-cards';
  const JSON_ID = 'sv-external-mcp-json';
  const ADD_ID = 'sv-external-mcp-add';
  const FORM_ID = 'sv-external-mcp-form';
  const CHECK_ID = 'sv-external-mcp-check';
  const CHECK_NOTE_ID = 'sv-external-mcp-check-note';

  const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

  // The backends the app serves, [{ id, label }], or null while unresolved / after a failed call.
  let choices = null;
  // Backend id -> the CLI it belongs to, { key, label } (#824): a driver is its owner's chip. Built from the same
  // list as `choices` (`transcriptsOf` names the owner); empty until it resolves.
  let cliByBackend = new Map();
  // Redraws the chips of the open form once the list resolves (null while no form is open).
  let formChipsRefresh = null;
  // What each served backend answers for the `mcpPrune` capability, [{ label, state, note }], or null while unresolved.
  let pruneRows = null;

  // The static check (D-D10): what main last said about each entry, keyed by the entry (without its switch, entryKey) so a reply never
  // lands on a card whose entry has since changed. `checkSeq` drops a stale reply; `checkFailed` keeps the last facts.
  let factsByKey = new Map();
  // The key of an entry for its facts and its row: the entry as stored WITHOUT its switch. Turning a server off or on
  // changes neither what the check says about it nor which row it is, so the facts stay and focus stays on the switch.
  const entryKey = (raw) => {
    if (!isPlainObject(raw)) return JSON.stringify(raw);
    const { enabled: _enabled, ...rest } = raw;
    return JSON.stringify(rest);
  };
  let checkSeq = 0;
  let checkFailed = false;
  let checkProjectPath = null;

  // Reason code -> sentence. The codes are main's closed sets (REASONS in src/app/external-mcp-check.js); a code this
  // file does not know gets the neutral sentence. Data only: no backend is named here, labels come from the reply.
  const NEUTRAL_REASON = 'the reason is not known to this version';
  const REASON_SENTENCES = {
    command: {
      'network': 'a folder on PATH is on a network share and was left alone',
      'unreadable': 'a folder on PATH could not be read',
      'timeout': 'looking through PATH took too long',
      'relative-path-entry': 'PATH has a relative folder, which this check does not search',
      'unexpanded-path-entry': 'PATH has a folder with an unexpanded %VARIABLE%, which this check does not search; fix it in the Windows PATH environment variable',
      'no-cwd': 'the command is a relative path and the project folder is not known',
      'empty-name': 'the command is empty',
      'unset-variable': 'the command uses a variable that is not set',
      'path-overridden': 'a backend variable or the server itself sets its own PATH, which was not searched',
    },
    takes: {
      'entry-disabled': 'the server is switched off',
      'backend-filter': "the server's backend list leaves it out",
      'unset-variable': 'a variable it needs is not set',
      'transport': 'it does not take this kind of server',
      'cwd': 'it cannot set a working directory',
      'no-channel': 'it has no way to receive external servers',
    },
  };

  /** The sentence for a reason code of one kind ('command' | 'takes'); unknown codes get a neutral one. */
  function reasonSentence(kind, code) {
    const table = REASON_SENTENCES[kind];
    return table && typeof code === 'string' && Object.prototype.hasOwnProperty.call(table, code) ? table[code] : NEUTRAL_REASON;
  }

  const SAVED_VARIABLES = 'Checked against the saved global variables.';

  /** One result of the check -> [{ kind: 'command' | 'variables' | 'backends', text, tone: 'info' | 'warn' }]. */
  function factLines(r) {
    const out = [];
    if (!r || r.rejected) return out;
    const takes = Array.isArray(r.takes) ? r.takes.filter(t => t && typeof t.id === 'string') : [];
    const labelOf = (id) => { const t = takes.find(x => x.id === id); return String(t && t.label ? t.label : id); };

    const c = r.command || {};
    if (c.state === 'found') {
      const ext = typeof c.ext === 'string' && c.ext ? ' (' + c.ext + ')' : '';
      if (c.executable === false) out.push({ kind: 'command', text: 'Command: found' + ext + ', but the file is not marked as executable.', tone: 'info' });
      else out.push({ kind: 'command', text: 'Command: found' + ext + '.', tone: 'info' });
    } else if (c.state === 'missing') {
      out.push({ kind: 'command', text: 'Command: would not start (not found).', tone: 'warn' });
    } else if (c.state === 'unknown') {
      out.push({ kind: 'command', text: 'Command: not checked, ' + reasonSentence('command', c.reason) + '.', tone: 'info' });
    }

    const vars = Array.isArray(r.variables) ? r.variables.filter(v => v && typeof v.name === 'string') : [];
    if (vars.length) {
      const setNames = []; const unset = []; const unresolved = []; const defaulted = [];
      const add = (list, s) => { if (!list.includes(s)) list.push(s); };
      for (const v of vars) {
        if (v.state === 'unset') add(unset, v.name);
        else if (v.state === 'declared-unresolved') add(unresolved, v.name);
        else if (v.state === 'default') add(defaulted, v.name);
        else if (v.state === 'backend-env') {
          const ids = Array.isArray(v.backendIds) ? v.backendIds : [];
          add(setNames, ids.length ? `${v.name} (for ${ids.map(labelOf).join(', ')})` : v.name);
        } else add(setNames, v.name);
      }
      const parts = [];
      if (setNames.length) parts.push('set ' + setNames.join(', '));
      if (defaulted.length) parts.push(defaulted.map(n => n + ' (default used)').join(', '));
      if (unset.length) parts.push('unset ' + unset.join(', '));
      if (unresolved.length) parts.push('without a usable value ' + unresolved.join(', '));
      const note = (unresolved.length || r.envGap) ? ' ' + SAVED_VARIABLES : '';
      out.push({ kind: 'variables', text: 'Variables: ' + parts.join('; ') + '.' + note, tone: unset.length || unresolved.length ? 'warn' : 'info' });
    }

    if (takes.length) {
      const yes = takes.filter(t => t.takes === true).map(t => String(t.label || t.id));
      const no = takes.filter(t => t.takes !== true).map(t => `${t.label || t.id} (${reasonSentence('takes', t.reason)})`);
      const parts = [];
      if (yes.length) parts.push('taken by ' + yes.join(', '));
      if (no.length) parts.push('not taken by ' + no.join(', '));
      out.push({ kind: 'backends', text: 'Backends: ' + parts.join('; ') + '.', tone: 'info' });
    }
    return out;
  }

  /** The facts block for one raw entry, or null while there is nothing to say. -> { el, title } */
  function factsNode(raw) {
    const r = factsByKey.get(entryKey(raw));
    const lines = factLines(r);
    if (!lines.length) return null;
    const el = node('div', 'sv-mcp-card-facts');
    for (const l of lines) el.appendChild(node('div', l.tone === 'warn' ? 'sv-mcp-warning' : 'settings-hint', l.text));
    const resolved = r.command && r.command.state === 'found' && typeof r.command.resolved === 'string' ? r.command.resolved : '';
    return { el, title: resolved };
  }

  /** Ask main for the facts of the listed entries. Last request wins; a failed one keeps what is shown and says so once. */
  async function runCheck(body, signal) {
    if (signal.aborted || !window.api || typeof window.api.checkExternalMcp !== 'function') return;
    const ta = body.querySelector('#' + TEXT_ID);
    if (!ta) return;
    const parsed = parseList(ta.value);
    if (parsed.error) return;
    const list = parsed.list;
    const seq = ++checkSeq;
    let res = null;
    try { res = await window.api.checkExternalMcp(checkProjectPath, list); } catch { res = null; }
    // The window may have closed while main answered; a panel no longer in a live document draws nothing.
    if (signal.aborted || seq !== checkSeq || !body.isConnected || !(body.ownerDocument && body.ownerDocument.defaultView)) return;
    if (res && res.ok === true && Array.isArray(res.results)) {
      const next = new Map();
      for (const r of res.results) {
        if (r && !r.rejected && Number.isInteger(r.index) && r.index >= 0 && r.index < list.length) next.set(entryKey(list[r.index]), r);
      }
      factsByKey = next;
      checkFailed = false;
    } else {
      checkFailed = true;
    }
    const note = body.querySelector('#' + CHECK_NOTE_ID);
    if (note) {
      note.textContent = !checkFailed ? ''
        : factsByKey.size ? 'The check could not run. The facts shown are from the last check.' : 'The check could not run.';
    }
    // The facts are stored; while the user types in the JSON the cards are not redrawn under them (the blur draws).
    if (ta.ownerDocument.activeElement === ta) return;
    renderCards(body, signal);
  }

  // Unset and [] are blank; anything else is shown as it is, so a stored null or object is visible and fixable.
  const toText = (list) => (list === undefined || (Array.isArray(list) && !list.length) ? '' : JSON.stringify(list, null, 2));

  /** The text as a list the cards can show -> { list } | { error: sentence }. Blank is an empty list. */
  function parseList(text) {
    const raw = String(text || '').trim();
    if (!raw) return { list: [] };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { error: 'The text is not valid JSON' + (err && err.message ? ': ' + err.message : '') + '.' };
    }
    if (!Array.isArray(parsed)) return { error: 'The text is valid JSON but not a list (an array of servers).' };
    return { list: parsed };
  }

  /** Check the text -> { list, problems: string[], warnings: string[] }. Blank text is an empty list. */
  function check(text) {
    const raw = String(text || '').trim();
    if (!raw) return { list: [], problems: [], warnings: [] };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { list: null, problems: ['MCP servers is not valid JSON: ' + (err && err.message ? err.message : 'parse error')], warnings: [] };
    }
    const res = window.validateExternalMcpServers(parsed);
    const label = (r) => (r.index < 0 ? 'The list' : `Entry ${r.index + 1}${r.name ? ` ("${r.name}")` : ''}`);
    return {
      list: parsed,
      problems: res.rejected.map(r => `${label(r)}: ${r.reason}`),
      warnings: res.warnings.map(w => `Entry ${w.index + 1} ("${w.name}"): ${w.message}`),
    };
  }

  function showStatus(body, res) {
    const el = body.querySelector('#' + STATUS_ID);
    if (!el) return;
    el.textContent = '';
    const add = (lines, cls) => lines.forEach(line => {
      const div = document.createElement('div');
      div.textContent = line;
      div.className = cls;
      el.appendChild(div);
    });
    add(res.problems, 'sv-mcp-problem');
    add(res.warnings, 'sv-mcp-warning');
  }

  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  /** The "?" that opens the `.settings-more` of its own `.settings-field-info`. */
  function helpButton() {
    const b = node('button', 'settings-help', '?');
    b.type = 'button';
    b.setAttribute('aria-expanded', 'false');
    b.setAttribute('aria-label', 'More info');
    return b;
  }

  function cardButton(label, onClick, signal, opts) {
    const b = node('button', 'settings-action-btn' + (opts && opts.danger ? ' danger' : ''), label);
    b.type = 'button';
    if (opts && opts.disabled) b.disabled = true;
    else b.addEventListener('click', onClick, { signal });
    return b;
  }

  const nameOf = (obj) => (typeof obj.name === 'string' && obj.name ? obj.name : '(no name)');
  const transportOf = (obj) => (obj.transport === 'http' || obj.transport === 'stdio' ? obj.transport : 'transport?');

  /**
   * The ONE concise state a server's row shows (#803 T7, spec 40 D2): `not used at launch` for an entry the validator
   * rejects, `off` for one switched off, and for a stdio command what the check said — `found`, `not found` or `not
   * checked`. An http entry has no command to find, so it adds no word. Pure; the long form is on the detail page.
   */
  function rowStateWords(raw, reason, facts) {
    const obj = isPlainObject(raw) ? raw : {};
    if (reason) return 'not used at launch';
    if (obj.enabled === false) return 'off';
    if (obj.transport !== 'stdio') return '';
    const c = facts && facts.command;
    if (c && c.state === 'found') return 'found';
    if (c && c.state === 'missing') return 'not found';
    return 'not checked';
  }

  /** The detail page of one server: its backends, the check's facts, the validator's sentences, Edit and Remove. */
  function serverDetail(container, row, onEdit, onRemove, signal) {
    const obj = isPlainObject(row.raw) ? row.raw : {};
    container.appendChild(node('div', 'sv-mcp-card-transport', transportOf(obj)));
    const ids = Array.isArray(obj.backends) ? obj.backends.filter(b => typeof b === 'string') : [];
    if (!ids.length) container.appendChild(node('div', 'settings-hint sv-mcp-card-backends', 'All backends'));
    else {
      const chips = node('div', 'sv-mcp-chips');
      for (const id of ids) {
        const known = choices && choices.find(c => c.id === id);
        chips.appendChild(known ? node('span', 'sv-mcp-chip', known.label)
          : node('span', 'sv-mcp-chip' + (choices ? ' sv-mcp-chip-unknown' : ''), choices ? id + ' (unknown)' : id));
      }
      container.appendChild(chips);
    }
    // The facts are kept in their own box, so a check that answers while the page is open fills it in place.
    const factsBox = node('div', 'sv-mcp-detail-facts');
    container.appendChild(factsBox);
    const fillFacts = () => {
      factsBox.textContent = '';
      if (row.reason) return;
      const facts = factsNode(row.raw);
      if (facts) {
        factsBox.appendChild(facts.el);
        if (facts.title) factsBox.title = facts.title;
      }
    };
    fillFacts();
    detailFacts = { box: factsBox, fill: fillFacts };
    if (row.reason) container.appendChild(node('div', 'sv-mcp-problem', 'Not used at launch: ' + row.reason));
    for (const w of row.warnings) container.appendChild(node('div', 'sv-mcp-warning', w));
    const actions = node('div', 'sv-mcp-card-actions');
    actions.appendChild(cardButton('Edit', () => onEdit(row.index), signal));
    actions.appendChild(cardButton('Remove', () => onRemove(row.index), signal, { danger: true }));
    container.appendChild(actions);
  }

  // The list of the current panel build (plugins-kit.js), and the open detail page's facts box (or null).
  let serverView = null;
  let detailFacts = null;

  /**
   * Draw the servers from the text area as one-line rows (#803 T7) through the shared kit: name, transport and one
   * state, and the switch; everything else is on the server's own detail page. A text that is not a list shows no
   * rows, says why and opens the JSON view.
   */
  function renderCards(body, signal) {
    const region = body.querySelector('#' + CARDS_ID);
    const ta = body.querySelector('#' + TEXT_ID);
    if (!region || !ta) return;
    const addBtn = body.querySelector('#' + ADD_ID);
    const parsed = parseList(ta.value);
    // The nav count is the number of servers drawn (the entry is data-count-own, so the generic field walk skips it).
    const badge = body.querySelector('.settings-nav-item[data-cat="mcp"] .settings-nav-count');
    if (badge) {
      const n = parsed.error ? 0 : parsed.list.length;
      badge.textContent = n ? String(n) : '';
      badge.hidden = !n;
    }
    if (addBtn) addBtn.disabled = !!parsed.error; // the form is never reachable while the text is not a list
    const againBtn = body.querySelector('#' + CHECK_ID);
    if (againBtn) againBtn.disabled = !!parsed.error; // nothing to check while the text is not a list
    if (parsed.error) {
      closeForm(body);
      serverView = null;
      detailFacts = null;
      region.textContent = '';
      region.appendChild(node('div', 'sv-mcp-problem', 'The server list is unavailable. ' + parsed.error + ' Fix it in the JSON below.'));
      const details = body.querySelector('#' + JSON_ID);
      if (details) details.open = true;
      return;
    }
    const res = window.validateExternalMcpServers(parsed.list);
    const reasons = new Map(res.rejected.map(r => [r.index, r.reason]));
    const warns = new Map();
    for (const w of res.warnings) warns.set(w.index, (warns.get(w.index) || []).concat(w.message));
    // A card operation re-parses the text, changes the raw entry and writes the list back: the text stays the store.
    const edit = (change) => {
      const now = parseList(ta.value);
      if (now.error) { renderCards(body, signal); return; }
      closeForm(body); // an open form holds an index a card operation may move
      change(now.list);
      ta.value = toText(now.list);
      showStatus(body, check(ta.value));
      renderCards(body, signal);
      runCheck(body, signal);
    };
    const onToggle = (idx, on) => edit(list => { if (isPlainObject(list[idx])) list[idx].enabled = on; });
    const onRemove = (idx) => edit(list => { list.splice(idx, 1); });
    const onEdit = (idx) => {
      if (!openForm(body, signal, idx)) return;
      const host = body.querySelector('#' + FORM_ID);
      if (host && typeof host.scrollIntoView === 'function') host.scrollIntoView({ block: 'nearest' });
    };
    // A row's key is its place AND its content: an entry that moved or changed is a different row, so an open
    // detail page never goes on showing an entry that is no longer the one it was opened for.
    const rows = parsed.list.map((raw, i) => ({
      index: i, raw, reason: reasons.get(i) || '', warnings: warns.get(i) || [], key: i + ':' + entryKey(raw),
    }));
    const model = {
      filterPlaceholder: 'Filter servers',
      filterKey: 'mcps',
      // The CLIs an entry targets (#824); an entry without `backends` serves every CLI and sits under no chip.
      // `backends: []` is not "all": the launch applies it to no backend (`entryAppliesTo`), so it is a group of its
      // own. No chips until the backend list has resolved: before that a chip could only be labelled by a raw id.
      rowGroups: (r) => {
        if (!cliByBackend.size || !isPlainObject(r.raw) || !Array.isArray(r.raw.backends)) return [];
        if (!r.raw.backends.length) return [{ key: ' none', label: 'No backend' }];
        const ids = r.raw.backends;
        const out = [];
        for (const id of ids) {
          if (typeof id !== 'string') continue;
          const cli = cliByBackend.get(id) || { key: id, label: id };
          if (!out.some(c => c.key === cli.key)) out.push(cli);
        }
        return out;
      },
      emptyText: 'No servers yet.',
      sections: [{ title: '', rows }],   // one section: the category's own heading names it
      rowKey: (r) => r.key,
      rowLabel: (r) => nameOf(isPlainObject(r.raw) ? r.raw : {}),
      rowMeta: (r) => {
        const obj = isPlainObject(r.raw) ? r.raw : {};
        const state = rowStateWords(r.raw, r.reason, r.reason ? null : factsByKey.get(entryKey(r.raw)));
        return state ? transportOf(obj) + ' · ' + state : transportOf(obj);
      },
      rowSwitch: (r) => (r.reason ? null : {
        checked: !isPlainObject(r.raw) || r.raw.enabled !== false,
        label: 'Use ' + nameOf(isPlainObject(r.raw) ? r.raw : {}) + ' in this project',
        onChange: (on) => onToggle(r.index, on),
      }),
      renderDetail: (r, container) => serverDetail(container, r, onEdit, onRemove, signal),
    };
    if (serverView && region.contains(serverView.root)) serverView.refresh(model);
    else {
      region.textContent = '';
      detailFacts = null;
      serverView = window.pluginsKit.mountView(region, model);
    }
    // An open detail page is not redrawn by a refresh (it may be read or acted on); its facts box is.
    if (detailFacts && detailFacts.box.isConnected) detailFacts.fill();
  }

  function closeForm(body) {
    const host = body.querySelector('#' + FORM_ID);
    if (host) host.textContent = '';
    formChipsRefresh = null;
  }

  /** Toggle chips for the backends filter -> { el, read(), refresh() }. Stored ids the list lacks stay selectable chips. */
  function backendChips(initial, signal) {
    const el = node('div', 'sv-mcp-chips');
    const stored = Array.from(new Set(initial));
    const selected = new Set(stored);
    const items = () => {
      const known = choices || [];
      const knownIds = new Set(known.map(c => c.id));
      return known.map(c => ({ id: c.id, label: c.label, unknown: false }))
        .concat(stored.filter(id => !knownIds.has(id)).map(id => ({ id, label: choices ? id + ' (unknown)' : id, unknown: !!choices })));
    };
    const draw = () => {
      el.textContent = '';
      for (const it of items()) {
        const b = node('button', 'settings-action-btn sv-mcp-chip' + (it.unknown ? ' sv-mcp-chip-unknown' : '') + (selected.has(it.id) ? ' active' : ''), it.label);
        b.type = 'button';
        b.setAttribute('aria-pressed', selected.has(it.id) ? 'true' : 'false');
        b.addEventListener('click', () => {
          if (selected.has(it.id)) selected.delete(it.id); else selected.add(it.id);
          draw();
        }, { signal });
        el.appendChild(b);
      }
    };
    draw();
    // Served order first, then the stored ids the list does not know, in their stored order.
    return { el, read: () => items().map(it => it.id).filter(id => selected.has(id)), refresh: draw };
  }

  function field(label, control, hint) {
    const f = node('div', 'sv-mcp-form-field');
    f.appendChild(node('span', 'settings-label', label));
    f.appendChild(control);
    if (hint) f.appendChild(node('div', 'settings-hint', hint));
    return f;
  }

  function textInput(value, placeholder) {
    const i = document.createElement('input');
    i.type = 'text';
    i.className = 'settings-input';
    i.spellcheck = false;
    i.value = value || '';
    if (placeholder) i.placeholder = placeholder;
    return i;
  }

  /** Rows of a name input (and a value input when `withValue`), Remove per row, an Add row control -> { el, read() }. */
  function rowList(rows, withValue, signal, placeholders) {
    const el = node('div', 'sv-mcp-rows');
    const list = node('div', 'sv-mcp-rows-list');
    const inputs = [];
    const addRow = (row) => {
      const line = node('div', 'sv-mcp-row');
      const name = textInput(row.name, placeholders[0]);
      const value = withValue ? textInput(row.value, placeholders[1]) : null;
      const entry = { name, value };
      inputs.push(entry);
      line.appendChild(name);
      if (value) line.appendChild(value);
      line.appendChild(cardButton('Remove', () => { line.remove(); inputs.splice(inputs.indexOf(entry), 1); }, signal, { danger: true }));
      list.appendChild(line);
    };
    rows.forEach(addRow);
    el.appendChild(list);
    el.appendChild(cardButton('Add row', () => addRow({ name: '', value: '' }), signal));
    return { el, read: () => inputs.map(r => ({ name: r.name.value, value: r.value ? r.value.value : '' })) };
  }

  /**
   * Open the inline form. `index` null = Add; a number = Edit that entry, seeded through entryToForm. An Add may carry
   * `seedEntry` (a raw entry, #790's catalog hand-off): the form starts from it, and nothing is written until Add.
   */
  function openForm(body, signal, index, seedEntry) {
    const host = body.querySelector('#' + FORM_ID);
    const ta = body.querySelector('#' + TEXT_ID);
    if (!host || !ta) return false;
    const parsed = parseList(ta.value);
    if (parsed.error || (index !== null && index >= parsed.list.length)) return false;
    const seed = window.entryToForm(index === null ? (seedEntry || {}) : parsed.list[index]);
    host.textContent = '';
    const formEl = node('div', 'sv-mcp-form');
    formEl.appendChild(node('div', 'settings-section-title', index === null ? 'Add server' : 'Edit server'));

    const name = textInput(seed.name, 'docs');
    const type = document.createElement('select');
    type.className = 'settings-select';
    [['stdio', 'STDIO'], ['http', 'Streamable HTTP']].forEach(([v, t]) => {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = t;
      type.appendChild(o);
    });
    type.value = seed.transport;
    formEl.appendChild(field('Name', name));
    formEl.appendChild(field('Type', type));

    const stdio = node('div', 'sv-mcp-form-group');
    const command = textInput(seed.command, 'npx');
    const args = document.createElement('textarea');
    args.className = 'settings-input';
    args.spellcheck = false;
    args.rows = 3;
    args.value = seed.args;
    const env = rowList(seed.envRows, true, signal, ['NAME', 'value']);
    const pass = rowList(seed.passthrough.map(n => ({ name: n })), false, signal, ['NAME']);
    const cwd = textInput(seed.cwd);
    stdio.appendChild(field('Command', command));
    stdio.appendChild(field('Arguments', args, 'One argument per line. An argument with a space stays one line.'));
    stdio.appendChild(field('Environment variables', env.el, 'Keep secrets out: write a ${VAR} reference as the value.'));
    stdio.appendChild(field('Environment variable passthrough', pass.el, 'Names taken from the environment Switchboard runs in.'));
    stdio.appendChild(field('Working directory', cwd));

    const httpGroup = node('div', 'sv-mcp-form-group');
    const url = textInput(seed.url, 'https://example.com/mcp');
    const headers = rowList(seed.headerRows, true, signal, ['Header', 'value']);
    httpGroup.appendChild(field('URL', url));
    httpGroup.appendChild(field('Headers', headers.el, 'Keep secrets out: write a ${VAR} reference as the value.'));
    formEl.appendChild(stdio);
    formEl.appendChild(httpGroup);
    const chips = backendChips(seed.backends, signal);
    formEl.appendChild(field('Backends', chips.el, 'None selected means every backend.'));
    formChipsRefresh = chips.refresh;
    const syncType = () => {
      stdio.hidden = type.value !== 'stdio';
      httpGroup.hidden = type.value !== 'http';
    };
    type.addEventListener('change', syncType, { signal });
    syncType();

    const msg = node('div', 'sv-mcp-problem sv-mcp-form-msg');
    const confirm = () => {
      msg.textContent = '';
      const now = parseList(ta.value);
      if (now.error) { msg.textContent = now.error; return; }
      const entry = window.formToEntry({
        ...seed,
        name: name.value,
        transport: type.value,
        command: command.value,
        args: args.value,
        envRows: env.read(),
        passthrough: pass.read().map(r => r.name),
        cwd: cwd.value,
        url: url.value,
        headerRows: headers.read(),
        backends: chips.read(),
      });
      const next = now.list.slice();
      if (index === null) next.push(entry);
      else if (index < next.length) next[index] = entry;
      else { msg.textContent = 'That server is no longer in the list.'; return; }
      // The one validator over the whole resulting list: refuse when this write newly rejects any entry.
      // An entry is the same rejection by name and reason, not by index: an already-rejected entry keeps its index
      // when it is edited into a duplicate of a valid one, and that must still count as new.
      const rejectionKey = (r) => `${r.name === undefined ? '' : r.name}\u0000${r.reason}`;
      const before = new Set(window.validateExternalMcpServers(now.list).rejected.map(rejectionKey));
      const fresh = window.validateExternalMcpServers(next).rejected.filter(r => !before.has(rejectionKey(r)));
      if (fresh.length) {
        msg.textContent = fresh.map(r => (r.name ? `"${r.name}": ` : '') + r.reason).join('\n');
        return;
      }
      ta.value = toText(next);
      closeForm(body);
      showStatus(body, check(ta.value));
      renderCards(body, signal);
      runCheck(body, signal);
    };
    const actions = node('div', 'sv-mcp-form-actions');
    actions.appendChild(cardButton(index === null ? 'Add' : 'Save changes', confirm, signal));
    actions.appendChild(cardButton('Cancel', () => closeForm(body), signal));
    formEl.appendChild(msg);
    formEl.appendChild(actions);
    host.appendChild(formEl);
    return true;
  }

  /**
   * #790: open the Add form prefilled from a catalog entry (the seed a global "Add to project" sent). Only an id the
   * catalog knows opens anything; the entry comes from the catalog itself, never from the seed. -> opened or not.
   */
  function openSeeded(body, signal, id) {
    const item = typeof window.findCatalogItem === 'function' ? window.findCatalogItem(id, window.MCP_ADDON_CATALOG) : null;
    if (!item || !openForm(body, signal, null, window.entryFromCatalog(item))) return false;
    const host = body.querySelector('#' + FORM_ID);
    if (host && typeof host.scrollIntoView === 'function') host.scrollIntoView({ block: 'nearest' });
    return true;
  }

  /** The section markup. `list` is the stored value (anything; shown as it is, so a bad stored value can be fixed). */
  function sectionHtml(list, prune) {
    const chev = '<svg class="settings-adv-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M9 6l6 6-6 6"/></svg>';
    return `
        <section class="settings-cat" data-cat="mcp">
        <div class="settings-cat-head"><h2>MCP servers</h2><p>External MCP servers every session of this project gets, whatever CLI is running.</p></div>
        <div class="settings-section sv-block">
          <div class="settings-field-info sv-block-head">
            <div class="settings-field-header"><span class="settings-label">Servers</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
            <div class="settings-description">The switch turns a server off for this project without deleting it; changes are stored on Save.</div>
            <div class="settings-more">Add or edit a server with the form; the JSON view below holds the same list, and a change in either shows in the other. Leave Backends empty to give a server to every backend, or pick the ones that should get it. A server marked as not used at launch blocks Save until you fix or remove it.</div>
          </div>
          <div id="${CARDS_ID}" class="sv-mcp-cards"></div>
          <div class="sv-mcp-add"><button type="button" class="settings-action-btn" id="${ADD_ID}" disabled>Add server</button> <button type="button" class="settings-action-btn" id="${CHECK_ID}">Check again</button> <span id="${CHECK_NOTE_ID}" class="settings-hint" style="padding-left:8px;"></span></div>
          <div id="${FORM_ID}"></div>
        </div>
        <div class="settings-section sv-block">
          <div id="sv-mcp-access-info">
            <div class="settings-field-info sv-block-head">
              <div class="settings-field-header"><span class="settings-label">Other projects' access</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
              <div class="settings-description">Choose which other projects' sessions may reach this one.</div>
              <div class="settings-more" id="sv-mcp-access-more">Sessions reach this project through Switchboard's own MCP server. <b>Read</b> lets their sessions list and read this project's sessions and handoffs. <b>Start</b> lets their sessions start a review or task here, and that review or task can read this project; it does not let their sessions list or read this project's sessions, that is Read. What a session reads here goes to the vendor of that session's agent; for a review or task, files of this project go to that review's vendor. A change applies at once and is not part of Save.</div>
            </div>
          </div>
          <div id="sv-mcp-access" class="sv-block-card"></div>
        </div>${window.settingsBrowserAccess ? window.settingsBrowserAccess.sectionHtml(true) : ''}
        <div class="settings-section">
          <div class="settings-field">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Start sessions with only this project's MCP servers</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
              <div class="settings-description">Hides every MCP server the CLI would load itself, so only the servers added above remain.</div>
              <div class="settings-hint" id="${PRUNE_SUMMARY_ID}" style="padding-left:0;"></div>
              <div class="settings-more" id="${PRUNE_MORE_ID}">Takes effect on the next session you start. Nothing in the CLI's own settings or config is changed.<div id="${PRUNE_LIST_ID}"></div></div>
            </div>
            <div class="settings-field-control">
              <label class="settings-toggle"><input type="checkbox" id="${PRUNE_ID}" ${prune === true ? 'checked' : ''}><span class="settings-toggle-slider"></span></label>
            </div>
          </div>
        </div>
        <details class="settings-adv" id="${JSON_ID}">
          <summary>${chev}Edit as JSON</summary>
          <div class="settings-section">
          <div class="settings-field settings-field-wide">
            <div class="settings-field-info">
              <div class="settings-field-header"><span class="settings-label">Servers (JSON)</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
              <div class="settings-description">A JSON array; each entry has a <code>name</code> and a <code>transport</code> (<code>"stdio"</code> or <code>"http"</code>).</div>
              <div class="settings-more"><code>"stdio"</code> takes a <code>command</code> (and optional <code>args</code>, <code>env</code>, <code>cwd</code>); <code>"http"</code> takes a <code>url</code> (and optional <code>headers</code>). Optional on both: <code>enabled</code>, <code>backends</code>. Keep secrets out of the list: write <code>\${VAR}</code> references in <code>env</code> and <code>headers</code>, not the value. A stdio entry is a command started at launch. Servers behind OAuth are not supported. Takes effect on the next session you start.</div>
            </div>
            <div class="settings-field-control">
              <textarea class="settings-input" id="${TEXT_ID}" spellcheck="false" placeholder='[{ "name": "docs", "transport": "http", "url": "https://example.com/mcp" }]' style="width:100%;min-height:180px;font-family:monospace;font-size:12px;line-height:1.5;resize:vertical;box-sizing:border-box;">${escapeHtml(toText(list))}</textarea>
              <div id="${STATUS_ID}" class="settings-hint" style="padding-left:0;margin-top:6px;"></div>
            </div>
          </div>
          </div>
        </details>
        </section>`;
  }

  /** Draw what each backend does with the switch, from the served capability answers. Nothing while unresolved. */
  function renderPruneList(body) {
    const host = body.querySelector('#' + PRUNE_LIST_ID);
    if (!host) return;
    host.textContent = '';
    const summary = body.querySelector('#' + PRUNE_SUMMARY_ID);
    if (summary) summary.textContent = '';
    if (!pruneRows) return;
    if (summary && pruneRows.length) {
      const yes = pruneRows.filter(r => r.state === 'yes').length;
      const part = pruneRows.filter(r => r.state === 'limited').length;
      summary.textContent = `Applied for ${yes} of ${pruneRows.length} CLIs${part ? `, partly for ${part}` : ''}.`;
    }
    for (const r of pruneRows) {
      const text = r.state === 'yes' ? 'applied' : r.state === 'limited' ? 'partly applied' : 'not applied';
      host.appendChild(node('div', '', `${r.label}: ${text}${r.note ? ' (' + r.note + ')' : ''}`));
    }
  }

  /** Ask main which backends exist; the cards and an open form redraw when it answers. A failed call changes nothing. */
  async function loadChoices(body, signal) {
    try {
      const res = await window.api.backends.list();
      if (signal.aborted) return;
      const served = ((res && res.backends) || [])
        .filter(b => b && b.enabled && !b.isProfile && typeof b.id === 'string');
      choices = served.map(b => ({ id: b.id, label: String(b.label || b.id) }));
      const all = ((res && res.backends) || []).filter(b => b && !b.isProfile && typeof b.id === 'string');
      const byId = new Map(all.map(b => [b.id, b]));
      cliByBackend = new Map(all.map((b) => {
        const owner = (b.transcriptsOf && byId.get(b.transcriptsOf)) || b;
        return [b.id, { key: owner.id, label: String(owner.label || owner.id) }];
      }));
      pruneRows = served.map(b => {
        const a = b.capabilities && b.capabilities.mcpPrune;
        return a && typeof a.state === 'string'
          ? { label: String(b.label || b.id), state: a.state, note: typeof a.note === 'string' ? a.note : '' }
          : null;
      }).filter(Boolean);
    } catch { return; }
    renderPruneList(body);
    renderCards(body, signal);
    if (formChipsRefresh) formChipsRefresh();
  }

  /**
   * Wire the section. Check and redraw the cards on blur, so the message is there before Save. The static check
   * (facts line) runs after the backends load, after a card operation or form confirm, on blur and on "Check again"
   * (disabled while the text is not a list); its reply is not drawn while the JSON text area has focus.
   */
  function bind(body, signal, projectPath) {
    const ta = body.querySelector('#' + TEXT_ID);
    if (!ta) return;
    checkProjectPath = typeof projectPath === 'string' && projectPath ? projectPath : null;
    factsByKey = new Map();
    checkFailed = false;
    checkSeq++; // a reply for an earlier panel is stale
    const run = () => {
      showStatus(body, check(ta.value));
      renderCards(body, signal);
    };
    ta.addEventListener('blur', () => { closeForm(body); run(); runCheck(body, signal); }, { signal });
    const add = body.querySelector('#' + ADD_ID);
    if (add) add.addEventListener('click', () => openForm(body, signal, null), { signal });
    const again = body.querySelector('#' + CHECK_ID);
    if (again) again.addEventListener('click', () => runCheck(body, signal), { signal });
    choices = null;
    cliByBackend = new Map();
    // Other projects' access (#918): its own doors, not part of the project blob this panel stores.
    if (window.settingsMcpAccess) window.settingsMcpAccess.bindProject(body, signal, checkProjectPath);
    if (window.settingsBrowserAccess) window.settingsBrowserAccess.bind(body, signal, checkProjectPath);
    run();
    loadChoices(body, signal).then(() => runCheck(body, signal));
  }

  /**
   * What Save writes. -> { list, problem, prune } — `problem` is a sentence (or '') and, when set, the caller refuses
   * the save and `list` is not to be written.
   */
  function read(body) {
    const ta = body.querySelector('#' + TEXT_ID);
    const sw = body.querySelector('#' + PRUNE_ID);
    const prune = !!(sw && sw.checked);
    if (!ta) return { list: undefined, problem: '', prune };
    const res = check(ta.value);
    showStatus(body, res);
    return { list: res.list, problem: res.problems.length ? res.problems.join('\n') : '', prune };
  }

  // ---- The global "MCP servers" category (#790, spec 38): the catalog when it has entries, whether they are on PATH, the commands.

  const ADDONS_HOST_ID = 'sv-mcp-addons';
  const COPY_FLASH_MS = 1200;
  const COPY_FAILED = 'Could not copy. Select the text and copy it by hand.';
  const CHECK_FAILED = 'The check could not run.';
  const SEARCH_FAILED = 'The server list could not be loaded.';

  // The check and the search of the CURRENT panel build: a reply for an older build or an older request is dropped.
  let addonCheckSeq = 0;
  let addonSearchSeq = 0;
  // The current build's "may this window's pages be left" (from `bindAddons` opts), or null.
  let addonsMayLeave = null;

  /** Put `text` on the clipboard; the button says Copied, a failure is said on `msg`. */
  async function copyText(button, text, msg) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (msg) msg.textContent = COPY_FAILED;
      return;
    }
    if (msg) msg.textContent = '';
    const original = button.dataset.label || button.textContent;
    clearTimeout(Number(button.dataset.flashTimer) || 0);
    button.dataset.label = original;
    button.textContent = 'Copied';
    button.dataset.flashTimer = String(setTimeout(() => {
      button.textContent = original;
      delete button.dataset.flashTimer;
      delete button.dataset.label;
    }, COPY_FLASH_MS));
  }

  /** A line of text to copy: the text in a box, a Copy button beside it. */
  function copyLine(label, text, msg, signal) {
    const line = node('div', 'sv-addon-command');
    if (label) line.appendChild(node('span', 'sv-mcp-card-transport', label));
    line.appendChild(node('code', '', text));
    const b = cardButton('Copy', () => copyText(b, text, msg), signal);
    b.setAttribute('aria-label', `Copy ${label ? label + ': ' : ''}${text}`);
    line.appendChild(b);
    return line;
  }

  /** The words for one probe answer; `null` = not checked yet. "Missing" is said as what it means. */
  function stateWords(answer) {
    if (!answer) return { text: 'not checked yet', unknown: true };
    if (answer.state === 'found') return { text: 'found', unknown: false };
    if (answer.state === 'missing') return { text: 'not found on PATH', unknown: false };
    return { text: 'not checked: ' + reasonSentence('command', answer.reason), unknown: true };
  }

  /** The one state a catalog row shows (#803 T8): whether the server's own command is on PATH. */
  function addonStateWord(item, states) {
    return stateWords(states && states[item.stdio.command]).text;
  }

  /**
   * One catalog entry's detail page (#803 T8, spec 40 D1): summary, licence, source, the state of every command it
   * needs, install and uninstall commands with Copy, and the hand-off. `projectAdd` is set in a project window (E9):
   * then the hand-off is "Add to this project", which opens this window's own Add form prefilled (staged until Save),
   * instead of the global picker. -> { el, setStates(states), picker, addTo }
   */
  function addonRow(item, msg, signal, projectAdd) {
    const row = node('div', 'sv-addon');
    row.dataset.addon = item.id;
    const info = node('div', 'settings-field-info');
    info.appendChild(node('div', 'settings-description', item.summary));
    info.appendChild(node('div', 'settings-description', 'Licence: ' + item.licence));
    row.appendChild(info);
    const control = node('div', 'sv-addon-detail');
    control.appendChild(copyLine('Source', item.source, msg, signal));
    const chips = node('div', 'sv-mcp-chips');
    control.appendChild(chips);
    for (const r of item.runtimes) {
      control.appendChild(copyLine(`Install with ${r.runtime}`, window.commandLine(r.install), msg, signal));
      control.appendChild(copyLine(`Uninstall with ${r.runtime}`, window.commandLine(r.uninstall), msg, signal));
    }
    // Add to project: a project picker and the button (filled by bindAddons once the project list is read) — or, in a
    // project window, one button for that project.
    const handoff = node('div', 'sv-mcp-row');
    let picker = null;
    let addTo = null;
    if (projectAdd) {
      handoff.appendChild(cardButton('Add to this project', () => projectAdd(item), signal));
    } else {
      picker = document.createElement('select');
      picker.className = 'settings-select';
      picker.setAttribute('aria-label', `Project to add ${item.name} to`);
      addTo = cardButton('Add to project', () => onAddToProject(item, picker, msg), signal);
      handoff.appendChild(picker);
      handoff.appendChild(addTo);
    }
    control.appendChild(handoff);
    row.appendChild(control);
    const commands = item.runtimes.map(r => r.install[0]).concat(item.stdio.command);
    const setStates = (states) => {
      chips.textContent = '';
      for (const cmd of commands) {
        const w = stateWords(states && states[cmd]);
        chips.appendChild(node('span', 'sv-mcp-chip' + (w.unknown ? ' sv-mcp-chip-unknown' : ''), `${cmd}: ${w.text}`));
      }
    };
    setStates(null);
    return { el: row, setStates, picker, addTo };
  }

  /** One option per project, text set as text. `projects` null = still loading; a string = why there are none. */
  function fillPicker(picker, button, projects) {
    picker.textContent = '';
    const first = document.createElement('option');
    first.value = '';
    first.textContent = projects === null ? 'Projects load when this category is shown'
      : typeof projects === 'string' ? projects : 'Choose a project…';
    picker.appendChild(first);
    for (const p of Array.isArray(projects) ? projects : []) {
      const o = document.createElement('option');
      o.value = p.path;
      o.textContent = p.label;
      o.title = p.path;
      picker.appendChild(o);
    }
    const ready = Array.isArray(projects) && projects.length > 0;
    picker.disabled = !ready;
    button.disabled = !ready;
  }

  // The projects a server can be handed to: on the project list (registered, not hidden), on disk, and not a worktree
  // (a worktree's settings are its project's). A project only a backend's config knows, or one removed, is not offered.
  function pickableProjects(res) {
    const rows = res && res.ok === true && Array.isArray(res.projects) ? res.projects : null;
    if (!rows) return null;
    return rows
      .filter(r => r && typeof r.projectPath === 'string' && r.projectPath && r.registered && !r.hidden && !r.missing && !r.worktreeRoot)
      .map(r => ({
        path: r.projectPath,
        label: typeof r.displayName === 'string' && r.displayName.trim() ? r.displayName.trim()
          : r.projectPath.split(/[\\/]/).filter(Boolean).pop() || r.projectPath,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  /**
   * Hand a catalog entry to a project (spec 38, D6, D11): warn that this window is replaced (O3), then ask main to open
   * the project's settings with the catalog id as the seed. Nothing is stored here or there until the user saves.
   */
  async function onAddToProject(item, picker, msg) {
    const path = picker.value;
    if (!path) { msg.textContent = 'Choose a project first.'; return; }
    // This window is replaced: a page holding unsaved work (#803) is asked before the warning, and says why itself.
    if (addonsMayLeave && !addonsMayLeave()) return;
    const option = picker.selectedOptions && picker.selectedOptions[0];
    const ok = typeof showControlDialog === 'function' ? await showControlDialog({
      title: 'Open the project\'s settings',
      message: `This window switches to the project's settings, with the Add form filled in for ${item.name}. `
        + 'Changes here that you have not saved are lost. Nothing is added until you press Add and then Save there.',
      confirmLabel: 'Open project settings',
      tone: 'warning',
      details: { Server: item.name, Project: option ? option.textContent : path },
    }) : true;
    if (!ok || !window.api || typeof window.api.openSettingsWindow !== 'function') return;
    msg.textContent = '';
    window.api.openSettingsWindow('project', path, { addon: item.id });
  }

  const registryLabel = (r) => (r.title ? `${r.title} (${r.name})` : r.name);

  const starWords = (n) => `${n.toLocaleString('en-US')} ${n === 1 ? 'star' : 'stars'}`;

  /** Whether two are one package: `{ registry, name }` each, in the spelling that registry goes by. */
  const samePackage = (a, b) => a.registry === b.registry && window.packageKey(a.registry, a.name) === window.packageKey(b.registry, b.name);
  const ofManager = (t) => ({ registry: window.MANAGER_REGISTRY[t.runtime], name: t.name });

  /** Every tool the managers hold, as [{ runtime, ...main's tool }]. `installed` is main's answer, or null before it. */
  const allHeld = (installed) => Object.entries(installed || {}).flatMap(([runtime, answer]) => (answer && Array.isArray(answer.tools) ? answer.tools : [])
    .filter(t => t && typeof t.name === 'string').map(t => ({ ...t, runtime })));

  /** The tools that are this package, one per manager holding it. */
  const heldBy = (p, installed) => (!p ? [] : allHeld(installed).filter(t => samePackage(ofManager(t), { registry: p.registry, name: p.identifier })));

  const projectsOf = (t) => (Array.isArray(t.projects) ? t.projects : []).filter(p => p && typeof p.name === 'string');
  const sessionWords = (n) => `${n} running ${n === 1 ? 'session' : 'sessions'}`;
  const projectWords = (t) => projectsOf(t).map(p => (p.sessions > 0 ? `${p.name} (${sessionWords(p.sessions)})` : p.name)).join(', ');

  // pipx can hold one package twice, told apart by a suffix: `id` is what the manager knows it by.
  const toolId = (t) => t.id || t.name;
  const toolLabel = (t) => (toolId(t) === t.name ? t.name : `${t.name} (${toolId(t)})`);

  /** What is said of one installed tool, with its commands: `onManage(action, tool)` is the Update and the Remove button. */
  function heldLines(t, msg, signal, onManage) {
    const lines = [node('div', 'settings-description', `Installed with ${t.runtime}${t.version ? `, version ${t.version}` : ''}.`)];
    if (t.foreign) lines.push(node('div', 'settings-hint', 'Not known to be the registry\'s package of this name (a link or an alias), so it is not updated from here.'));
    lines.push(node('div', 'settings-description', projectsOf(t).length ? `Used by: ${projectWords(t)}` : 'No project names it as a server.'));
    for (const [action, label] of [['update', 'Update'], ['remove', 'Remove']]) {
      if (typeof t[action] !== 'string') continue;
      const line = copyLine(label, t[action], msg, signal);
      line.appendChild(cardButton(label, () => onManage(action, t), signal));
      lines.push(line);
    }
    return lines;
  }

  /** A registry row's one line: how it is had (a runtime main built a command for, else the package kind; remote), stars. */
  function registryMeta(r, installed) {
    const packages = (Array.isArray(r.packages) ? r.packages : []).filter(p => p && typeof p.registry === 'string');
    const kinds = packages.flatMap(p => {
      const runtimes = (Array.isArray(p.commands) ? p.commands : []).map(c => (c && typeof c.runtime === 'string' ? c.runtime : '')).filter(Boolean);
      return runtimes.length ? runtimes : [p.registry];
    });
    if (Array.isArray(r.remotes) && r.remotes.length) kinds.push('remote');
    return [packages.some(p => heldBy(p, installed).length) ? 'installed' : '', [...new Set(kinds)].join(', '), Number.isInteger(r.stars) ? starWords(r.stars) : '', r.deprecated ? 'Deprecated' : '', 'Unverified']
      .filter(Boolean).join(' · ');
  }

  /**
   * One registry result's detail page, every string set as text. Marked Unverified. `installed` is what the managers
   * hold (null = not read yet), `onInstall(package, command)` the Install button, there only for a manager that answered,
   * `onManage` as in `heldLines`.
   */
  function registryResult(r, msg, signal, installed, onInstall, onManage) {
    const card = node('div', 'sv-registry-result');
    const info = node('div', 'sv-mcp-card-info');
    const head = node('div', 'sv-mcp-card-head');
    head.appendChild(node('span', 'sv-mcp-chip sv-mcp-chip-unknown', 'Unverified'));
    info.appendChild(head);
    if (r.description) info.appendChild(node('div', 'settings-description', r.description));
    if (r.deprecated) info.appendChild(node('div', 'settings-description', 'Its publisher marked it as deprecated.'));
    if (r.licence) info.appendChild(node('div', 'settings-description', `Licence: ${r.licence}`));
    if (Number.isInteger(r.stars)) info.appendChild(node('div', 'settings-description', `${starWords(r.stars)} on GitHub`));
    if (r.source) info.appendChild(copyLine('Source', r.source, msg, signal));
    for (const url of Array.isArray(r.remotes) ? r.remotes : []) {
      if (typeof url === 'string') info.appendChild(copyLine('Remote address', url, msg, signal));
    }
    for (const p of Array.isArray(r.packages) ? r.packages : []) {
      if (!p || typeof p.registry !== 'string' || typeof p.identifier !== 'string') continue;
      info.appendChild(node('div', 'settings-description', `${p.registry}: ${p.identifier}`));
      const held = heldBy(p, installed);
      for (const h of held) info.append(...heldLines(h, msg, signal, onManage));
      if (held.length) continue;
      for (const c of Array.isArray(p.commands) ? p.commands : []) {
        const line = copyLine(`Install with ${c.runtime}`, c.install, msg, signal);
        const answer = installed && installed[c.runtime];
        if (answer && answer.state === 'ok') line.appendChild(cardButton('Install', () => onInstall(p, c), signal));
        info.appendChild(line);
        if (answer && answer.state === 'missing') info.appendChild(node('div', 'settings-hint', `${c.runtime} was not found on PATH.`));
        if (answer && answer.state === 'unknown') info.appendChild(node('div', 'settings-hint', `${c.runtime} could not be asked, so it is not offered here. The command can be copied.`));
      }
    }
    card.appendChild(info);
    return card;
  }

  /**
   * Fill the global category's host. With entries, the catalog rows draw at once (the search must see them) and the PATH
   * check runs on the category's first `settings-cat-shown` of this build, and again on Check again; without entries none
   * of that is there. The registry is asked for its first page on that first show, and else on Search, Enter or Show more. Nothing here is stored (spec 38, D8). Loaded with the catalog module before this file.
   */
  function bindAddons(body, signal, opts) {
    const host = body.querySelector('#' + ADDONS_HOST_ID);
    if (!host || !Array.isArray(window.MCP_ADDON_CATALOG)) return;
    host.textContent = '';
    // A reply still out for an earlier build is stale from here on.
    addonCheckSeq++;
    addonSearchSeq++;
    // In a project window (E9) the hand-off is this window's own Add form; elsewhere the global picker.
    const projectAdd = opts && typeof opts.projectAdd === 'function' ? opts.projectAdd : null;
    // Asked before the global hand-off replaces this window (the settings screen's own "may the pages be left").
    addonsMayLeave = opts && typeof opts.mayLeave === 'function' ? opts.mayLeave : null;

    // Without entries (#977) the list, its check and the project picker have nothing to say: only the search is shown.
    const hasCatalog = window.MCP_ADDON_CATALOG.length > 0;
    const catalog = node('div', 'settings-section');
    const msg = node('div', 'settings-hint sv-mcp-form-msg');
    msg.setAttribute('aria-live', 'polite');
    // The catalog is one-line rows of the list kit (#803 T8): name, runtimes and one state; the rest is on the page.
    let states = null;
    let projectChoices = null;
    let open = null;   // the open detail page's handle: { el, setStates, picker, addTo }
    const catalogModel = () => ({
      filterPlaceholder: 'Filter the catalog',
      sections: [{ title: 'Catalog', rows: window.MCP_ADDON_CATALOG }],
      rowKey: (item) => item.id,
      rowLabel: (item) => item.name,
      rowMeta: (item) => item.runtimes.map(r => r.runtime).join(', ') + ' · ' + addonStateWord(item, states),
      renderDetail: (item, container) => {
        // The page's own message line: a Copy that failed or a missing project is said beside the button pressed.
        const pageMsg = node('div', 'settings-hint sv-mcp-form-msg');
        pageMsg.setAttribute('aria-live', 'polite');
        open = addonRow(item, pageMsg, signal, projectAdd);
        open.setStates(states);
        if (open.picker) fillPicker(open.picker, open.addTo, projectChoices);
        container.appendChild(open.el);
        container.appendChild(pageMsg);
      },
    });
    const catalogHost = node('div', 'sv-addon-catalog');
    catalog.appendChild(catalogHost);
    const catalogView = window.pluginsKit.mountView(catalogHost, catalogModel());
    const rows = {
      // What a state or a project list change reaches: the rows' one word, and the open page in place.
      setStates() {
        catalogView.refresh(catalogModel());
        if (open && open.el.isConnected) open.setStates(states);
      },
      fillPickers() {
        if (open && open.el.isConnected && open.picker) fillPicker(open.picker, open.addTo, projectChoices);
      },
    };
    // The category's own hint comes first: a settings search hides the first hint outside a field, and the line
    // beside Check again must stay with its button.
    const catalogNote = node('div', 'settings-field-info');
    const catalogHead = node('div', 'settings-field-header');
    catalogHead.appendChild(node('div', 'settings-hint', 'Found means the program is on PATH; nothing was started.'));
    catalogHead.appendChild(helpButton());
    catalogNote.appendChild(catalogHead);
    catalogNote.appendChild(node('div', 'settings-more',
      'Copy a command and run it in your own terminal: '
      + 'Switchboard installs and removes nothing. uvx can run a server without installing it; that form is not checked here. '
      + 'Add to project opens that project\'s settings with the server filled in; installing is per machine, using it is per project.'));
    catalog.appendChild(catalogNote);
    const actions = node('div', 'sv-mcp-add');
    const again = cardButton('Check again', () => runAddonsCheck(), signal);
    actions.appendChild(again);
    actions.appendChild(node('span', 'settings-hint', 'Checked against the PATH this app started with.'));
    catalog.appendChild(actions);
    catalog.appendChild(msg);
    if (hasCatalog) host.appendChild(catalog);

    async function runAddonsCheck() {
      if (signal.aborted || !window.api || typeof window.api.checkExternalMcp !== 'function') return;
      const probes = window.probeEntries(window.MCP_ADDON_CATALOG);
      const mine = ++addonCheckSeq;
      let res = null;
      try { res = await window.api.checkExternalMcp(null, probes); } catch { res = null; }
      if (signal.aborted || mine !== addonCheckSeq || !host.isConnected) return;
      if (res && res.ok === true && Array.isArray(res.results)) {
        states = window.readProbe(res.results, probes);
        msg.textContent = '';
      } else {
        msg.textContent = states ? CHECK_FAILED + ' The states shown are from the last check.' : CHECK_FAILED;
      }
      rows.setStates();
    }
    async function loadProjects() {
      if (projectAdd || !window.api || typeof window.api.getProjectsAdmin !== 'function') return;
      let res = null;
      try { res = await window.api.getProjectsAdmin(); } catch { res = null; }
      if (signal.aborted || !host.isConnected) return;
      const projects = pickableProjects(res);
      projectChoices = projects === null ? 'The project list could not be read.'
        : projects.length ? projects : 'No project to add to yet.';
      rows.fillPickers();
    }

    // The first sight of this panel build asks PATH and reads the project list once; a later show does not.
    let shown = false;
    const section = host.closest('.settings-cat');
    if (section) {
      section.addEventListener('settings-cat-shown', () => {
        if (shown) return;
        shown = true;
        readInstalled();
        if (!asked) load('');   // the settings search reaches the box before this page was ever shown
        if (!hasCatalog) return;
        runAddonsCheck();
        loadProjects();
      }, { signal });
    }

    const installedHost = node('div', 'settings-section sv-installed');
    installedHost.hidden = true;
    const installedMsg = node('div', 'settings-hint sv-installed-msg');
    installedMsg.setAttribute('aria-live', 'polite');
    host.append(installedHost, installedMsg);

    const registry = node('div', 'settings-section sv-registry');
    const field = node('div', 'settings-field settings-field-wide sv-addon-search');
    const rInfo = node('div', 'settings-field-info');
    const rHead = node('div', 'settings-field-header');
    rHead.appendChild(node('span', 'settings-label', 'MCP servers'));
    rHead.appendChild(helpButton());
    rInfo.appendChild(rHead);
    rInfo.appendChild(node('div', 'settings-description', 'From GitHub\'s MCP registry, the most starred first, not reviewed by Switchboard.'));
    rInfo.appendChild(node('div', 'settings-more',
      'Showing this page asks GitHub\'s registry for its first servers. An empty search shows that list again. A search sends your text there, and to the official MCP Registry when GitHub does not answer. '
      + 'Install, Update and Remove ask first, then run the command in a terminal tab of the main window, in your home folder. '
      + 'Installed lists what was installed from here and what a project names as a server. '
      + 'A remote server runs at its own address and needs no install.'));
    field.appendChild(rInfo);
    const rControl = node('div', 'settings-field-control');
    const bar = node('div', 'sv-mcp-row');
    const input = node('input', 'settings-input');
    input.type = 'text';
    input.placeholder = 'Server name';
    input.setAttribute('aria-label', 'Search the MCP registry');
    input.autocomplete = 'off';
    input.spellcheck = false;
    const searchBtn = cardButton('Search', () => load(input.value), signal);
    bar.appendChild(input);
    bar.appendChild(searchBtn);
    rControl.appendChild(bar);
    rControl.appendChild(node('div', 'settings-hint', 'Press Search to send this text to the registry.'));
    const rMsg = node('div', 'settings-hint sv-mcp-form-msg');
    rMsg.setAttribute('aria-live', 'polite');
    rControl.appendChild(rMsg);
    const results = node('div', 'sv-mcp-cards sv-registry-results');
    rControl.appendChild(results);
    // One button below the list, there only while it has something to do: the next page, or the first one once more.
    const below = node('div', 'sv-mcp-add');
    rControl.appendChild(below);
    field.appendChild(rControl);
    registry.appendChild(field);
    host.appendChild(registry);

    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); load(input.value); } }, { signal });

    let list = null;   // what is shown: { term, rows: [{ r, key }], cursor, view }; no view while there is no row
    let asked = false;

    const listModel = () => ({
      filterPlaceholder: 'Filter the servers shown',
      sections: [{ title: list.term ? 'Results' : 'Most starred', rows: list.rows }],
      rowKey: (h) => h.key,
      rowLabel: (h) => registryLabel(h.r),
      rowMeta: (h) => registryMeta(h.r, installed),
      renderDetail: (h, container) => {
        const pageMsg = node('div', 'settings-hint sv-mcp-form-msg');
        pageMsg.setAttribute('aria-live', 'polite');
        openPage(container, pageMsg, (page) => {
          const packages = (Array.isArray(h.r.packages) ? h.r.packages : []).filter(p => p && typeof p.identifier === 'string');
          page.replaceChildren(registryResult(h.r, pageMsg, signal, installed, (p, c) => install(h.r, p, c, pageMsg), (action, t) => manage(action, t, pageMsg)));
          return packages.some(p => waiting.some(w => samePackage(ofManager(w), { registry: p.registry, name: p.identifier })));
        });
      },
    });

    // What uv, pipx and npm hold. Read when the page is first shown, and after a command was handed over when the window comes
    // back (main says so) or gets the focus: it runs in a terminal of the main window, and nothing here hears it end.
    const HANDED_OVER = 'Handed to a terminal tab in the main window. What is installed is read again when you come back here.';
    const WATCH_MS = 10 * 60 * 1000;
    let installed = null;
    let waiting = [];   // the commands handed over whose result is not seen yet: { action, runtime, name, version, until }
    let openPages = [];
    let readSeq = 0;
    const applied = {};   // manager -> the read its answer on the page is from
    let silent = [];   // managers the last read got no list from; nothing is concluded from what they do not say
    // An install is waited for by its package, an update and a removal by the one environment they are about.
    const about = (w, t) => t.runtime === w.runtime && (w.action === 'install' ? samePackage(ofManager(t), ofManager(w)) : toolId(t) === w.id);
    // Seen: an install once a manager holds it, a removal once its own does not, an update once the version is another.
    // An update that finds nothing newer changes nothing, so every wait has an end as well.
    function seen(w) {
      if (Date.now() > w.until) return true;
      if (silent.includes(w.runtime)) return false;
      const t = allHeld(installed).find(x => about(w, x));
      return w.action === 'install' ? !!t : !t || (w.action === 'update' && t.version !== w.version);
    }

    /** Draw a detail page now and after every read, for as long as it is on screen. `draw(page)` answers whether it still waits. */
    function openPage(container, pageMsg, draw) {
      const page = node('div', 'sv-addon-detail');
      const redraw = () => {
        // Whoever comes back while the command still runs asks once more.
        if (draw(page)) page.appendChild(cardButton('Check again', () => readInstalled(), signal));
        else if (pageMsg.textContent === HANDED_OVER) pageMsg.textContent = '';
      };
      container.appendChild(page);
      container.appendChild(pageMsg);
      redraw();
      openPages.push({ page, redraw });
    }

    /**
     * Read all managers, or the one named. Reads overlap, and npm answers late: per manager an answer counts unless one from
     * a later read is already shown. -> whether there was an answer, so that the page shows this read or a later one.
     */
    async function readInstalled(only) {
      if (signal.aborted || !window.api || typeof window.api.getInstalledMcpPackages !== 'function') return false;
      const mine = ++readSeq;
      let res = null;
      try { res = await window.api.getInstalledMcpPackages(only); } catch { res = null; }
      if (signal.aborted || !host.isConnected || !res || typeof res !== 'object') return false;
      res = Object.fromEntries(Object.entries(res).filter(([runtime]) => mine > (applied[runtime] || 0)));
      if (!Object.keys(res).length) return true;
      for (const runtime of Object.keys(res)) applied[runtime] = mine;
      const before = installed || {};
      const state = (from, runtime) => (from[runtime] ? from[runtime].state : '');
      const unanswered = Object.keys(res).filter(runtime => state(res, runtime) !== 'ok');
      silent = [...silent.filter(runtime => !(runtime in res)), ...unanswered];
      installed = { ...before, ...res };
      // One that could not be asked keeps what it held. One that is gone from PATH can manage nothing, so its tools go.
      const kept = unanswered.filter(runtime => state(res, runtime) === 'unknown' && state(before, runtime) === 'ok');
      for (const runtime of kept) installed[runtime] = before[runtime];
      const done = waiting.filter(seen);
      waiting = waiting.filter(w => !done.includes(w));
      const removed = done.filter(w => w.action === 'remove' && !silent.includes(w.runtime) && !allHeld(installed).some(t => about(w, t)));
      const lost = unanswered.filter(runtime => state(res, runtime) === 'missing' && state(before, runtime) === 'ok');
      drawInstalled([
        ...removed.map(w => `${w.label} is not installed any more.`),
        ...lost.map(runtime => `${runtime} was not found on PATH.`),
        ...unanswered.filter(runtime => kept.includes(runtime) || (res[runtime] && res[runtime].onPath)).map(runtime => `${runtime} could not be asked what is installed.`),
      ]);
      if (list && list.view) list.view.refresh(listModel());
      openPages = openPages.filter(p => p.page.isConnected);
      for (const p of openPages) {
        const focused = p.page.contains(document.activeElement);
        p.redraw();
        if (focused) p.page.querySelector('button')?.focus();
      }
      return true;
    }
    // Coming back is told by main and by the focus. While a read is out the next one waits for it, and one is enough.
    let rereading = false;
    let onceMore = false;
    const reread = async () => {
      if (!waiting.length) return;
      if (rereading) { onceMore = true; return; }
      rereading = true;
      try { do { onceMore = false; await readInstalled(); } while (onceMore && waiting.length); } finally { rereading = false; }
    };
    window.addEventListener('focus', reread, { signal });
    if (window.api && typeof window.api.onSettingsBack === 'function') {
      const stop = window.api.onSettingsBack(reread);
      if (typeof stop === 'function') signal.addEventListener('abort', stop, { once: true });
    }

    // The servers of this machine, there only while there is one: a tool installed from here, or one a project names.
    // It does not depend on the registry, so it stays usable when that does not answer.
    let installedView = null;
    const toolKey = (t) => `${t.runtime}:${toolId(t)}`;
    const servers = () => allHeld(installed).filter(t => t.known).sort((x, y) => x.name.localeCompare(y.name) || x.runtime.localeCompare(y.runtime));
    const usedWords = (n) => (n ? `used by ${n} ${n === 1 ? 'project' : 'projects'}` : 'not used by a project');
    const installedModel = () => ({
      filterPlaceholder: 'Filter the installed servers',
      sections: [{ title: 'Installed', rows: servers() }],
      rowKey: toolKey,
      rowLabel: toolLabel,
      rowMeta: (t) => [t.runtime, t.version, usedWords(projectsOf(t).length)].filter(Boolean).join(' · '),
      renderDetail: (row, container) => {
        const pageMsg = node('div', 'settings-hint sv-mcp-form-msg');
        pageMsg.setAttribute('aria-live', 'polite');
        openPage(container, pageMsg, (page) => {
          const t = allHeld(installed).find(x => toolKey(x) === toolKey(row));
          if (!t) return false;   // the kit has gone back to the list, whose line says what happened
          page.replaceChildren(...heldLines(t, pageMsg, signal, (action, tool) => manage(action, tool, pageMsg)));
          return waiting.some(w => about(w, t));
        });
      },
    });
    function drawInstalled(news) {
      installedMsg.textContent = news.join(' ');
      const focused = installedHost.contains(document.activeElement);
      if (installedView) installedView.refresh(installedModel());
      else if (servers().length) installedView = window.pluginsKit.mountView(installedHost, installedModel());
      installedHost.hidden = !servers().length;
      // The page of a server that is gone closes; the focus it held goes to what is left.
      if (focused && !installedHost.contains(document.activeElement)) (installedHost.querySelector('.plugins-row-open') || input).focus();
    }

    /** Hand one request to main, after the question. `w` is what to wait for. */
    async function handOver(request, w, pageMsg) {
      let res = null;
      try { res = await window.api.runMcpPackage({ ...request, projectPath: (opts && opts.projectPath) || null }); } catch { res = null; }
      if (signal.aborted) return;
      if (res && res.ok === true) {
        waiting = waiting.filter(x => toolKey(x) !== toolKey(w));
        waiting.push({ ...w, until: Date.now() + WATCH_MS });
        pageMsg.textContent = HANDED_OVER;
        for (const p of openPages) if (p.page.isConnected) p.redraw();
      } else {
        pageMsg.textContent = res && typeof res.reason === 'string' ? res.reason : 'The terminal tab could not be opened.';
      }
    }
    const STEPS_ASIDE = 'This window steps aside for the terminal tab. Open the same settings again to go on where you were.';

    /** Ask, then have main type the command into a terminal tab. The words name what the user is about to run. */
    async function install(r, p, c, pageMsg) {
      const yes = await window.showControlDialog({
        title: `Install ${p.identifier}?`,
        message: `This is third-party code that Switchboard has not reviewed. ${c.runtime === 'npm' ? 'Its install scripts run at once, with your rights.' : 'It runs with your rights.'} ${STEPS_ASIDE}`,
        details: [
          { label: 'Server', value: registryLabel(r) },
          { label: 'Package', value: `${p.identifier} (${p.registry === 'npm' ? 'npm' : 'PyPI'})` },
          { label: 'Source, as its publisher states it', value: r.source || 'not stated' },
          { label: 'Licence', value: r.licence || 'not stated' },
          { label: 'Command', value: c.install },
        ],
        confirmLabel: 'Install',
        initialFocus: 'cancel',
        tone: 'warning',
      });
      if (yes !== true || signal.aborted) return;
      await handOver({ action: 'install', runtime: c.runtime, identifier: p.identifier }, { action: 'install', runtime: c.runtime, name: p.identifier }, pageMsg);
    }

    /** Update or remove one installed tool. Read once more first: who uses it is what the question is about. */
    let managing = false;
    async function manage(action, tool, pageMsg) {
      if (managing) { pageMsg.textContent = 'Still reading who uses a server. Try again in a moment.'; return; }
      managing = true;
      try { await askAndHandOver(action, tool, pageMsg); } finally { managing = false; }
    }
    async function askAndHandOver(action, tool, pageMsg) {
      pageMsg.textContent = 'Reading who uses it…';
      const fresh = await readInstalled(tool.runtime);
      if (signal.aborted) return;
      if (fresh && !silent.includes(tool.runtime) && !allHeld(installed).some(x => toolKey(x) === toolKey(tool))) installedMsg.textContent = `${toolLabel(tool)} is not installed any more.`;
      if (!pageMsg.isConnected) return;   // left by the user, or closed with its server: nothing is asked any more
      pageMsg.textContent = '';
      if (!fresh || silent.includes(tool.runtime)) { pageMsg.textContent = `${tool.runtime} could not be asked. Try again.`; return; }
      const t = allHeld(installed).find(x => toolKey(x) === toolKey(tool));
      if (!t || typeof t[action] !== 'string') return;
      const running = projectsOf(t).reduce((n, p) => n + (p.sessions > 0 ? p.sessions : 0), 0);
      const word = action === 'update' ? 'Update' : 'Remove';
      const yes = await window.showControlDialog({
        title: `${word} ${toolLabel(t)}?`,
        message: [
          action === 'update' ? 'This takes the newest version, third-party code that Switchboard has not reviewed.'
            : projectsOf(t).length ? 'The entries in the projects stay and may no longer start.' : 'This removes it from this machine.',
          running ? `${sessionWords(running)} may still use it.` : '',
          window.api.platform === 'win32' ? 'Stop whatever still uses it first: Windows does not replace or delete files in use.' : '',
          STEPS_ASIDE,
        ].filter(Boolean).join(' '),
        details: [
          { label: 'Installed', value: `${t.runtime}${t.version ? `, version ${t.version}` : ''}` },
          { label: 'Used by, as far as Switchboard knows', value: projectWords(t) || 'no project' },
          { label: 'Command', value: t[action] },
        ],
        confirmLabel: word,
        initialFocus: 'cancel',
        tone: action === 'remove' ? 'danger' : 'warning',
      });
      if (yes !== true || signal.aborted) return;
      await handOver({ action, runtime: t.runtime, identifier: toolId(t) }, { action, runtime: t.runtime, id: toolId(t), name: t.name, label: toolLabel(t), version: t.version }, pageMsg);
    }

    /** Load the first page for `term` ('' = the whole list), or with `more` the next page of what is shown. */
    async function load(term, more) {
      if (signal.aborted || !window.api || typeof window.api.searchMcpRegistry !== 'function') return;
      const mine = ++addonSearchSeq;
      asked = true;
      // One request at a time from here: the button waits, or goes when what it belongs to is being replaced.
      const button = below.querySelector('button');
      if (more) button.disabled = true;
      else below.replaceChildren();
      rMsg.textContent = more || !String(term).trim() ? 'Loading…' : 'Searching…';
      let res = null;
      try { res = await window.api.searchMcpRegistry(term, more ? list.cursor : undefined); } catch { res = null; }
      if (signal.aborted || mine !== addonSearchSeq || !host.isConnected) return;
      if (more) button.disabled = false;
      if (!res || res.ok !== true || !Array.isArray(res.results)) {
        rMsg.textContent = res && typeof res.reason === 'string' ? res.reason : SEARCH_FAILED;
        if (more) return;   // the rows and the button to try again stay
        list = null;
        results.textContent = '';
        below.replaceChildren(cardButton('Try again', () => load(term), signal));
        return;
      }
      const hits = res.results.filter(r => r && typeof r.name === 'string');
      const before = more ? list.rows : [];
      // Keyed by position as well as name: the registry is outside input and may list one name twice.
      const rows = before.concat(hits.map((r, i) => ({ r, key: (before.length + i) + ':' + r.name })));
      const cursor = typeof res.cursor === 'string' ? res.cursor : '';
      rMsg.textContent = !rows.length ? 'No servers found.'
        : res.from === 'official' ? 'GitHub\'s registry did not answer. These come from the official MCP Registry.' : '';
      if (more) {
        Object.assign(list, { rows, cursor });
      } else {
        list = { term: String(term).trim(), rows, cursor, view: null };
        results.textContent = '';
      }
      if (list.view) list.view.refresh(listModel());
      else if (rows.length) list.view = window.pluginsKit.mountView(results, listModel());
      if (!cursor) below.replaceChildren();
      else if (!more) below.replaceChildren(cardButton('Show more', () => load(list.term, true), signal));
    }
  }

  window.settingsExternalMcp = { SETTING_KEY, PRUNE_KEY, sectionHtml, bind, read, check, reasonSentence, factLines, rowStateWords, bindAddons, openSeeded, fillPicker, pickableProjects };
})();
