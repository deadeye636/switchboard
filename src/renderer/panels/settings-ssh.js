// settings-ssh.js — the SSH hosts category of the settings screen (#954, spec 53), in both windows.
//
// The global window shows every host; a project window shows the ones that apply there and can add one for that project only. There
// too: the switch "Always allow", which "Always allow" in the question sets as well, and the folders outside the project an agent may
// copy files from and to. The global window also holds the program and the agent, which belong to this machine.
//
// Every change goes to main at once through the doors of src/app/ssh-service.js and is no part of the settings Save. Main checks every
// field (src/app/ssh-hosts.js); this page adds no rule. A key is picked from what the SSH agent holds; only its public part is stored.
// Every string goes in with textContent. Loaded in settings.html only; `window.settingsSsh`. Names no backend.
(function () {
  'use strict';
  const CAT = 'ssh';
  const FAILED = 'The change could not be saved.';
  const api = () => window.api || {};

  const navHtml = () => `
          <button class="settings-nav-item" data-cat="${CAT}" data-count-own="1">SSH hosts <span class="settings-nav-count" hidden></span></button>`;

  const head = (label, description, more) => `
          <div class="settings-field-info sv-block-head">
            <div class="settings-field-header"><span class="settings-label">${label}</span><button type="button" class="settings-help" aria-expanded="false" aria-label="More info">?</button></div>
            <div class="settings-description">${description}</div>
            <div class="settings-more">${more}</div>
          </div>`;

  function sectionHtml(scope) {
    const project = scope === 'project';
    return `
        <section class="settings-cat" data-cat="${CAT}">
        <div class="settings-cat-head"><h2>SSH hosts</h2><p>Hosts an agent can use by name, without seeing the address or the key.</p></div>
        <div class="settings-section sv-block">
          ${head('Hosts', project ? 'The hosts an agent in this project can use.' : 'Every host, with the projects it is for.',
    'An agent gets them only where a backend\'s option Offer the SSH tools is on. It is asked for once per session unless you always allow it; a production host asks before every command and every copy. Switchboard uses the ssh installed on this computer and stores no private key and no passphrase. This does not stop an agent that has a shell from calling ssh itself. Changes apply at once.')}
          <div class="sv-block-card"><div class="sv-ssh-list"></div><div class="sv-mcp-row sv-block-add"><button type="button" class="settings-action-btn" data-act="add">Add host</button></div><div class="settings-hint sv-block-msg" aria-live="polite" data-msg="list"></div></div>
          <div class="sv-ssh-form"></div>
        </div>
        ${project ? `<div class="settings-section sv-block">
          ${head('Folders for copying files', 'An agent copies files only from and into this project, and the folders you add here.', 'Everything in such a folder can be copied to a host and overwritten from one. Your SSH folder is never copied, also when it lies in one of them.')}
          <div class="sv-block-card"><div class="sv-ssh-folders"></div><div class="sv-mcp-row sv-block-add"><button type="button" class="settings-action-btn" data-act="folder">Add folder…</button></div><div class="settings-hint sv-block-msg" aria-live="polite" data-msg="folders"></div></div>
        </div>` : `<div class="settings-section sv-block">
          ${head('Program', 'Which ssh and which SSH agent this computer uses.', 'Leave both empty unless something is missing. On Windows the ssh of the system comes first, because the one of Git cannot reach a password manager. The agent is a socket or a pipe your password manager names.')}
          <div class="sv-block-card"><div class="sv-ssh-program"></div><div class="settings-hint sv-block-msg" aria-live="polite" data-msg="program"></div></div>
        </div>`}
        </section>`;
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  /** What a row says about a host, besides its name. */
  function describe(h, all, project) {
    const where = h.kind === 'config' ? `${h.alias}, from your SSH config` : `${h.user}@${h.address}${h.port === 22 ? '' : `:${h.port}`}`;
    const jump = h.jump ? (all.find((x) => x.id === h.jump) || {}).name : '';
    const rules = h.askEvery ? 'asks every time' : project && h.everywhere ? 'allowed everywhere' : '';
    const projects = h.projects === 'all' ? 'all projects' : project ? '' : `${h.projects.length} ${h.projects.length === 1 ? 'project' : 'projects'}`;
    return [where, jump && `through ${jump}`, h.production && 'production', rules, projects].filter(Boolean).join(' · ');
  }

  function bind(body, signal, { scope, projectPath, setCount }) {
    const section = body.querySelector(`.settings-cat[data-cat="${CAT}"]`);
    if (!section || typeof api().sshHostsGet !== 'function') return;
    const project = scope === 'project' ? projectPath : null;
    const $ = (sel) => section.querySelector(sel);
    const say = (where, text) => { const m = $(`[data-msg="${where}"]`); if (m) m.textContent = text || ''; };
    let state = { hosts: [], folders: [], program: {} };
    let seq = 0;

    const button = (text, onClick, cls = '') => {
      const b = el('button', `settings-action-btn${cls}`, text);
      b.type = 'button';
      b.addEventListener('click', onClick, { signal });
      return b;
    };
    async function send(where, call) {
      say(where, '');
      let r = null;
      try { r = await call(); } catch { r = null; }
      if (signal.aborted) return null;
      if (!r || r.ok !== true) { say(where, (r && r.error) || FAILED); return null; }
      return r;
    }
    const toggle = (text, checked, onChange) => {
      const wrap = el('label', 'sv-ssh-switch');
      const t = el('span', 'settings-toggle');
      const input = el('input');
      input.type = 'checkbox';
      input.checked = checked;
      input.setAttribute('aria-label', text);
      t.append(input, el('span', 'settings-toggle-slider'));
      wrap.append(el('span', '', text), t);
      if (onChange) input.addEventListener('change', () => onChange(input.checked), { signal });
      return { wrap, input };
    };

    function row(label, description, controls) {
      const r = el('div', 'settings-field');
      const info = el('div', 'settings-field-info');
      info.append(el('span', 'settings-label', label), el('div', 'settings-description', description));
      const c = el('div', 'settings-field-control sv-mcp-row');
      c.append(...controls);
      r.append(info, c);
      return r;
    }

    function draw() {
      const list = $('.sv-ssh-list');
      const shown = state.hosts.filter((h) => h.here);
      list.replaceChildren(...(shown.length ? shown.map((h) => row(h.name, describe(h, state.hosts, project), [
        ...(h.askEvery || (project && h.everywhere) ? [] : [toggle(project ? 'Always allow' : 'Allow everywhere', h.allowed, (on) => send('list', () => api().sshHostAllow({ projectPath: project, id: h.id, on })).then(load)).wrap]),
        button('Edit', () => form(h)),
        button('Remove', async () => {
          const ok = typeof window.showControlDialog !== 'function' || await window.showControlDialog({ title: 'Remove SSH host', message: `Remove ${h.name}${project && h.projects !== 'all' && h.projects.length < 2 ? '' : ' for every project'}?`, confirmLabel: 'Remove', tone: 'danger' });
          if (ok && !signal.aborted) send('list', () => api().sshHostRemove(h.id)).then(load);
        }, ' danger'),
      ])) : [el('div', 'sv-block-empty', 'No SSH hosts yet.')]));
      if (setCount) setCount(CAT, shown.length);
      const folders = $('.sv-ssh-folders');
      if (folders) folders.replaceChildren(...(state.folders.length ? state.folders.map((f) => row(f.split(/[\\/]/).filter(Boolean).pop() || f, f, [button('Remove', () => send('folders', () => api().sshFolderRemove({ projectPath: project, folder: f })).then(load), ' danger')])) : [el('div', 'sv-block-empty', 'Only this project.')]));
      const program = $('.sv-ssh-program');
      if (program && !program.contains(document.activeElement)) {
        const field = (key, label, description, placeholder) => {
          const input = el('input', 'settings-input');
          input.type = 'text';
          input.spellcheck = false;
          input.value = state.program[key] || '';
          input.placeholder = placeholder;
          input.setAttribute('aria-label', label);
          input.addEventListener('change', () => send('program', () => api().sshProgramSet({ [key]: input.value })).then(load), { signal });
          return row(label, description, [input]);
        };
        program.replaceChildren(field('sshPath', 'Path to ssh', 'Empty finds it; this computer only.', state.program.found || 'not found'),
          field('sshAgent', 'SSH agent', 'Empty uses the usual one of this computer.', 'default'));
      }
    }

    async function load() {
      const mine = ++seq;
      let r = null;
      try { r = await api().sshHostsGet({ projectPath: project }); } catch { r = null; }
      if (signal.aborted || mine !== seq) return;
      if (!r || !Array.isArray(r.hosts)) { say('list', 'The hosts could not be read.'); return; }
      state = { hosts: r.hosts, folders: Array.isArray(r.folders) ? r.folders : [], program: r.program || {} };
      draw();
    }

    // ----- the form -----

    function form(host) {
      const box = $('.sv-ssh-form');
      const h = host || { kind: 'own', port: 22, projects: project ? [project] : 'all', key: { type: 'agent' } };
      const f = el('div', 'sv-mcp-form');
      const line = (label, control) => { const w = el('label', 'sv-mcp-form-field'); w.append(el('span', 'settings-description', label), control); return w; };
      const input = (value, placeholder = '') => { const i = el('input', 'settings-input'); i.type = 'text'; i.spellcheck = false; i.autocomplete = 'off'; i.value = value === undefined || value === null ? '' : String(value); i.placeholder = placeholder; return i; };
      const select = (options, value) => {
        const s = el('select', 'settings-select');
        for (const [v, t] of options) { const o = el('option', '', t); o.value = v; s.appendChild(o); }
        if (options.some(([v]) => v === value)) s.value = value;
        return s;
      };
      const name = input(h.name, 'web server');
      const kind = select([['own', 'Set it up here'], ['config', 'From my SSH config']], h.kind);
      const address = input(h.address, 'host.example.org');
      const user = input(h.user, 'deploy');
      const port = input(h.port || 22);
      const jump = select([['', 'None'], ...state.hosts.filter((x) => x.kind === 'own' && x.id !== h.id).map((x) => [x.id, x.name])], h.jump || '');
      const keyType = select([['agent', 'A key of my SSH agent'], ['file', 'A key file']], (h.key || {}).type || 'agent');
      const stored = h.key && h.key.type === 'agent' && h.key.publicKey ? h.key : null;
      const key = select(stored ? [[stored.publicKey, stored.comment || 'The stored key']] : [['', 'Asking the SSH agent…']], stored ? stored.publicKey : '');
      const keyNote = el('div', 'settings-hint');
      const file = input((h.key || {}).path, '');
      const alias = input(h.alias, 'Choose or type a name');
      const names = el('datalist');
      names.id = 'sv-ssh-config-names';
      alias.setAttribute('list', names.id);
      const production = toggle('Production', h.production === true);
      const every = toggle('Ask before every command and copy', h.askEvery === true);
      production.input.addEventListener('change', () => { if (production.input.checked) every.input.checked = true; }, { signal });
      const others = h.projects === 'all' ? [] : h.projects.filter((p) => p !== project);
      const forWhom = select([['all', 'All projects'], ...(project ? [['this', others.length ? 'This project and the others it had' : 'This project only']] : [['some', 'Selected projects']])], h.projects === 'all' ? 'all' : project ? 'this' : 'some');
      const chips = el('div', 'sv-mcp-chips');
      const picked = new Set(h.projects === 'all' ? [] : h.projects);
      const own = el('div', 'sv-mcp-form-group');
      own.append(line('Address', address), line('User', user), line('Port', port), line('Jump host', jump), line('Key', keyType), line('Which key', key), keyNote, line('Path of the key file', file));
      const config = el('div', 'sv-mcp-form-group');
      config.append(line('Host in your SSH config', alias), names, el('div', 'settings-hint', 'Your SSH config decides on the address and the keys, so more than one key may be offered to the host. Its own rules apply to a jump host.'));
      const msg = el('div', 'settings-hint sv-block-msg');
      msg.setAttribute('aria-live', 'polite');

      const sync = () => {
        own.hidden = kind.value !== 'own';
        config.hidden = kind.value !== 'config';
        key.parentElement.hidden = keyNote.hidden = keyType.value !== 'agent';
        file.parentElement.hidden = keyType.value !== 'file';
        chips.hidden = forWhom.value !== 'some';
      };
      for (const s of [kind, keyType, forWhom]) s.addEventListener('change', sync, { signal });

      const value = () => ({
        id: h.id, name: name.value, kind: kind.value, production: production.input.checked, askEvery: every.input.checked,
        projects: forWhom.value === 'all' ? 'all' : forWhom.value === 'this' ? [...new Set([project, ...others])] : [...picked],
        ...(kind.value === 'config' ? { alias: alias.value } : {
          address: address.value, user: user.value, port: port.value, jump: jump.value,
          key: keyType.value === 'file' ? { type: 'file', path: file.value } : { type: 'agent', publicKey: key.value, comment: key.selectedOptions[0] ? key.selectedOptions[0].textContent : '' },
        }),
      });
      const close = () => { box.replaceChildren(); $('[data-act="add"]').focus(); };
      const actions = el('div', 'sv-mcp-form-actions');
      const run = (label, busy, act) => {
        const b = button(label, async () => {
          msg.textContent = '';
          msg.classList.remove('sv-ssh-good');
          for (const x of actions.children) x.disabled = true;
          b.textContent = busy;
          try { await act(); } finally { for (const x of actions.children) x.disabled = false; b.textContent = label; }
        });
        return b;
      };
      actions.append(
        run(host ? 'Save host' : 'Add host', 'Saving…', async () => {
          let r = null;
          try { r = await api().sshHostSave(value()); } catch { r = null; }
          if (signal.aborted) return;
          if (!r || r.ok !== true) { msg.textContent = (r && r.error) || FAILED; return; }
          close();
          load();
        }),
        run('Test', 'Testing…', async () => {
          let r = null;
          try { r = await api().sshHostTest(value()); } catch { r = null; }
          if (signal.aborted) return;
          msg.classList.toggle('sv-ssh-good', !!(r && r.ok));
          msg.textContent = r && r.ok ? 'The connection works.' : (r && r.error) || 'The connection failed.';
        }),
        button('Cancel', close));

      const rules = el('div', 'sv-mcp-form-group');
      rules.append(line('Projects', forWhom), el('span'), chips, production.wrap, every.wrap);
      f.append(line('Name', name), line('Host', kind), own, config, rules, msg, actions);
      box.replaceChildren(f);
      sync();
      name.focus();
      if (typeof f.scrollIntoView === 'function') f.scrollIntoView({ block: 'nearest' });

      const fill = (s, options, keep) => {
        s.replaceChildren(...options.map(([v, t]) => { const o = el('option', '', t); o.value = v; return o; }));
        s.value = options.some(([v]) => v === keep) ? keep : options[0] ? options[0][0] : '';
      };
      api().sshAgentKeys().then((r) => {
        if (signal.aborted) return;
        const keys = r && r.ok ? r.keys.map((k) => [k.publicKey, k.comment || `${k.publicKey.slice(0, 40)}…`]) : [];
        if (stored && !keys.some(([v]) => v === stored.publicKey)) keys.unshift([stored.publicKey, `${stored.comment || 'The stored key'} (not in the agent now)`]);
        fill(key, keys.length ? keys : [['', 'No key']], stored ? stored.publicKey : '');
        keyNote.textContent = r && r.ok ? (r.keys.length ? '' : 'The SSH agent holds no key. The password manager may be locked.') : (r && r.error) || 'The SSH agent could not be asked.';
      }, () => { keyNote.textContent = 'The SSH agent could not be asked.'; });
      api().sshConfigNames().then((found) => {
        if (signal.aborted) return;
        names.replaceChildren(...(Array.isArray(found) ? found : []).map((n) => { const o = el('option'); o.value = n; return o; }));
      }, () => {});
      if (!project) {
        api().mcpAccessProjects({}).then((rows) => {
          if (signal.aborted) return;
          for (const p of Array.isArray(rows) ? rows : []) {
            const c = el('button', `sv-mcp-chip${picked.has(p.path) ? ' active' : ''}`, p.label);
            c.type = 'button';
            c.title = p.path;
            c.setAttribute('aria-pressed', String(picked.has(p.path)));
            c.addEventListener('click', () => {
              if (picked.has(p.path)) picked.delete(p.path); else picked.add(p.path);
              c.classList.toggle('active', picked.has(p.path));
              c.setAttribute('aria-pressed', String(picked.has(p.path)));
            }, { signal });
            chips.appendChild(c);
          }
        }, () => {});
      }
    }

    $('[data-act="add"]').addEventListener('click', () => form(null), { signal });
    const folder = $('[data-act="folder"]');
    if (folder) folder.addEventListener('click', () => send('folders', () => api().sshFolderAdd({ projectPath: project })).then(load), { signal });
    const off = typeof api().onSshHostsChanged === 'function' ? api().onSshHostsChanged(() => { if (!signal.aborted) load(); }) : null;
    if (typeof off === 'function') signal.addEventListener('abort', off, { once: true });
    section.addEventListener('settings-cat-shown', () => load(), { signal });
  }

  window.settingsSsh = { CAT, navHtml, sectionHtml, bind, describe };
})();
