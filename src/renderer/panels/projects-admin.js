// Projects-admin tab (#32) — a large-viewport table of ALL projects with per-project
// management: per-backend trust, hidden, favorite, manual-mode allowlist, rename (display
// name), remap, remove. The Info column is whatever each backend declares per project
// (projectMeta.getMany, #211) — this file names no backend and knows no column. Classic
// <script> module (no framework), same pattern as plans-memory-view.js / stats-view.js.
//
// Depends on globals: escapeHtml, formatDate (utils.js), hideAllViewers (plans-memory-view.js),
// showControlDialog, showControlToast (control-dialogs.js), window.api (preload).

(function () {
  const viewer = document.getElementById('projects-viewer');

  let data = [];         // rows from get-projects-admin
  let autoAdd = true;    // whether project auto-add is on (allowlist irrelevant then)
  let trustable = [];    // the backends that HAVE a per-project trust gate (#171), one per CLI: Claude, Codex, Pi — not Hermes
  let metaBackends = []; // the backends that keep a per-project config/meta store (#211): [{id,label,removeLabel}]
  let filter = '';       // search substring (lowercased)
  // Which rows the table on screen was drawn with an indent, keyed by path (#595). Whether a worktree is
  // drawn under its parent is a fact about the ORDER, and `refreshRow` swaps one `<tr>` into a table it
  // did not build — so it reads what was drawn rather than deriving it again from a `data` array it has
  // just replaced. Recomputing there answers about a row set the user is not looking at.
  let groupedNow = new Map();
  let unlistedOnly = false;  // show only projects that have sessions but are not on the list (#183)

  function shortName(p) {
    return String(p || '').split(/[\\/]/).filter(Boolean).slice(-2).join('/') || p || '';
  }

  // What a WORKTREE row is called, and whose sub-unit it says it is (#595).
  //
  // `shortName` takes the last two segments, so a worktree read `worktrees/<name>` — not its own
  // project's name, not a hint that it belongs to one, and identical for two worktrees of two different
  // projects that happen to share a name. The manager is where a project is hidden, renamed, remapped or
  // removed, so that ambiguity sits on exactly the surface where acting on the wrong row costs the most.
  //
  // The parent is named in the cell whenever the row is NOT drawn under it — a search filter that matches
  // the child and not the parent, the "Not on the list" chip, or a parent with no row of its own (in
  // manual mode a worktree can be listed while its project is not). Under its parent the indentation says
  // it instead, and repeating the name there would be noise on the common case.
  //
  // `nestUnder` (the row that is actually here, canonically matched) and `worktreeRoot` (the raw path,
  // there whether or not a row is) both come from `buildProjectsAdmin`, so this asks the same question
  // the sidebar's nesting does and cannot drift from it.
  function worktreeName(row) {
    const label = typeof worktreeLabelOf === 'function' ? worktreeLabelOf(row.projectPath) : null;
    if (label) return label;
    // A worktree main recognised by its `.git` file (#757) whose checkout is gone is not in the sidebar's
    // payload (unless a task worked there, #900), so this window's copy of the helper may never have heard of it.
    // Main says it is one (`worktreeRoot`);
    // its own folder name is what the sidebar called it.
    if (row.worktreeRoot) return String(row.projectPath).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    return shortName(row.projectPath);
  }

  function parentName(row) {
    const parentRow = row.nestUnder ? findRow(row.nestUnder) : null;
    if (parentRow) return parentRow.displayName || shortName(parentRow.projectPath);
    return shortName(row.worktreeRoot);
  }

  // The per-project cost/MCP/token formatting used to live here — it was Claude's meta rendered by the
  // core renderer. Since #211 each backend hands back display-ready meta columns (projectMeta.getMany),
  // so the renderer just joins their values (rowHtml) and formats nothing backend-specific itself.

  function fmtDate(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      // formatDate (utils.js) expects a Date object, not a string.
      return typeof formatDate === 'function' ? formatDate(d) : d.toLocaleString();
    } catch { return ''; }
  }

  function matches(row) {
    // Opened from the sidebar's "not on your list" notice (#183): show only those projects, so the one
    // the user came here for is not a needle in the full table.
    if (unlistedOnly && (row.inAllowlist || !row.sessionCount)) return false;
    if (!filter) return true;
    return (row.displayName || '').toLowerCase().includes(filter)
      || (row.projectPath || '').toLowerCase().includes(filter);
  }

  // Trust is per BACKEND (#171). It used to be one button that said "Trusted" and wrote Claude's config
  // — so Codex, which has its own "Do you trust this directory?" gate in its own config, kept asking.
  // One chip per backend that HAS such a gate; Pi and Hermes have none and appear here at all.
  function trustCell(row) {
    if (!trustable.length) return '<span class="pa-trust-na">—</span>';
    return trustable.map(b => {
      const state = row.trust ? row.trust[b.id] : null;
      const cls = state === true ? 'pa-trust-on' : (state === false ? 'pa-trust-off' : 'pa-trust-na');
      const label = state === true ? 'Trusted' : (state === false ? 'Untrusted' : 'Not asked');
      // Where the answer is kept, when the backend says it is not this row's own (#627).
      const described = row.trustScope ? row.trustScope[b.id] : null;
      const where = !described || described.scope === 'own' || !described.gate ? ''
        : (described.scope === 'inherited' ? ` (through ${described.gate})` : ` (kept for the repository at ${described.gate})`);
      return `<button class="pa-toggle pa-trust-chip ${cls}" data-action="trust" data-backend="${escapeHtml(b.id)}"`
        + ` title="${escapeHtml(b.label)}: ${label}${escapeHtml(where)} — click to toggle">${escapeHtml(monogramOf(b.id))}</button>`;
    }).join('');
  }

  // Which backends actually have sessions in this project. The manager showed a Claude-and-Codex project
  // exactly like a Claude one — `session_cache.backendId` knew all along.
  function backendsCell(row) {
    const ids = row.backends || [];
    if (!ids.length) return '<span class="pa-trust-na">—</span>';
    return ids.map(id =>
      `<span class="pa-backend-badge backend-${escapeHtml(id)}" title="${escapeHtml(labelOf(id))}">${escapeHtml(monogramOf(id))}</span>`
    ).join('');
  }

  function backendMeta(id) {
    try { return (window._backendsById || {})[id] || null; } catch { return null; }
  }
  function monogramOf(id) {
    const b = backendMeta(id);
    return (b && b.monogram) || String(id).slice(0, 2);
  }
  function labelOf(id) {
    const b = backendMeta(id);
    return (b && b.label) || id;
  }

  function boolToggle(action, on, onLabel, offLabel, title) {
    const cls = on ? 'pa-toggle-on' : 'pa-toggle-off';
    return `<button class="pa-toggle ${cls}" data-action="${action}" title="${escapeHtml(title)}">${on ? onLabel : offLabel}</button>`;
  }

  // The same warning triangle the sidebar shows for an unavailable project (#135),
  // and it re-checks on click like that one does — this is where the user decides
  // between remap and delete, so "the drive was merely unmounted" has to be one
  // click away, not a dead text badge.
  // A worktree says one thing more (#757): while its checkout is missing the sidebar leaves it out (a task's stays, #900), and this
  // row is where it can still be found. Its history is kept; it comes back when the folder does.
  function missingIcon(isWorktree) {
    const title = isWorktree
      ? 'Checkout missing — the sidebar leaves it out while its project is there and nothing runs in it, unless a task worked there; its history is kept. Click to re-check'
      : 'Unavailable — click to re-check (e.g. after mounting the drive)';
    return '<button type="button" class="pa-missing-icon" data-action="recheck" title="' + title + '" aria-label="Unavailable — re-check"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></button>';
  }

  // An eye, like Favorite's star — a glyph, not a sentence. The cell used to spell out "Hidden"/"Visible"
  // and hang an "auto" badge next to it: three words in a column that answers a yes/no question, in a
  // table that already says everything else in one symbol.
  //
  // Auto-hidden is a THIRD state, not a footnote on the second (#167): the machine hid it because it went
  // stale, and activity brings it back by itself — which a hide the user made never does. So it gets its
  // own eye (dashed, dimmer), not a badge bolted onto the same one.
  const EYE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

  // Hiding is a property of a LISTED project. A project that is not on the list is not hidden — it is
  // simply not there, and offering the toggle would write a flag that nothing shows and nothing clears
  // (and that would ambush the user the day discovery registers the project). Use the "Listed" toggle.
  function hiddenCell(row) {
    // A WORKTREE is the exception, and the only one. It carries no registration by design — it is a
    // sub-unit of its project, and its visibility is the project's — and it can still be hidden on its
    // own, from its header in the sidebar. Gating this cell on `registered` alone therefore showed a
    // dash for the one row that CAN be hidden, and a hidden worktree draws no header any more: this cell
    // is the only way back. It was a one-way door for as long as the two disagreed.
    if (!row.registered && !row.worktreeRoot) {
      return '<span class="pa-dash" title="Not on the project list, so there is nothing to hide. Put it on the list first — see Listed.">—</span>';
    }

    // The same pill the Favorite and Listed toggles sit in — only the content is a glyph instead of a
    // word. Each state says what it MEANS, not just what it is: what brings the project back is the
    // whole difference between the three, and it is the thing a user cannot guess.
    let cls = 'pa-toggle pa-eye pa-eye-shown';
    let icon = EYE;
    let title = row.worktreeRoot
      ? 'Shown in the sidebar, nested under the project it belongs to.\n\nClick to hide just this worktree. '
        + 'It is a sub-unit of its project, so hiding the PROJECT hides it too — this only hides the one worktree.'
      : 'Shown in the sidebar.\n\nClick to hide it: it stays on the list and its sessions keep being '
        + 'indexed, you just stop seeing it. Useful for a project you are done with but do not want to remove.';
    let label = 'Shown — click to hide';

    if (row.autoHidden) {
      cls = 'pa-toggle pa-eye pa-eye-auto';
      icon = EYE_OFF;
      title = 'Hidden AUTOMATICALLY — nothing has happened here for a while (Settings → auto-hide).\n\n'
        + 'It un-hides itself the moment you work in it again. Click to bring it back now.';
      label = 'Hidden automatically (inactive) — click to show';
    } else if (row.hidden) {
      cls = 'pa-toggle pa-eye pa-eye-hidden';
      icon = EYE_OFF;
      title = 'Hidden BY YOU — and it stays hidden: new sessions here do NOT bring it back. That is the '
        + 'point of hiding.\n\nClick to show it again.';
      label = 'Hidden — click to show';
    }

    return `<button type="button" class="${cls}" data-action="hidden" title="${escapeHtml(title)}" aria-label="${escapeHtml(label)}">${icon}</button>`;
  }

  // On the list, or not — in BOTH modes (#167). It used to appear only in manual mode, because the list
  // was a derivation and this was a subtractive filter over it; a project with a config but no sessions
  // was badged `config-only` and there was no control anywhere to put it in the sidebar.
  //
  // A tick, filled or hollow — the same shape either way, exactly as Favorite is ★ and ☆. It said "On" /
  // "Off" before, which is a switch with no subject: on WHAT? Every other column in this row shows a
  // STATE (a star, an eye, a backend's initial); this one showed that something, somewhere, was enabled.
  const TICK_ON = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-1.2 14.6L6.6 12.4 8 11l2.8 2.8L16 8.6l1.4 1.4-6.6 6.6z"/></svg>';
  const TICK_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.2l2.4 2.4 4.6-5"/></svg>';

  function listedCell(row) {
    const on = !!row.inAllowlist;
    const title = on
      ? 'On Switchboard\'s project list.\n\nClick to REMOVE it: it leaves the list and its cached sessions '
        + 'are cleared. No transcript is deleted — they stay on disk. A NEW session in this folder brings '
        + 'the project back, with all of its history. The old sessions alone do not.'
      : 'NOT on the list, so Switchboard ignores it.\n\nClick to add it — even if it has no sessions at all '
        + '(a project you are about to start work in).';
    const label = on ? 'On the list — click to remove' : 'Not on the list — click to add';
    const cls = on ? 'pa-toggle pa-tick pa-tick-on' : 'pa-toggle pa-tick pa-tick-off';

    return `<button type="button" class="${cls}" data-action="allowlist" title="${escapeHtml(title)}" aria-label="${escapeHtml(label)}">${on ? TICK_ON : TICK_OFF}</button>`;
  }

  // The branch glyph the sidebar's worktree header already uses, so one shape means one thing in both
  // places. Small enough to sit on the name line rather than take a column of its own.
  const BRANCH = '<svg class="pa-branch" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8c0-2.76-2.46-5-5.5-5S2 5.24 2 8h2l1-1 1 1h4"/><path d="M13 7.14A5.82 5.82 0 0 1 16.5 6c3.04 0 5.5 2.24 5.5 5h-3l-1-1-1 1h-3"/><path d="M5.89 9.71c-2.15 2.15-2.3 5.47-.35 7.43l4.24-4.25.7-.7.71-.71 2.12-2.12c-1.95-1.96-5.27-1.8-7.42.35"/><path d="M11 15.5c.5 2.5-.17 4.5-1 6.5h4c2-5.5-.5-12-1-14"/></svg>';

  // `grouped` says whether this row is being drawn directly under its parent's. It is a property of the
  // ORDER, not of the row, so `rowsHtml` works it out and `refreshRow` re-derives it before swapping a
  // single `<tr>` — otherwise a re-checked worktree would lose its indentation, or gain a parent name
  // that is redundant beside the row above it.
  function rowHtml(row, grouped) {
    const isWorktree = !!row.worktreeRoot;
    const name = row.displayName || (isWorktree ? worktreeName(row) : shortName(row.projectPath));
    const of = isWorktree && !grouped
      ? `<span class="pa-of" title="This is a worktree — a sub-unit of that project.">in ${escapeHtml(parentName(row))}</span>`
      : '';
    // `pa-worktree` is the row's KIND and carries no styling of its own — the glyph and the label already
    // say it. It is what a re-check, a test or a future rule can select a worktree row by, whether or not
    // this particular render drew it under its parent; `pa-worktree-nested` is the indent, and only that.
    const rowClass = [row.missing ? 'pa-missing' : '', isWorktree ? 'pa-worktree' : '', grouped ? 'pa-worktree-nested' : '']
      .filter(Boolean).join(' ');
    const allowCol = `<td class="pa-center">${listedCell(row)}</td>`;
    // The info cell is whatever the backends declare per project (#211): each row.meta[backendId] is an
    // array of display-ready { value } columns. The renderer names no backend and knows no column — it
    // joins the values a backend chose to expose (Claude: MCP / tools / last cost). A backend that
    // declares none contributes nothing here rather than blank Claude fields.
    const info = Object.keys(row.meta || {})
      .flatMap(bid => (row.meta[bid] || []).map(c => c.value))
      .filter(Boolean)
      .join(' · ');
    // On a worktree row this button opens the PROJECT's settings — `settingsQuery` resolves through
    // `settingsOwnerPath` (#593), because a worktree carries no settings of its own. Correct, and still a
    // button that acts on a different row than the one it sits in, so it names whose settings it opens.
    // The settings screen says the same thing once it is open; this is the half that reaches the user
    // BEFORE the click. `parentName` is the same answer the `in <project>` cell gives, so the two cannot
    // disagree about which project a worktree belongs to.
    //
    // Rename beside it is deliberately NOT relabelled: it writes against the worktree's own key, because a
    // display name is identity and renaming a worktree must not rename its project.
    const settingsTitle = isWorktree
      ? `Open the settings of ${parentName(row)} — a worktree has none of its own`
      : "Open this project's settings";
    // Remove is not offered on a worktree row, because three of the four things it does there are wrong.
    // Measured against `removeProject` (`src/projects/projects.js`): the live-session refusal works; the
    // tombstone it writes has NO effect, because `resolveVisible` asks a worktree only about `hidden` /
    // `autoHidden` and a removal clears both, so the walk goes on to the project and that is visible; the
    // cached rows it clears come back on the next cold scan, since the transcripts are still on disk; and
    // `deleteSetting('project:<path>')` takes the worktree's OWN display name with it, which is the one
    // effect that no rescan restores — a worktree is renamed against its own key on purpose (#586).
    // So the row came back within the sweep's 30 s floor, wearing its path instead of its name.
    //
    // What it takes away, and it is not nothing: the Remove dialog was also the only place to delete a
    // worktree's transcripts per backend, and THAT half worked. The project's settings screen is not a
    // substitute — it resolves to the project (#593), so it would delete the project's history.
    // Hide (the sidebar's worktree header) and "Delete worktree from disk" beside it are what remain.
    //
    // A worktree whose checkout is GONE gets Delete instead (#679): the "Clean up missing" flow for this one
    // row, which deletes the history and the config entry — the two things that really take a worktree off
    // the list — and writes no tombstone, which is the part Remove got wrong. A present worktree still has
    // nothing here; its way out is the sidebar's "Delete worktree from disk".
    const actions = isWorktree
      ? (row.missing ? '<button data-action="delete-missing" class="pa-danger" title="Its checkout is gone: delete its history and config entry so it leaves the list">Delete</button>' : '')
      : '<button data-action="remove" class="pa-danger" title="Remove from Switchboard (off the list, cached sessions cleared)">Remove</button>';
    return `
      <tr data-path="${escapeHtml(row.projectPath)}" class="${rowClass}">
        <td class="pa-name">
          ${row.missing ? missingIcon(isWorktree) : ''}
          <div class="pa-name-main">
            ${isWorktree ? BRANCH : ''}<span class="pa-name-text" title="${escapeHtml(row.projectPath)}">${escapeHtml(name)}</span>
            ${of}
            ${row.configOnly ? '<span class="pa-badge" title="Known only to a backend\'s own config, with no Switchboard sessions">config-only</span>' : ''}
            <div class="pa-path">${escapeHtml(row.projectPath)}</div>
          </div>
        </td>
        <td class="pa-center">${row.sessionCount || 0}</td>
        <td class="pa-center">${backendsCell(row)}</td>
        <td class="pa-nowrap">${escapeHtml(fmtDate(row.lastActivity))}</td>
        <td class="pa-info">${escapeHtml(info)}</td>
        <td class="pa-center">${trustCell(row)}</td>
        <td class="pa-center">${hiddenCell(row)}</td>
        <td class="pa-center">${boolToggle('favorite', !!row.favorite, '★', '☆', row.favorite
          ? 'A favourite: it sits at the top of the sidebar, ahead of every other project.\n\nClick to remove it from the favourites.'
          : 'Click to make it a favourite — favourites are pinned to the top of the sidebar, ahead of every other project.')}</td>
        ${allowCol}
        <td class="pa-actions">
          <button data-action="settings" title="${escapeHtml(settingsTitle)}">Settings</button>
          <button data-action="rename" title="Rename (display name)">Rename</button>
          <button data-action="remap" title="Remap to another folder">Remap</button>
          ${actions}
        </td>
      </tr>`;
  }

  // Put each worktree directly after the project it belongs to (#595). An HTML table cannot nest rows, so
  // this is ordering plus indentation rather than real nesting — which is what keeps the `<tbody>` flat,
  // and `refreshRow`'s single-`<tr>` swap and the delegated `data-path` handler untouched.
  //
  // Only worktrees move. The panel had no ordering at all — the row order is the insertion order of the
  // map `buildProjectsAdmin` fills — and a full sort would have reordered every row in the table to
  // group the handful that needed it. Pulling the children out and re-inserting them leaves every
  // project exactly where it was.
  //
  // A worktree whose parent is not in the filtered set stays where it was and names its parent in the
  // cell instead. That covers all three ways the grouping tears: a search that matches one and not the
  // other, the "Not on the list" chip, and a parent that has no row at all.
  //
  // Returns [row, grouped] pairs, because whether a row is drawn under its parent is a fact about this
  // ORDER and `rowHtml` cannot work it out from the row alone.
  function groupWorktrees(rows) {
    const present = new Set(rows.map(r => r.projectPath));
    const children = new Map(); // parent path -> [worktree row, ...]
    for (const r of rows) {
      if (!r.nestUnder || !present.has(r.nestUnder)) continue;
      if (!children.has(r.nestUnder)) children.set(r.nestUnder, []);
      children.get(r.nestUnder).push(r);
    }
    for (const list of children.values()) {
      list.sort((a, b) => worktreeName(a).localeCompare(worktreeName(b)));
    }
    const nested = new Set([].concat(...[...children.values()]));
    const out = [];
    for (const r of rows) {
      if (nested.has(r)) continue;                       // drawn under its parent, below
      out.push([r, false]);
      for (const child of children.get(r.projectPath) || []) out.push([child, true]);
    }
    return out;
  }

  // Just the table rows for the current filter. Split out so a filter keystroke
  // can refresh only the <tbody> — a full re-render would replace the search
  // input element and steal its focus mid-typing.
  function rowsHtml() {
    const rows = groupWorktrees(data.filter(matches));
    groupedNow = new Map(rows.map(([row, grouped]) => [row.projectPath, grouped]));
    return rows.length
      ? rows.map(([row, grouped]) => rowHtml(row, grouped)).join('')
      : `<tr><td colspan="11" class="pa-empty">No projects match.</td></tr>`;
  }

  function render() {
    // The two columns answer DIFFERENT questions, and confusing them is what this feature was built to
    // stop (#167): "Listed" is whether the project exists for Switchboard at all; "Hidden" is whether you
    // want to look at it. So each header says what the column is FOR, not what it toggles.
    const allowHeader = '<th title="Is this project on Switchboard\'s list at all?'
      + '&#10;&#10;Off = removed: it leaves the list and its cached sessions are cleared — but no transcript is deleted.'
      + ' A NEW session in that folder brings the project back with its full history; the old sessions alone do not.'
      + '&#10;&#10;A project can be on the list with NO sessions at all — add one before you start working in it.">Listed</th>';
    viewer.innerHTML = `
      <div class="pa-header">
        <span class="pa-title">Projects</span>
        <input type="text" class="pa-search" placeholder="Filter projects…" value="${escapeHtml(filter)}">
        ${unlistedOnly ? '<button type="button" class="pa-chip" data-action="clear-unlisted" title="Showing only projects that have sessions but are not on the list. Click the tick under “Listed” to add one.">Not on the list &times;</button>' : ''}
        <span class="pa-mode">${autoAdd ? 'Auto-add: on' : 'Manual mode'}</span>
        <span class="pa-cleanup-slot">${cleanupButtonHtml()}</span>
        <button class="pa-add" data-action="add">+ Add project</button>
        <button class="pa-refresh" data-action="refresh" title="Reload">⟳</button>
        <button class="viewer-header-close" data-close-admin title="Close (Esc)" aria-label="Close">&times;</button>
      </div>
      <div class="pa-table-wrap">
        <table class="pa-table">
          <thead>
            <tr>
              <th>Project</th><th>Sessions</th><th title="Which backends have sessions in this project">Backends</th><th>Last activity</th>
              <th title="What each backend knows about this project — e.g. MCP servers, allowed tools, and what its last session cost">Info</th>
              <th title="Trust is per backend — each keeps it in its own config">Trust</th><th title="Do you want to SEE this project? It stays on the list either way, and its sessions keep being indexed — hiding is about the sidebar, not about the data.&#10;&#10;A hide you make yourself STAYS: new sessions here do not bring it back, only you do.&#10;&#10;A dashed, blue eye means the app hid it because it went stale — that one un-hides itself as soon as you work in the project again.">Hidden</th><th title="A favourite is pinned to the top of the sidebar, ahead of every other project — however old it is.">Favorite</th>${allowHeader}
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml()}
          </tbody>
        </table>
      </div>`;

    const search = viewer.querySelector('.pa-search');
    if (search) {
      // Update only the tbody so the input keeps focus and caret while typing.
      search.addEventListener('input', () => {
        filter = search.value.trim().toLowerCase();
        const tbody = viewer.querySelector('.pa-table tbody');
        if (tbody) tbody.innerHTML = rowsHtml();
      });
    }
  }

  let loadInFlight = null;
  function load() {
    loadInFlight = loadNow();
    return loadInFlight.finally(() => { loadInFlight = null; });
  }

  async function loadNow() {
    // Set by the sidebar's "not on your list" notice (#183) right before it switches to this tab.
    // Consumed once: opening the manager again shows everything, as it always did.
    if (window._paUnlistedOnly) {
      unlistedOnly = true;
      window._paUnlistedOnly = false;
    }
    viewer.innerHTML = '<div class="pa-loading">Loading projects…</div>';
    try {
      const res = await window.api.getProjectsAdmin();
      if (!res || res.error) {
        viewer.innerHTML = `<div class="pa-loading">Error: ${escapeHtml(res && res.error || 'unknown')}</div>`;
        return;
      }
      data = res.projects || [];
      autoAdd = res.autoAdd !== false;
      trustable = res.trustable || [];
      metaBackends = res.metaBackends || [];
      render();
    } catch (err) {
      viewer.innerHTML = `<div class="pa-loading">Error: ${escapeHtml(err.message)}</div>`;
    }
  }

  // The answer to a `projects-changed` push while the table is on screen (#672). A running session pushes
  // on transcript writes — every few seconds with several sessions working — and `load()` answered each
  // one with the "Loading…" placeholder and a full rebuild: the table flashed, scrolled back to the top,
  // took the caret out of the search box and threw away a half-typed rename. This reads the same answer and morphs only the `<tbody>`, keyed by row
  // path, so the header, the search box and the scroll position survive and an unchanged row is left
  // alone. A project that appeared or went away is still a row morphdom adds or removes, which is what
  // #382 added the reload for. No table on screen yet: a `load()` still out will show the fresh answer by itself, an error
  // screen gets the ordinary `load()`.
  let quietInFlight = null;
  let quietAgain = false;
  async function refreshQuietly() {
    // Pushes that land while a read is in flight collapse into one more read after it.
    if (quietInFlight) { quietAgain = true; return quietInFlight; }
    quietInFlight = (async () => {
      do {
        quietAgain = false;
        await refreshOnce();
      } while (quietAgain && getComputedStyle(viewer).display !== 'none');
    })();
    try { await quietInFlight; } finally { quietInFlight = null; }
  }

  async function refreshOnce() {
    const tbody = viewer.querySelector('.pa-table tbody');
    if (loadInFlight) return;
    if (!tbody || typeof morphdom !== 'function') { await load(); return; }
    let res;
    try {
      res = await window.api.getProjectsAdmin();
    } catch {
      return; // a background refresh has nobody to tell; the next push or ⟳ tries again
    }
    if (!res || res.error) return;
    data = res.projects || [];
    const wasAutoAdd = autoAdd;
    autoAdd = res.autoAdd !== false;
    trustable = res.trustable || [];
    metaBackends = res.metaBackends || [];
    // The table may have been replaced while the read was out (⟳, a rename commit, Escape).
    const live = viewer.querySelector('.pa-table tbody');
    if (!live) return;
    const next = document.createElement('tbody');
    next.innerHTML = rowsHtml();
    morphdom(live, next, {
      childrenOnly: true,
      getNodeKey: (node) => (node.nodeType === 1 && node.dataset && node.dataset.path) || undefined,
      // A row whose name is being edited is left as it is, like the sidebar's rename (#229).
      onBeforeElUpdated: (fromEl, toEl) => !fromEl.querySelector('.pa-rename-input')
        && !fromEl.isEqualNode(toEl),
    });
    const slot = viewer.querySelector('.pa-cleanup-slot');
    if (slot) {
      const html = cleanupButtonHtml();
      if (slot.innerHTML !== html) slot.innerHTML = html;
    }
    if (wasAutoAdd !== autoAdd) {
      const mode = viewer.querySelector('.pa-mode');
      if (mode) mode.textContent = autoAdd ? 'Auto-add: on' : 'Manual mode';
    }
  }

  // Re-read the project list and swap just this row (#135). A full load() would
  // replace the table with a "Loading…" placeholder and scroll the manager back to
  // the top — heavy-handed for the availability re-check, which only ever changes
  // one row. Falls back to load() when the row is gone or the table isn't built.
  async function refreshRow(path, tr) {
    if (!tr || !tr.parentNode) { await load(); return; }
    let res;
    try {
      res = await window.api.getProjectsAdmin();
    } catch (err) {
      toast('Re-check: ' + err.message);
      return;
    }
    if (!res || res.error) { toast('Re-check: ' + ((res && res.error) || 'unknown')); return; }

    data = res.projects || [];
    autoAdd = res.autoAdd !== false;
    metaBackends = res.metaBackends || metaBackends;

    const fresh = findRow(path);
    if (!fresh) { await load(); return; } // project vanished — the table is stale
    tr.outerHTML = rowHtml(fresh, !!groupedNow.get(fresh.projectPath));
  }

  function toast(msg) {
    if (typeof showControlToast === 'function') showControlToast({ message: msg });
  }

  // Remove dialog with opt-in hard-delete checkboxes (reuses control-dialog CSS).
  // Resolves to { deleteBackends, deleteConfigBackends } on confirm, or null on cancel.
  // The Remove dialog asks WHICH backends' history to delete (#171) and WHICH backends'
  // per-project config entry to drop (#211) — both built from what the backends declare.
  //
  // It used to offer one checkbox — "delete session history on disk" — and clear `~/.claude/projects`.
  // A project's Codex rollouts and Pi transcripts survived it untouched; the user simply stopped seeing
  // them, because the project was hidden in the same breath, and they came back the day it was unhidden.
  //
  // A backend that CANNOT be cleared (Hermes keeps its sessions in a database we may only read) is shown
  // and disabled, with the reason — rather than offered a switch that does nothing.
  async function confirmRemove(path) {
    let backends = [];
    try { backends = await window.api.projectDeletableBackends(path) || []; } catch { backends = []; }

    return new Promise((resolve) => {
      // Per DIALOG, not per file (#503/#505): two Remove clicks land two overlays on the page if the
      // second one comes while the first is still waiting on `projectDeletableBackends`, and a shared id
      // makes the second dialog announce the first one's project.
      const titleId = controlDialogId('pa-remove-title');
      const descId = controlDialogId('pa-remove-desc');
      const detailsId = controlDialogId('pa-remove-details');
      const overlay = document.createElement('div');
      overlay.className = 'control-dialog-overlay';
      const dialog = document.createElement('div');
      dialog.className = 'control-dialog control-dialog-danger';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      // The same promises `showControlDialog` makes (#505): a name, a description, and a keyboard that
      // stays inside. This dialog builds its own markup because the shared one has no shape for a list of
      // per-backend checkboxes — that is no reason for it to announce itself as an unnamed dialog.
      dialog.setAttribute('aria-labelledby', titleId);
      dialog.setAttribute('aria-describedby', `${descId} ${detailsId}`);

      const backendRows = backends.length
        ? backends.map(b => (b.deletable
          ? `<label class="pa-check-row"><input type="checkbox" class="pa-del-backend" data-backend="${escapeHtml(b.id)}">
               Delete ${escapeHtml(b.label)}'s session history <span class="pa-check-note">${b.sessions} session${b.sessions === 1 ? '' : 's'}</span></label>`
          : `<label class="pa-check-row pa-check-disabled"><input type="checkbox" disabled>
               ${escapeHtml(b.label)}'s history cannot be deleted <span class="pa-check-note">${escapeHtml(b.reason || '')}</span></label>`
        )).join('')
        : '<div class="pa-check-note">This project has no cached sessions.</div>';

      // One "delete this backend's config entry" checkbox per backend that keeps a per-project config
      // store (#211) — its label comes from the backend (projectMeta.removeLabel), so the renderer names
      // no backend and no file. Only Claude declares one today; a backend without one adds no checkbox.
      const configRows = metaBackends.map(b =>
        `<label class="pa-check-row"><input type="checkbox" class="pa-del-config" data-backend="${escapeHtml(b.id)}">
           ${escapeHtml(b.removeLabel || `Delete ${b.label}'s per-project config entry`)}</label>`
      ).join('');

      dialog.innerHTML = `
        <div class="control-dialog-kicker">Destructive Action</div>
        <h3 id="${titleId}">Remove project</h3>
        <p id="${descId}">Always hides the project and clears its Switchboard cache. Deleting a
        backend's session history removes those transcripts from disk — that is irreversible.</p>
        <div class="control-dialog-details" id="${detailsId}">
          <div class="control-dialog-detail-row">
            <span class="control-dialog-detail-label">Project</span>
            <span class="control-dialog-detail-value">${escapeHtml(shortName(path))}</span>
          </div>
        </div>
        ${backendRows}
        ${configRows}
        <div class="control-dialog-actions">
          <button type="button" class="control-dialog-cancel">Cancel</button>
          <button type="button" class="control-dialog-confirm">Remove</button>
        </div>`;
      overlay.appendChild(dialog);
      document.body.appendChild(overlay);

      // One implementation of the Tab cycle and the focus hand-back, from control-dialogs.js — a second
      // copy is how the two dialogs would drift. Armed only once the overlay is in the document. Called
      // straight, not behind a `typeof` guard: a page that loads this file without control-dialogs.js has
      // a broken dialog, and silently dropping the trap would hide that instead of showing it
      // (test/dialog-overlay-wiring.test.js keeps the pages honest).
      const releaseFocus = trapControlDialogFocus(overlay, dialog);

      const close = (result) => {
        document.removeEventListener('keydown', onKey);
        overlay.remove();
        resolve(result);
        releaseFocus();
      };
      function onKey(e) { if (e.key === 'Escape' && dialogOfKey(e) === overlay) close(null); }
      dialog.querySelector('.control-dialog-cancel').addEventListener('click', () => close(null));
      dialog.querySelector('.control-dialog-confirm').addEventListener('click', () => close({
        deleteBackends: [...dialog.querySelectorAll('.pa-del-backend:checked')].map(c => c.dataset.backend),
        deleteConfigBackends: [...dialog.querySelectorAll('.pa-del-config:checked')].map(c => c.dataset.backend),
      }));
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
      document.addEventListener('keydown', onKey);
      // Cancel, not Remove: this dialog deletes transcripts, and the keyboard must not open on the button
      // that does it. Same stance as `initialFocus` in the shared dialog (#501).
      dialog.querySelector('.control-dialog-cancel').focus();
    });
  }

  function findRow(path) {
    return data.find(r => r.projectPath === path);
  }

  function missingCount() {
    return data.filter(r => r.missing).length;
  }

  // The header's "Clean up missing (n)", or nothing while every directory is there. In a slot of its own so a
  // quiet refresh can redraw the count without rebuilding the header and the search box in it.
  function cleanupButtonHtml() {
    const n = missingCount();
    return n
      ? `<button class="pa-add pa-cleanup" data-action="cleanup-missing" title="Projects and worktree checkouts whose directory is gone — review them and clean them up in one step">Clean up missing (${n})</button>`
      : '';
  }

  // The "Clean up missing" dialog (#679). `entries` is main's answer (`missingProjects`); `only` narrows it to
  // one row for the per-row Delete. Resolves to the entries to clean up, each with the backends whose history
  // and config entry go, or null on cancel.
  //
  // What starts ticked is the decision in #679: a worktree whose checkout is gone is almost always an agent's
  // finished one, so it and its history are ticked; a top-level project may sit on a drive that is not
  // plugged in, so it starts unticked and says so. Deleting history cannot be undone, and the dialog says that
  // before anything is pressed. Built like `confirmRemove`, and for the same reason: the shared dialog has no
  // shape for a list of switches.
  async function confirmCleanup(entries, { only = null } = {}) {
    const list = only ? entries.filter(e => e.projectPath === only) : entries;
    if (!list.length) {
      // For one row this means main does not list it as missing (yet) — a checkout that vanished after the
      // last sweep has no row there — not that the directory is back.
      toast(only
        ? 'This entry is not on the list of missing directories yet. Reload, then try again.'
        : 'Nothing to clean up — every directory is there.');
      return null;
    }
    const wtEntries = list.filter(e => e.worktree);
    const projectsGone = list.filter(e => !e.worktree);

    const entryHtml = (e, i) => {
      const tick = e.worktree && !e.live;
      const name = e.displayName || (e.worktree ? worktreeName({ projectPath: e.projectPath, worktreeRoot: e.worktreeRoot }) : shortName(e.projectPath));
      const parts = [];
      for (const h of e.history || []) {
        parts.push(h.deletable
          ? `<label class="pa-check-row"><input type="checkbox" class="pa-cl-history" data-backend="${escapeHtml(h.id)}"${tick ? ' checked' : ''}>
               ${escapeHtml(h.label)} history <span class="pa-check-note">${h.sessions} session${h.sessions === 1 ? '' : 's'}</span></label>`
          : `<label class="pa-check-row pa-check-disabled"><input type="checkbox" disabled>
               ${escapeHtml(h.label)} history <span class="pa-check-note">${escapeHtml(h.reason || '')}</span></label>`);
      }
      for (const c of e.config || []) {
        parts.push(`<label class="pa-check-row"><input type="checkbox" class="pa-cl-config" data-backend="${escapeHtml(c.id)}"${tick ? ' checked' : ''}>
             ${escapeHtml(c.removeLabel || `${c.label} config entry`)}</label>`);
      }
      const note = e.live
        ? `<span class="pa-check-note">a session is running in it</span>`
        : (!e.worktree ? '<span class="pa-check-note">the directory may be on a drive that is not connected</span>' : '');
      return `
        <div class="pa-cleanup-entry" data-index="${i}">
          <label class="pa-check-row${e.live ? ' pa-check-disabled' : ''}"><input type="checkbox" class="pa-cl-entry"${tick ? ' checked' : ''}${e.live ? ' disabled' : ''}>
            ${e.worktree ? BRANCH : ''}${escapeHtml(name)} ${note}</label>
          <div class="pa-cleanup-path">${escapeHtml(e.projectPath)}</div>
          ${parts.length ? `<div class="pa-cleanup-parts">${parts.join('')}</div>` : ''}
        </div>`;
    };

    return new Promise((resolve) => {
      const titleId = controlDialogId('pa-cleanup-title');
      const descId = controlDialogId('pa-cleanup-desc');
      const overlay = document.createElement('div');
      overlay.className = 'control-dialog-overlay';
      const dialog = document.createElement('div');
      dialog.className = 'control-dialog control-dialog-danger';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', titleId);
      dialog.setAttribute('aria-describedby', descId);

      let index = 0;
      const group = (title, items) => items.length
        ? `<div class="pa-cleanup-group">${escapeHtml(title)}</div>${items.map(e => entryHtml(e, index++)).join('')}`
        : '';
      const ordered = [...wtEntries, ...projectsGone];
      dialog.innerHTML = `
        <div class="control-dialog-kicker">Destructive Action</div>
        <h3 id="${titleId}">${only ? 'Delete missing entry' : 'Clean up missing projects'}</h3>
        <p id="${descId}">These directories no longer exist. A worktree leaves the list once its history and
        config entry are gone; a project is removed the way Remove removes it. Deleting history removes those
        transcripts from disk — that is irreversible.</p>
        <div class="pa-cleanup-list">
          ${group(`Worktree checkouts (${wtEntries.length})`, wtEntries)}
          ${group(`Projects (${projectsGone.length})`, projectsGone)}
        </div>
        <div class="control-dialog-actions">
          <button type="button" class="control-dialog-cancel">Cancel</button>
          <button type="button" class="control-dialog-confirm">Clean up</button>
        </div>`;
      overlay.appendChild(dialog);
      document.body.appendChild(overlay);
      const releaseFocus = trapControlDialogFocus(overlay, dialog);

      const confirm = dialog.querySelector('.control-dialog-confirm');
      const chosen = () => [...dialog.querySelectorAll('.pa-cleanup-entry')].filter(el => {
        const box = el.querySelector('.pa-cl-entry');
        return box && box.checked && !box.disabled;
      });
      const update = () => {
        const n = chosen().length;
        confirm.textContent = n ? `Clean up (${n})` : 'Clean up';
        confirm.disabled = !n;
      };
      // An entry's own switches are what it deletes, so unticking the entry greys them out rather than
      // leaving three ticked boxes under an entry that will not run.
      dialog.addEventListener('change', (ev) => {
        const entryEl = ev.target.closest('.pa-cleanup-entry');
        if (entryEl && ev.target.classList.contains('pa-cl-entry')) {
          for (const box of entryEl.querySelectorAll('.pa-cleanup-parts input:not([disabled])')) {
            box.closest('.pa-check-row').classList.toggle('pa-check-disabled', !ev.target.checked);
          }
        }
        update();
      });
      for (const el of dialog.querySelectorAll('.pa-cleanup-entry')) {
        const box = el.querySelector('.pa-cl-entry');
        if (box && !box.checked) for (const row of el.querySelectorAll('.pa-cleanup-parts .pa-check-row')) row.classList.add('pa-check-disabled');
      }
      update();

      const close = (result) => {
        document.removeEventListener('keydown', onKey);
        overlay.remove();
        resolve(result);
        releaseFocus();
      };
      function onKey(e) { if (e.key === 'Escape' && dialogOfKey(e) === overlay) close(null); }
      dialog.querySelector('.control-dialog-cancel').addEventListener('click', () => close(null));
      confirm.addEventListener('click', () => close(chosen().map(el => {
        const e = ordered[Number(el.dataset.index)];
        return {
          projectPath: e.projectPath,
          backendIds: [...el.querySelectorAll('.pa-cl-history:checked')].map(c => c.dataset.backend),
          configBackendIds: [...el.querySelectorAll('.pa-cl-config:checked')].map(c => c.dataset.backend),
        };
      })));
      overlay.addEventListener('click', (e) => { if (e.target === overlay) close(null); });
      document.addEventListener('keydown', onKey);
      // Cancel first, as in the Remove dialog (#501): this one deletes transcripts too.
      dialog.querySelector('.control-dialog-cancel').focus();
    });
  }

  // Run the clean-up and say what happened, including what did not (#580): a skipped entry names its reason,
  // and an entry whose kept history can bring it back says so rather than reading as gone for good.
  async function runCleanup(only) {
    const listed = await window.api.missingProjects();
    if (!listed || listed.error) { toast('Clean up: ' + ((listed && listed.error) || 'the list could not be read.')); return; }
    const choice = await confirmCleanup(listed.entries || [], { only });
    if (!choice || !choice.length) return;
    const res = await window.api.cleanupMissingProjects(choice);
    if (!res || res.error) { toast('Clean up: ' + ((res && res.error) || 'nothing was done.')); return; }
    const results = res.results || [];
    const done = results.filter(r => r.ok);
    const skipped = results.filter(r => !r.ok);
    const back = done.filter(r => r.stays).length;
    const configFailed = done.flatMap(r => r.configErrors || []);
    const parts = [`Cleaned up ${done.length} of ${results.length}.`];
    if (back) parts.push(`${back} can come back: kept history, a store folder that is not empty, or a config entry still names ${back === 1 ? 'it' : 'them'}.`);
    if (skipped.length) parts.push('Skipped: ' + skipped.map(r => `${shortName(r.projectPath)} — ${r.error}`).join('; '));
    if (configFailed.length) parts.push('Config: ' + configFailed.join('; '));
    toast(parts.join(' '));
  }

  async function handleAction(action, path, tr, trustBackendId) {
    const row = findRow(path);
    try {
      if (action === 'recheck') {
        await refreshRow(path, tr);
        return;
      }
      if (action === 'trust') {
        if (!row) return;
        // WHICH backend's trust — the chip says so (#171). Claude and Codex each keep their own answer,
        // in their own config; granting one has never granted the other, and the single button used to
        // hide that.
        //
        // So this is the one place a missing id must NOT be guessed. Granting trust bypasses that CLI's
        // own security gate; `|| 'claude'` meant a chip that failed to carry its `data-backend` would
        // silently write CLAUDE's trust — a real permission, for a CLI the user never pointed at, from a
        // rendering bug. There is no chip without a backend today; if one appears, do nothing (#225).
        const bid = trustBackendId;
        if (!bid) return;
        const label = labelOf(bid);
        const next = !(row.trust && row.trust[bid] === true);
        // Where that backend keeps this answer, when it says (#627). 'shared': a repository root every checkout
        // of it shares — a subdirectory or a worktree row reaches all of them. 'inherited': a trusted folder
        // above the project decides, and only removing it THERE changes anything.
        const described = row.trustScope && row.trustScope[bid];
        const reach = described && described.scope !== 'own' && described.gate ? described : null;
        let target = path;
        if (next) {
          // Granting trust bypasses that CLI's own security gate — warn first, and name the CLI. The one confirm
          // for it (dialogs/dialogs.js), shared with a launch refused for want of trust (#655).
          const shared = reach && reach.scope === 'shared';
          const ok = await confirmProjectTrustGrant({ label, projectName: shortName(path), sharedGate: shared ? reach.gate : null });
          if (!ok) return;
        } else {
          // Removing trust asks nothing for a project whose answer is its own and nobody else's. It asks when the
          // answer reaches further than this row — kept for a repository, inherited from a folder above — and
          // when other rows on this list hang off THIS row's answer (a repository root with worktrees, a trusted
          // parent folder), so both sides of that link warn alike.
          const ownGate = described && described.scope === 'own' ? described.gate : null;
          const dependents = ownGate
            ? data.filter(r => r !== row && r.trustScope && r.trustScope[bid]
              && r.trustScope[bid].scope !== 'own' && r.trustScope[bid].gate === ownGate
              && !r.trustScope[bid].trustedAbove).length   // one trusted further up stays trusted anyway
            : 0;
          if (reach || dependents) {
            const inherited = reach && reach.scope === 'inherited';
            const also = inherited && reach.trustedAbove
              ? ` A folder further up is trusted as well, so this project stays trusted through that one.` : '';
            const message = inherited
              ? `This project is trusted because a folder above it is. Removing trust there makes ${label} ask again in every folder under it.${also}`
              : reach
                ? `${label} keeps this answer for the whole repository. Removing it makes ${label} ask again in every checkout of that repository.`
                : `${dependents} other ${dependents === 1 ? 'project on this list is' : 'projects on this list are'} trusted through this one. Removing it makes ${label} ask again there too.`;
            const ok = await showControlDialog({
              tone: 'warning',
              title: `Remove trust — for ${label}?`,
              message,
              details: [
                { label: 'Project', value: shortName(path) },
                { label: 'Backend', value: label },
                ...(reach ? [{ label: inherited ? 'Trusted through' : 'Trust kept for', value: reach.gate }] : []),
              ],
              confirmLabel: inherited ? 'Remove trust there' : 'Remove trust',
              cancelLabel: 'Cancel',
            });
            if (!ok) return;
            if (inherited) target = reach.gate;
          }
        }
        const res = await window.api.setProjectTrust(target, bid, next);
        if (res && res.error) { toast('Trust: ' + res.error); return; }
      } else if (action === 'hidden') {
        // Hide means hide now (#167). It used to call removeProject, because the two were the same act.
        if (row && (row.hidden || row.autoHidden)) await window.api.unhideProject(path);
        else await window.api.hideProject(path);
      } else if (action === 'favorite') {
        await window.api.toggleProjectFavorite(path);
      } else if (action === 'settings') {
        // The same panel the sidebar's Project settings menu row opens (#203) — one path for both. It is
        // a window of its own since #365; this renderer no longer carries the panel at all.
        window.api.openSettingsWindow('project', path);
        return; // opening a panel changes no row — skip the table reload below
      } else if (action === 'allowlist') {
        // On the list, or not. This is what "add a project" finally means — a project with no sessions
        // can be on it, and adding one used to do nothing at all unless discovery had already found it.
        if (row && row.registered) {
          // The removal can be refused now — a session of ours is running in the project (#578). This
          // toggle used to throw the answer away, so a refusal here looked like a checkbox that would
          // not stay unticked.
          const r = await window.api.removeProject(path);
          if (r && r.error) { toast('Remove: ' + r.error); return; }
        } else {
          // It threw the answer away too (#679 F5): ticking a row whose directory is gone looked like a tick
          // that would not stay, with nothing said.
          const r = await window.api.addProject(path);
          if (r && r.error) { toast('Add: ' + r.error); return; }
        }
      } else if (action === 'delete-missing') {
        await runCleanup(path);
      } else if (action === 'cleanup-missing') {
        await runCleanup(null);
      } else if (action === 'remove') {
        const choice = await confirmRemove(path);
        if (!choice) return;
        // The order matters: delete the transcripts BEFORE removing the project, because the delete
        // reads the project's cached rows to find them — and removing the project clears those rows.
        if (choice.deleteBackends && choice.deleteBackends.length) {
          const r = await window.api.deleteProjectSessions(path, choice.deleteBackends);
          // A refused delete STOPS the whole action (#574). The steps below take the project off the
          // list and clear its cached rows — which is where the delete finds the transcripts — so
          // carrying on after a failure both ignores what the user asked for and removes the way to
          // ask again. It reads as "history kept, project gone", which is neither of the two things
          // the dialog offered.
          if (r && r.error) { toast('Delete sessions: ' + r.error); return; }
          if (r) {
            const what = Object.entries(r.deleted || {}).map(([id, n]) => `${labelOf(id)}: ${n}`).join(', ');
            // What did NOT go has to be said too. A backend that cannot hand over its history was dropped
            // in silence, and the toast then read as "all of it is gone" when some of it was still there.
            // Each refusal carries its own reason since #580 — "cannot" and "tried and failed" are not the
            // same sentence, and a delete that removed nothing used to produce no toast at all.
            const refusals = r.refused || [];
            const kept = refusals.map(x => `${x.label || labelOf(x.backendId)} — ${x.reason}`).join('; ');
            if (what && kept) toast(`Deleted — ${what}. Kept: ${kept}`);
            else if (what) toast('Deleted — ' + what);
            else if (kept) toast(`Nothing deleted. Kept: ${kept}`);
            // A delete that TRIED and did not remove the history stops the action, exactly the way an
            // error does and for the same reason (#580). A backend that never could is not that: the
            // dialog said so before the user pressed anything, and it must not block the removal.
            if (refusals.some(x => x.kind && x.kind !== 'unsupported')) return;
          }
        }
        // Off the list + clear Switchboard's cache. NOT "always" any more (#578): this refuses while a
        // session of ours is running in the project, the way the delete above does, and a refused
        // removal has to change nothing else. The config deletes below drop entries out of the
        // backends' own files — running them after a project that is still on the list reads as
        // "project kept, its Codex entry gone", which is neither of the two things the dialog offered.
        // That is the same shape #574 fixed one step up; it does not get to come back here.
        const rem = await window.api.removeProject(path);
        if (rem && rem.error) { toast('Remove: ' + rem.error); return; }
        for (const bid of (choice.deleteConfigBackends || [])) {
          const r = await window.api.removeProjectConfig(path, bid);
          if (r && r.error) { toast('Delete config: ' + r.error); }
        }
      } else if (action === 'remap') {
        const newPath = await window.api.browseFolder();
        if (!newPath) return;
        const res = await window.api.remapProject(path, newPath);
        if (res && res.error) { toast('Remap: ' + res.error); return; }
        // A backend whose store Switchboard may only read keeps its sessions at the OLD path. The handler
        // has always reported that; nobody showed it, so the project simply looked half-moved afterwards.
        // Since #557 an individual transcript can stay behind too — a live session's file is held open by
        // its CLI, and a rename over it can still fail after the retries. Same sentence, same place: a
        // second surface for the same fact is how one of them stops being read.
        const stuck = (res && res.cannotMove) || [];
        const left = (res && res.notMoved) || [];
        if (stuck.length || left.length) {
          const n = Object.values((res && res.moved) || {}).reduce((a, b) => a + b, 0);
          const parts = [`Remapped ${n} session(s).`];
          if (stuck.length) parts.push(`${stuck.join(', ')} could not be moved — those sessions stay at the old path.`);
          if (left.length) parts.push(`${left.length} session(s) could not be rewritten (${left.map(s => s.reason).join(', ')}) and stay at the old path.`);
          toast(parts.join(' '));
        }
      } else if (action === 'rename') {
        startRename(path, tr);
        return; // rename refreshes itself on save
      } else if (action === 'add') {
        const newPath = await window.api.browseFolder();
        if (!newPath) return;
        const res = await window.api.addProject(newPath);
        if (res && res.error) { toast('Add: ' + res.error); return; }
      } else if (action === 'refresh') {
        // fall through to reload
      }
    } catch (err) {
      toast('Error: ' + err.message);
      return;
    }
    load();
  }

  // Inline rename: replace the name cell with an input; Enter saves, Esc cancels.
  function startRename(path, tr) {
    const row = findRow(path);
    const cell = tr && tr.querySelector('.pa-name');
    if (!cell) return;
    const current = row ? (row.displayName || '') : '';
    const placeholder = shortName(path);
    cell.innerHTML = `<input type="text" class="pa-rename-input" value="${escapeHtml(current)}" placeholder="${escapeHtml(placeholder)}">`;
    const input = cell.querySelector('input');
    input.focus();
    input.select();
    let done = false; // guard so Escape's re-render doesn't trigger a blur-commit
    const commit = async () => {
      if (done) return;
      done = true;
      const val = input.value.trim();
      try {
        // The row's OWN path, deliberately not resolved to a worktree's project. `project:<path>` holds
        // identity as well as settings, and a display name is identity: renaming a worktree must not
        // rename the project it sits in. Only cascading values resolve — see `settingsOwnerPath`.
        const settingsKey = 'project:' + path;
        const existing = (await window.api.getSetting(settingsKey)) || {};
        existing.displayName = val;
        await window.api.setSetting(settingsKey, existing);
      } catch (err) {
        toast('Rename: ' + err.message);
      }
      load();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); done = true; render(); }
    });
    input.addEventListener('blur', commit);
  }

  // Event delegation for all row/header actions.
  viewer.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const tr = btn.closest('tr');
    const path = tr ? tr.dataset.path : null;
    if (action === 'clear-unlisted') { unlistedOnly = false; render(); return; }   // #183
    if (action === 'refresh' || action === 'add' || action === 'cleanup-missing') { handleAction(action, null, null); return; }
    if (!path) return;
    // A trust chip carries the backend it speaks for (#171) — there is one per backend that has a
    // trust gate, so the click has to say WHICH.
    handleAction(action, path, tr, btn.dataset.backend || null);
  });

  // Public entry point, called from the tab handler in app.js.
  window.loadProjectsAdmin = load;
  // The sidebar's Delete on a worktree whose checkout is gone runs the same clean-up for that one entry (#679).
  window.cleanupMissingEntry = (projectPath) => runCleanup(projectPath);
  // Called from app.js's `projects-changed` handler (#672).
  window.refreshProjectsAdmin = refreshQuietly;
})();
