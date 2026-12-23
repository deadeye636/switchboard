// settings-plugins.js — the Plugins group of the settings screen (#803 T10, spec 40 D7, E1, E7, E8, E9).
//
// One "Plugins" head in the nav with eight items — Plugins, Apps, MCPs, Skills, Agents, Commands, Rules, Marketplace — in both windows (E1: a
// group in the existing Settings window; E7: nav items, not a tab strip). This file holds the group's nav markup, the
// sections the views draw into, and the wiring; the views themselves are panels/plugins-views.js (Plugins, Apps,
// Skills), panels/plugins-resources.js (Agents, Commands, Rules; #823) and panels/settings-external-mcp.js (MCPs,
// Marketplace).
//
//   - Plugins, Apps, Skills, Agents, Commands, Rules read on their category's first `settings-cat-shown` (`pluginsViews.bindLazy`), never at
//     bind; their nav badge is the row count, written once the view has read (`data-count-own`).
//   - MCPs: in a project window the existing project MCP category (`mcp`, staged until Save); in the global window
//     there is no machine-wide list (spec 36 D-B4), so the view explains that and offers a project picker that
//     opens that project's Settings on its MCPs (E8).
//   - Marketplace: the catalog and registry search (`mcp-addons`). In a project window "Add to this project" opens
//     this window's own Add form prefilled, staged (E9); in the global window the picker hands it to a project.
//
// `leave()` asks every mounted view whether it may go back to its list (a skill page with unsaved text refuses), so
// Cancel, Save, Apply and the settings search can stop before work is dropped. It names no backend. Loaded in
// settings.html only, before settings-panel.js; `window.settingsPlugins`.
(function () {
  'use strict';

  // The category ids of the group, in nav order. `mcp` is the project window's MCP category (settings-external-mcp.js),
  // `plugins-mcps` the global window's explanation; `mcp-addons` the Marketplace in both.
  const CATS = {
    plugins: 'plugins-plugins',
    apps: 'plugins-apps',
    skills: 'plugins-skills',
    agents: 'plugins-agents',
    commands: 'plugins-commands',
    rules: 'plugins-rules',
    globalMcps: 'plugins-mcps',
    projectMcps: 'mcp',
    marketplace: 'mcp-addons',
  };
  // The categories a deep link may land on (`openSettingsWindow(scope, path, { cat })`); main validates the same list.
  // `instructions` is panels/settings-instructions.js (#823 T6): its own nav item, not part of this group.
  // `backends` is the welcome tour's gear on a backend row (#873); the global window's nav holds it.
  const SEED_CATS = [CATS.plugins, CATS.apps, CATS.skills, CATS.agents, CATS.commands, CATS.rules, CATS.globalMcps, CATS.projectMcps, CATS.marketplace, 'instructions', 'ssh', 'idle-maintenance', 'backends'];

  function navHtml(scope) {
    const mcps = scope === 'project' ? CATS.projectMcps : CATS.globalMcps;
    const item = (cat, label) => `<button class="settings-nav-item" data-cat="${cat}" data-count-own="1">${label} <span class="settings-nav-count" hidden></span></button>`;
    return `
          <div class="settings-nav-sep"></div>
          <div class="settings-nav-head">Plugins</div>
          ${item(CATS.plugins, 'Plugins')}
          ${item(CATS.apps, 'Apps')}
          ${item(mcps, 'MCPs')}
          ${item(CATS.skills, 'Skills')}
          ${item(CATS.agents, 'Agents')}
          ${item(CATS.commands, 'Commands')}
          ${item(CATS.rules, 'Rules')}
          ${item(CATS.marketplace, 'Marketplace')}`;
  }

  function section(cat, title, subtitle, inner) {
    return `
        <section class="settings-cat" data-cat="${cat}">
          <div class="settings-cat-head"><h2>${title}</h2><p>${subtitle}</p></div>
          ${inner}
        </section>`;
  }

  /** The sections of the group this window does not already have (the project MCP section and the global Marketplace exist). */
  function sectionsHtml(scope) {
    const where = scope === 'project' ? 'for this project' : 'on this machine';
    let html = section(CATS.plugins, 'Plugins', `What each CLI has installed ${where}, and whether it is switched on.`, '<div class="sv-plugins-host" data-view="plugins"></div>')
      + section(CATS.apps, 'Apps', 'Apps a CLI reports.', '<div class="sv-plugins-host" data-view="apps"></div>')
      + section(CATS.skills, 'Skills', `Every skill file ${where}, what each CLI makes of it, and its editor.`, '<div class="sv-plugins-host" data-view="skills"></div>')
      + section(CATS.agents, 'Agents', `Every agent file ${where}, with its editor.`, '<div class="sv-plugins-host" data-view="agents"></div>')
      + section(CATS.commands, 'Commands', `Every command file ${where}, with its editor.`, '<div class="sv-plugins-host" data-view="commands"></div>')
      + section(CATS.rules, 'Rules', `Every rule file ${where}, with its editor.`, '<div class="sv-plugins-host" data-view="rules"></div>');
    if (scope === 'project') {
      html += section(CATS.marketplace, 'Marketplace', 'A short, reviewed list of external MCP servers and the official registry. Add one to this project; it is stored when you press Save.', '<div id="sv-mcp-addons"></div>');
    } else {
      html += section(CATS.globalMcps, 'MCPs', 'MCP servers are set per project.', `
          <div class="settings-section">
            <div class="settings-field settings-field-wide">
              <div class="settings-field-info">
                <div class="settings-field-header"><span class="settings-label">Open a project's MCP servers</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
                <div class="settings-description">There is no machine-wide MCP list: each project keeps its own.</div>
                <div class="settings-more">Every session of a project gets that project's list. Pick a project to open its settings on its MCP servers.</div>
              </div>
              <div class="settings-field-control"><div class="sv-mcp-row" id="sv-plugins-mcps-pick"></div></div>
            </div>
            <div class="settings-hint sv-mcp-form-msg" id="sv-plugins-mcps-msg"></div>
          </div>
          <div class="settings-section">
            <div class="settings-field settings-field-wide">
              <div class="settings-field-info">
                <div class="settings-field-header"><span class="settings-label">When a session asks for another project</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
                <div class="settings-description">Choose what happens when a session asks for a project it has no grant for.</div>
                <div class="settings-more">A session can ask Switchboard's own MCP server for another project's sessions, or to start a review or task there. Without a grant from that project, <b>Ask me</b> shows you a question first; <b>Refuse without asking</b> says no every time. Grants are set on each project's MCPs page. Applies at once.</div>
              </div>
              <div class="settings-field-control"><div class="sv-mcp-row" id="sv-mcp-access-ask"></div></div>
            </div>
          </div>${window.settingsBrowserAccess ? window.settingsBrowserAccess.sectionHtml(false) : ''}`);
    }
    return html;
  }

  /** The badge of one nav item, from a number (empty for zero). */
  function setCount(body, cat, n) {
    const badge = body.querySelector(`.settings-nav-item[data-cat="${cat}"] .settings-nav-count`);
    if (!badge) return;
    badge.textContent = n ? String(n) : '';
    badge.hidden = !n;
  }

  function rowCount(host) {
    return host ? host.querySelectorAll('.plugins-list-page .plugins-row').length : 0;
  }

  /** The global window's MCPs view (E8): a project picker that opens that project's Settings on its MCPs. */
  function bindGlobalMcps(body, signal, mayLeave) {
    const host = body.querySelector('#sv-plugins-mcps-pick');
    const msg = body.querySelector('#sv-plugins-mcps-msg');
    const ext = window.settingsExternalMcp;
    if (!host || !ext || typeof ext.fillPicker !== 'function') return;
    const picker = document.createElement('select');
    picker.className = 'settings-select';
    picker.setAttribute('aria-label', 'Project whose MCP servers to open');
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'settings-action-btn';
    go.textContent = 'Open its MCP servers';
    host.append(picker, go);
    ext.fillPicker(picker, go, null);
    go.addEventListener('click', async () => {
      if (!picker.value) { msg.textContent = 'Choose a project first.'; return; }
      // The window is replaced: a skill page with unsaved text is asked first, before any warning (it says why itself).
      if (mayLeave && !mayLeave()) return;
      const option = picker.selectedOptions && picker.selectedOptions[0];
      const ok = typeof showControlDialog === 'function' ? await showControlDialog({
        title: 'Open the project\'s settings',
        message: 'This window switches to the project\'s settings. Changes here that you have not saved are lost.',
        confirmLabel: 'Open project settings',
        tone: 'warning',
        details: { Project: option ? option.textContent : picker.value },
      }) : true;
      if (!ok || !window.api || typeof window.api.openSettingsWindow !== 'function') return;
      msg.textContent = '';
      window.api.openSettingsWindow('project', picker.value, { cat: CATS.projectMcps });
    }, { signal });
    return async () => {
      let res = null;
      try { res = await window.api.getProjectsAdmin(); } catch { res = null; }
      if (signal.aborted) return;
      const projects = ext.pickableProjects(res);
      ext.fillPicker(picker, go, projects === null ? 'The project list could not be read.'
        : projects.length ? projects : 'No project on the list yet.');
    };
  }

  /**
   * Wire the group into a rendered settings body. -> { leave() }
   * `restoreCat(cat)` is the panel's own way to switch to a category (used for the E9 hand-off).
   */
  function bind(body, signal, { scope, projectPath, restoreCat }) {
    const ctx = { projectPath: scope === 'project' ? projectPath : null };
    const lazy = (cat, mount) => {
      const sectionEl = body.querySelector(`.settings-cat[data-cat="${cat}"]`);
      const host = sectionEl && sectionEl.querySelector('.sv-plugins-host');
      if (!sectionEl || !host || !window.pluginsViews) return;
      window.pluginsViews.bindLazy(sectionEl, async () => {
        // A view that changes its rows later (a new skill) recounts through `onCount`.
        await mount(host, { ...ctx, onCount: (n) => { if (!signal.aborted) setCount(body, cat, typeof n === 'number' ? n : rowCount(host)); } });
        if (signal.aborted) return;
        setCount(body, cat, rowCount(host));
      });
    };
    if (window.pluginsViews) {
      lazy(CATS.plugins, window.pluginsViews.mountPlugins);
      lazy(CATS.apps, window.pluginsViews.mountApps);
      lazy(CATS.skills, window.pluginsViews.mountSkills);
      if (window.pluginsResources) {
        for (const view of ['agents', 'commands', 'rules']) lazy(CATS[view], window.pluginsResources.mountResourceView(view));
      }
    }

    // Instructions (#823 T6): its own nav item, mounted over the same kit; its badge is written through `setCount`.
    if (window.settingsSsh) window.settingsSsh.bind(body, signal, { scope, projectPath, setCount: (cat, n) => setCount(body, cat, n) });
    if (window.settingsInstructions) {
      window.settingsInstructions.bind(body, signal, {
        scope, projectPath, setCount: (cat, n) => setCount(body, cat, n), mayLeave: () => ctl.leave(),
      });
    }

    // Marketplace: the catalog is drawn at once; its badge is the catalog's rows (registry hits are not counted).
    const ext = window.settingsExternalMcp;
    if (ext && scope === 'project') {
      ext.bindAddons(body, signal, {
        projectAdd: (item) => {
          if (restoreCat) restoreCat(CATS.projectMcps);
          ext.openSeeded(body, signal, item.id);
        },
      });
    }
    setCount(body, CATS.marketplace, body.querySelectorAll('.sv-addon-catalog .plugins-row').length);

    // Deep link to an item (#823 T7): open its page in the category's view. A view that has not read yet is opened
    // when it announces itself (`plugins-view-mounted`); an id the view does not hold leaves it on its list.
    const pendingItem = {};
    const openIn = (sectionEl, id) => {
      const kit = window.pluginsKit;
      const v = kit && typeof kit.viewsIn === 'function' ? kit.viewsIn(sectionEl)[0] : null;
      if (!v) return false;
      v.showList({ focus: false });
      v.openDetail(id);
      return true;
    };
    for (const cat of SEED_CATS) {
      const sectionEl = body.querySelector(`.settings-cat[data-cat="${cat}"]`);
      if (!sectionEl) continue;
      // A category shown drops what another category had queued (the user moved on).
      sectionEl.addEventListener('settings-cat-shown', () => {
        for (const k of Object.keys(pendingItem)) if (k !== cat) delete pendingItem[k];
      }, { signal });
      sectionEl.addEventListener('plugins-view-mounted', () => {
        const id = pendingItem[cat];
        delete pendingItem[cat];
        if (id) openIn(sectionEl, id);
      }, { signal });
    }

    const ctl = {
      openItem(cat, id) {
        const sectionEl = body.querySelector(`.settings-cat[data-cat="${cat}"]`);
        for (const k of Object.keys(pendingItem)) delete pendingItem[k];
        if (!sectionEl || typeof id !== 'string' || !id) return;
        if (!openIn(sectionEl, id)) pendingItem[cat] = id;
      },
      /**
       * Every mounted view on this body — the lazy ones, the project MCP list, the Marketplace catalog and its registry
       * results — back to its list, without moving focus (the user may be typing into the settings search). A view
       * that refuses (a skill page with unsaved text) stops it: the answer is false, and the screen switches to that
       * view's category so the refusal is seen rather than a button that silently does nothing. Every view is asked
       * before any of them moves, so a refused action leaves the other pages and their filters as they were.
       * `clearFilter`: also drop each view's own filter text, for the settings search, which runs over every row.
       */
      leave(opts) {
        const kit = window.pluginsKit;
        if (!kit || typeof kit.viewsIn !== 'function') return true;
        const views = kit.viewsIn(body);
        const refusing = views.find(v => v.canLeave() === false);
        if (refusing) {
          const sectionEl = refusing.root.closest('.settings-cat');
          if (restoreCat && sectionEl) restoreCat(sectionEl.dataset.cat);
          return false;
        }
        for (const v of views) {
          v.showList({ focus: false });
          if (opts && opts.clearFilter) { v.clearFilter(); v.suspendGroups(true); }
        }
        // A half-filled "New skill" form holds nothing that is not retyped in a second; it goes with the rest.
        body.querySelectorAll('.plugins-new-skill').forEach(f => f.remove());
        return true;
      },
      // The settings search ended: the views' chips narrow their lists again.
      resume() {
        const kit = window.pluginsKit;
        if (kit && typeof kit.viewsIn === 'function') for (const v of kit.viewsIn(body)) v.suspendGroups(false);
      },
    };

    if (scope !== 'project') {
      if (window.settingsMcpAccess) window.settingsMcpAccess.bindAsk(body, signal);
      if (window.settingsBrowserAccess) window.settingsBrowserAccess.bind(body, signal);
      const loadProjects = bindGlobalMcps(body, signal, () => ctl.leave());
      const sectionEl = body.querySelector(`.settings-cat[data-cat="${CATS.globalMcps}"]`);
      if (sectionEl && loadProjects && window.pluginsViews) window.pluginsViews.bindLazy(sectionEl, loadProjects);
    }
    return ctl;
  }

  window.settingsPlugins = { CATS, SEED_CATS, navHtml, sectionsHtml, bind };
})();
