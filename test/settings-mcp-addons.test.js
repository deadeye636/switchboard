// The global settings' "MCP servers" category (#790 T5 and T6, spec 38): the catalog rows, the PATH check on first
// sight, Copy, the registry search, and Add to project. Real renderer files in jsdom; `window.api`, the clipboard
// and the dialog are fakes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const EXAMPLE = require('./fixtures/mcp-addon-catalog');

const REN = path.join(__dirname, '..', 'src', 'renderer');
const SCRIPTS = ['lib/utils.js', '../shared/external-mcp-validate.js', '../shared/external-mcp-form.js',
  '../shared/mcp-addon-catalog.js', 'panels/plugins-kit.js', 'panels/settings-external-mcp.js'];
const PAGE = '<!DOCTYPE html><html><body><div id="body">'
  + '<section class="settings-cat" data-cat="mcp-addons"><div class="settings-cat-head"><h2>MCP servers</h2></div>'
  + '<div id="sv-mcp-addons"></div></section></div></body></html>';

const tick = () => new Promise(r => setTimeout(r, 0));

function setup({ check, search, clipboard, projects, dialog, catalog = EXAMPLE, installed, install, projectPath } = {}) {
  const dom = new JSDOM(PAGE, { url: 'http://localhost/', runScripts: 'outside-only' });
  const ctx = dom.getInternalVMContext();
  for (const rel of SCRIPTS) vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
  const { window } = dom;
  if (catalog) window.MCP_ADDON_CATALOG = catalog;
  const calls = { check: [], search: [], copied: [], projects: 0, opened: [], dialogs: [], installs: [], reads: 0 };
  window.showControlDialog = async (o) => { calls.dialogs.push(o); return dialog === undefined ? true : dialog; };
  window.api = {
    onSettingsBack: (cb) => { calls.back = cb; return () => { calls.back = null; }; },
    getInstalledMcpPackages: async (only) => { calls.reads += 1; calls.asked = only; return installed ? installed(calls.reads) : { uv: { state: 'missing' }, pipx: { state: 'missing' } }; },
    runMcpPackage: async (request) => { calls.installs.push(request); return install || { ok: true }; },
    getProjectsAdmin: async () => {
      calls.projects += 1;
      return projects === undefined ? { ok: true, projects: [] } : projects;
    },
    openSettingsWindow: (scope, projectPath, seed) => { calls.opened.push({ scope, projectPath, seed }); },
    checkExternalMcp: async (projectPath, entries) => {
      calls.check.push({ projectPath, entries });
      return check ? check(entries, calls.check.length) : { ok: true, results: [] };
    },
    searchMcpRegistry: async (term, cursor) => {
      calls.search.push(cursor === undefined ? term : [term, cursor]);
      return search ? search(term, calls.search.length, cursor) : { ok: true, results: [] };
    },
  };
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: clipboard || (async (t) => { calls.copied.push(t); }) },
  });
  const body = window.document.getElementById('body');
  const ctl = new window.AbortController();
  window.settingsExternalMcp.bindAddons(body, ctl.signal, projectPath ? { projectPath } : undefined);
  const show = () => body.querySelector('section[data-cat="mcp-addons"]').dispatchEvent(new window.CustomEvent('settings-cat-shown', { bubbles: true }));
  return { dom, window, body, calls, show, ctl };
}

// A reply that answers every probe with `stateFor(command)`.
const answering = (stateFor) => (entries) => ({
  ok: true,
  results: entries.map((e, index) => ({ index, name: e.name, enabled: true, transport: 'stdio', command: stateFor(e.command), variables: [], takes: [], envGap: false })),
});

// The catalog's ids as a plain array of this realm (the window's arrays are jsdom's, not deepStrictEqual to ours).
const ids = (window) => JSON.parse(JSON.stringify(window.MCP_ADDON_CATALOG.map(i => i.id)));

const buttonsNamed = (root, label) => [...root.querySelectorAll('button')].filter(b => b.textContent === label);

// #803 T8: a catalog entry is a one-line row of the list kit; what it held is on its detail page.
const catalogRows = (body) => [...body.querySelectorAll('.sv-addon-catalog .plugins-row')];
function openAddon(body, id) {
  const back = body.querySelector('.sv-addon-catalog .plugins-back');
  if (back && !body.querySelector('.sv-addon-catalog .plugins-detail-page').hidden) back.click();
  body.querySelector(`.sv-addon-catalog .plugins-row[data-key="${id}"] .plugins-row-open`).click();
  return body.querySelector('.sv-addon-catalog .plugins-detail [data-addon]');
}
const resultRows = (body) => [...body.querySelectorAll('.sv-registry-results .plugins-row')];

test('one row per catalog entry, as a settings field; its page holds the licence, the source and both commands per runtime', () => {
  const { dom, window, body } = setup();
  try {
    const rows = catalogRows(body);
    assert.deepEqual(JSON.parse(JSON.stringify(rows.map(r => r.dataset.key))), ids(window));
    for (const r of rows) {
      assert.ok(r.classList.contains('settings-field'));
      assert.match(r.querySelector('.plugins-row-meta').textContent, / · not checked yet$/, 'one state word, before any check');
      assert.equal(r.querySelector('.sv-addon-command, select'), null, 'no command and no picker on a row');
    }
    for (const item of window.MCP_ADDON_CATALOG) {
      const page = openAddon(body, item.id);
      const text = page.textContent;
      assert.ok(text.includes(item.licence) && text.includes(item.source), item.id);
      const lines = [...page.querySelectorAll('.sv-addon-command code')].map(c => c.textContent);
      for (const r of item.runtimes) {
        assert.ok(lines.includes(r.install.join(' ')), `${item.id} ${r.runtime} install`);
        assert.ok(lines.includes(r.uninstall.join(' ')), `${item.id} ${r.runtime} uninstall`);
      }
      assert.ok([...page.querySelectorAll('.sv-mcp-chip')].every(c => /not checked yet/.test(c.textContent)));
    }
    // Every button is a styled one: the kit's row buttons have their own rules, every other is a settings button.
    for (const b of body.querySelectorAll('button')) {
      const kitRow = b.classList.contains('plugins-row-open') || b.classList.contains('plugins-row-gear') || b.classList.contains('settings-help');
      assert.ok(kitRow || b.classList.contains('settings-action-btn'), b.textContent);
    }
    assert.equal(body.querySelector('details'), null, 'no disclosure: the settings search would force it open');
  } finally { dom.window.close(); }
});

test('the catalog as shipped has no entry: no catalog, no check and no project list, only the registry list (#977)', async () => {
  const { dom, body, calls, show } = setup({ catalog: null, projects: PROJECTS });
  try {
    show(); await tick(); await tick();
    assert.equal(body.querySelector('.sv-addon-catalog'), null);
    assert.deepEqual(buttonsNamed(body, 'Check again'), []);
    assert.equal(calls.check.length, 0);
    assert.equal(calls.projects, 0);
    assert.equal(buttonsNamed(body, 'Search').length, 1);
    assert.deepEqual(calls.search, [''], 'the list is asked for once, on the first show');
  } finally { dom.window.close(); }
});

test('no PATH check at bind; one on the first show, none on a second, one more on Check again', async () => {
  const { dom, body, calls, show } = setup({ check: answering(() => ({ state: 'found' })) });
  try {
    await tick();
    assert.equal(calls.check.length, 0);
    show(); await tick();
    assert.equal(calls.check.length, 1);
    assert.equal(calls.check[0].projectPath, null);
    show(); await tick();
    assert.equal(calls.check.length, 1);
    buttonsNamed(body, 'Check again')[0].click(); await tick();
    assert.equal(calls.check.length, 2);
  } finally { dom.window.close(); }
});

test('found, not found on PATH and not checked render as words, never as "missing"', async () => {
  const states = { uv: { state: 'found' }, pipx: { state: 'missing' }, 'demo-code-mcp': { state: 'unknown', reason: 'unreadable' } };
  const { dom, body, show } = setup({ check: answering(cmd => states[cmd] || { state: 'unknown', reason: 'some-new-code' }) });
  try {
    show(); await tick(); await tick();
    const chips = [...openAddon(body, 'demo-code').querySelectorAll('.sv-mcp-chip')].map(c => [c.textContent, c.classList.contains('sv-mcp-chip-unknown')]);
    assert.deepEqual(chips, [
      ['uv: found', false],
      ['pipx: not found on PATH', false],
      ['demo-code-mcp: not checked: a folder on PATH could not be read', true],
    ]);
    assert.match(catalogRows(body).find(r => r.dataset.key === 'demo-code').querySelector('.plugins-row-meta').textContent,
      /not checked: a folder on PATH could not be read$/, 'the row says the state of the server command');
    const other = openAddon(body, 'demo-docs').textContent;
    assert.match(other, /demo-docs-mcp: not checked: the reason is not known to this version/);
    assert.doesNotMatch(body.textContent, /missing/);
  } finally { dom.window.close(); }
});

test('a stale check reply is dropped, and a failed one keeps the shown states and says so', async () => {
  let release;
  const slow = new Promise(r => { release = r; });
  const { dom, body, show } = setup({
    check: async (entries, n) => {
      if (n === 1) { await slow; return answering(() => ({ state: 'missing' }))(entries); }
      if (n === 2) return answering(() => ({ state: 'found' }))(entries);
      return { ok: false, reason: 'The check could not run.' };
    },
  });
  try {
    show();
    buttonsNamed(body, 'Check again')[0].click(); await tick(); await tick();
    release(); await tick(); await tick();
    openAddon(body, 'demo-code');
    const chip = () => body.querySelector('[data-addon="demo-code"] .sv-mcp-chip').textContent;
    assert.equal(chip(), 'uv: found', 'the later answer stands');
    buttonsNamed(body, 'Check again')[0].click(); await tick(); await tick();
    assert.equal(chip(), 'uv: found');
    assert.match(body.textContent, /The check could not run\. The states shown are from the last check\./);
  } finally { dom.window.close(); }
});

test('Copy puts the exact command on the clipboard; a refused clipboard says so', async () => {
  const { dom, window, body, calls } = setup();
  try {
    const item = window.MCP_ADDON_CATALOG[0];
    const line = [...openAddon(body, item.id).querySelectorAll('.sv-addon-command')]
      .find(l => l.querySelector('code').textContent === item.runtimes[0].uninstall.join(' '));
    const button = line.querySelector('button');
    button.click(); await tick();
    assert.deepEqual(calls.copied, [item.runtimes[0].uninstall.join(' ')]);
    assert.equal(button.textContent, 'Copied');
  } finally { dom.window.close(); }

  const refused = setup({ clipboard: async () => { throw new Error('denied'); } });
  try {
    buttonsNamed(openAddon(refused.body, refused.window.MCP_ADDON_CATALOG[0].id), 'Copy')[0].click(); await tick();
    assert.match(refused.body.textContent, /Could not copy\. Select the text and copy it by hand\./);
  } finally { refused.dom.window.close(); }
});

test('a search is sent only on Search or Enter, never while typing', async () => {
  const { dom, window, body, calls } = setup();
  try {
    const input = body.querySelector('.sv-addon-search input.settings-input');
    input.value = 'demo';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    await tick();
    assert.deepEqual(calls.search, []);
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    assert.deepEqual(calls.search, ['demo']);
    buttonsNamed(body, 'Search')[0].click(); await tick();
    assert.deepEqual(calls.search, ['demo', 'demo']);
    assert.match(body.textContent, /Press Search to send this text to the registry\./);
  } finally { dom.window.close(); }
});

test('registry text holding markup stays text, marked Unverified, with Copy for a built command only', async () => {
  const evil = '<img src=x onerror="window.__pwned=1">';
  const { dom, window, body } = setup({
    search: () => ({ ok: true, results: [{
      name: evil, title: '<b>bold</b>', description: '<script>window.__pwned=2</script>', source: 'https://example.invalid/x',
      packages: [
        { registry: 'pypi', identifier: 'demo-mcp', commands: [{ runtime: 'uv', install: 'uv tool install demo-mcp' }] },
        { registry: 'npm', identifier: '<i>left-pad</i>' },
      ],
    }] }),
  });
  try {
    const results = () => body.querySelector('.sv-registry-results');
    assert.equal(results().textContent, '', 'nothing from the registry before a search');
    buttonsNamed(body, 'Search')[0].click(); await tick(); await tick();
    assert.equal(resultRows(body).length, 1);
    assert.equal(resultRows(body)[0].querySelector('.plugins-row-meta').textContent, 'uv, npm · Unverified', 'the runtimes main built a command for, a package kind without one, then Unverified');
    assert.ok(resultRows(body)[0].textContent.includes(evil) && resultRows(body)[0].textContent.includes('<b>bold</b>'));
    resultRows(body)[0].querySelector('.plugins-row-open').click();
    const card = results().querySelector('.plugins-detail-page');
    assert.ok(card.textContent.includes(evil));
    assert.ok(card.textContent.includes('<b>bold</b>'));
    assert.equal(card.querySelector('img, b, script, i'), null, 'no element built from registry text');
    assert.equal(window.__pwned, undefined);
    assert.ok([...card.querySelectorAll('.sv-mcp-chip')].some(c => c.textContent === 'Unverified'));
    const codes = [...card.querySelectorAll('.sv-addon-command code')].map(c => c.textContent);
    assert.deepEqual(codes, ['https://example.invalid/x', 'uv tool install demo-mcp']);
  } finally { dom.window.close(); }
});

test('a later search wins over an earlier one still out; a refusal shows main\'s sentence', async () => {
  let release;
  const slow = new Promise(r => { release = r; });
  const { dom, body } = setup({
    search: async (term, n) => {
      if (n === 1) { await slow; return { ok: true, results: [{ name: 'first', packages: [] }] }; }
      if (n === 2) return { ok: true, results: [{ name: 'second', packages: [] }] };
      return { ok: false, reason: 'Type a name to search for.' };
    },
  });
  try {
    const search = buttonsNamed(body, 'Search')[0];
    search.click(); search.click(); await tick(); await tick();
    release(); await tick(); await tick();
    const names = () => resultRows(body).map(r => r.querySelector('.plugins-row-name').textContent);
    assert.deepEqual(names(), ['second']);
    search.click(); await tick(); await tick();
    assert.match(body.textContent, /Type a name to search for\./);
  } finally { dom.window.close(); }
});

test('the first show lists servers with how they are had and their stars; Show more adds the next page and goes at the end', async () => {
  const page = (names, cursor) => ({ ok: true, from: 'github', results: names.map(name => ({ name, packages: [] })), ...(cursor ? { cursor } : {}) });
  const { dom, body, calls, show } = setup({ search: (_t, _n, cursor) => {
    if (cursor === 'p2') return page(['c', 'a'], 'p3');
    if (cursor === 'p3') return page(['d']);
    return { ok: true, from: 'github', cursor: 'p2', results: [
      { name: 'a', stars: 1234, licence: 'MIT License', packages: [{ registry: 'pypi', identifier: 'a', commands: [{ runtime: 'uv', install: 'uv tool install a' }] }, { registry: 'npm', identifier: 'a' }] },
      { name: 'b', stars: 1, deprecated: true, packages: [], remotes: ['https://b.invalid/mcp'] },
    ] };
  } });
  try {
    await tick();
    assert.deepEqual(calls.search, [], 'nothing is asked before the page is shown');
    show(); await tick(); await tick();
    show(); await tick();
    assert.deepEqual(calls.search, ['']);
    const metas = () => resultRows(body).map(r => r.querySelector('.plugins-row-meta').textContent);
    assert.deepEqual(metas(), ['uv, npm · 1,234 stars · Unverified', 'remote · 1 star · Deprecated · Unverified']);
    resultRows(body)[1].querySelector('.plugins-row-open').click();
    const detail = body.querySelector('.sv-registry-results .plugins-detail');
    assert.match(detail.textContent, /deprecated/);
    assert.deepEqual([...detail.querySelectorAll('.sv-addon-command code')].map(c => c.textContent), ['https://b.invalid/mcp']);

    buttonsNamed(body, 'Show more')[0].click(); await tick(); await tick();
    assert.equal(body.querySelector('.sv-registry-results .plugins-detail-page').hidden, false, 'an open page stays open');
    body.querySelector('.sv-registry-results .plugins-back').click();
    assert.deepEqual(resultRows(body).map(r => r.querySelector('.plugins-row-name').textContent), ['a', 'b', 'c', 'a'], 'added below, a name may come twice');
    buttonsNamed(body, 'Show more')[0].click(); await tick(); await tick();
    assert.deepEqual(calls.search, ['', ['', 'p2'], ['', 'p3']]);
    assert.equal(resultRows(body).length, 5);
    assert.deepEqual(buttonsNamed(body, 'Show more'), [], 'gone on the last page');
  } finally { dom.window.close(); }
});

test('a failed list offers Try again; a failed further page keeps the rows', async () => {
  const { dom, body, show } = setup({ search: (_t, n) => {
    if (n === 1 || n === 3) return { ok: false, reason: 'No answer.' };
    return { ok: true, from: 'github', cursor: 'p2', results: [{ name: 'a', packages: [] }] };
  } });
  try {
    show(); await tick(); await tick();
    assert.match(body.textContent, /No answer\./);
    buttonsNamed(body, 'Try again')[0].click(); await tick(); await tick();
    assert.equal(resultRows(body).length, 1);
    assert.deepEqual(buttonsNamed(body, 'Try again'), []);
    assert.doesNotMatch(body.textContent, /No answer\./);
    buttonsNamed(body, 'Show more')[0].click(); await tick(); await tick();
    assert.match(body.textContent, /No answer\./);
    assert.equal(resultRows(body).length, 1);
    assert.equal(buttonsNamed(body, 'Show more').length, 1, 'and can be pressed again');
  } finally { dom.window.close(); }
});

test('an empty first page with a next one can still be paged', async () => {
  const { dom, body, show } = setup({ search: (_t, n) => ({ ok: true, from: 'github', ...(n === 1 ? { cursor: 'p2', results: [] } : { results: [{ name: 'a', packages: [] }] }) }) });
  try {
    show(); await tick(); await tick();
    assert.match(body.textContent, /No servers found\./);
    buttonsNamed(body, 'Show more')[0].click(); await tick(); await tick();
    assert.equal(resultRows(body).length, 1);
    assert.doesNotMatch(body.textContent, /No servers found\./);
  } finally { dom.window.close(); }
});

test('Show more asks once however often it is pressed, and goes while a search is out', async () => {
  const waiting = [];
  const { dom, body, calls, show } = setup({ search: () => new Promise(r => { waiting.push(r); }) });
  const answer = async (names, cursor) => { waiting.shift()({ ok: true, from: 'github', cursor, results: names.map(name => ({ name, packages: [] })) }); await tick(); await tick(); };
  try {
    show(); await tick(); await answer(['a'], 'p2');
    const more = buttonsNamed(body, 'Show more')[0];
    more.click(); more.click(); more.click();
    assert.equal(calls.search.length, 2);
    await answer(['b'], 'p3');
    assert.equal(more.disabled, false);
    body.querySelector('.sv-addon-search input.settings-input').value = 'q';
    buttonsNamed(body, 'Search')[0].click(); await tick();
    assert.deepEqual(buttonsNamed(body, 'Show more'), [], 'no way to drop the search that is out');
    await answer(['c']);
    assert.deepEqual(resultRows(body).map(r => r.querySelector('.plugins-row-name').textContent), ['c']);
  } finally { dom.window.close(); }
});

test('a search made before the page was ever shown is not replaced by the list', async () => {
  const { dom, body, calls, show } = setup({ search: (term) => ({ ok: true, from: 'github', results: [{ name: term || 'list', packages: [] }] }) });
  try {
    body.querySelector('.sv-addon-search input.settings-input').value = 'q';
    buttonsNamed(body, 'Search')[0].click(); await tick(); await tick();
    show(); await tick(); await tick();
    assert.deepEqual(calls.search, ['q']);
    assert.equal(resultRows(body).length, 1);
  } finally { dom.window.close(); }
});

// --- Install (#977 T3) ---

const ONE = { name: 'io.example/demo', title: 'Demo', source: 'https://example.invalid/demo', licence: 'MIT License',
  packages: [{ registry: 'pypi', identifier: 'Demo_mcp', commands: [{ runtime: 'uv', install: 'uv tool install Demo_mcp' }, { runtime: 'pipx', install: 'pipx install Demo_mcp' }] }, { registry: 'npm', identifier: 'demo' }] };
const listOf = (...results) => () => ({ ok: true, from: 'github', results });
const okWith = (...tools) => ({ state: 'ok', tools });
const openFirst = async (env) => { env.show(); await tick(); await tick(); resultRows(env.body)[0].querySelector('.plugins-row-open').click(); return env.body.querySelector('.sv-registry-results .plugins-detail'); };
const plain = (v) => JSON.parse(JSON.stringify(v));

test('Install is offered for a manager that answered, and only for a command main built', async () => {
  const env = setup({ search: listOf(ONE), installed: () => ({ uv: okWith(), pipx: { state: 'missing' } }) });
  try {
    const detail = await openFirst(env);
    assert.equal(buttonsNamed(detail, 'Install').length, 1);
    assert.match(detail.textContent, /pipx was not found on PATH\./);
    assert.doesNotMatch(detail.textContent, /Installed with/);
  } finally { env.dom.window.close(); }
  const unsure = setup({ search: listOf(ONE), installed: () => ({ uv: { state: 'unknown' }, pipx: { state: 'unknown' } }) });
  try {
    const detail = await openFirst(unsure);
    assert.deepEqual(buttonsNamed(detail, 'Install'), []);
    assert.doesNotMatch(detail.textContent, /not found/, 'not sure is not missing');
    assert.match(detail.textContent, /pipx could not be asked/, 'and why there is no button is said');
  } finally { unsure.dom.window.close(); }
});

test('Install asks with everything that is about to run; no runs nothing, yes hands main the names and no command', async () => {
  for (const yes of [false, true]) {
    const env = setup({ search: listOf(ONE), installed: () => ({ uv: okWith(), pipx: { state: 'missing' } }), dialog: yes, projectPath: '/work/p' });
    try {
      const detail = await openFirst(env);
      buttonsNamed(detail, 'Install')[0].click(); await tick(); await tick();
      const [asked] = plain(env.calls.dialogs);
      assert.match(asked.message, /not reviewed/);
      assert.deepEqual(asked.details.map(d => d.value), ['Demo (io.example/demo)', 'Demo_mcp (PyPI)', 'https://example.invalid/demo', 'MIT License', 'uv tool install Demo_mcp']);
      assert.deepEqual(plain(env.calls.installs), yes ? [{ action: 'install', runtime: 'uv', identifier: 'Demo_mcp', projectPath: '/work/p' }] : []);
      assert.equal(asked.initialFocus, 'cancel');
      assert.equal(/Handed to a terminal tab/.test(detail.textContent), yes);
    } finally { env.dom.window.close(); }
  }
});

test('a refused install shows main\'s sentence', async () => {
  const env = setup({ search: listOf(ONE), installed: () => ({ uv: okWith(), pipx: { state: 'missing' } }), install: { ok: false, reason: 'Not here.' } });
  try {
    const detail = await openFirst(env);
    buttonsNamed(detail, 'Install')[0].click(); await tick(); await tick();
    assert.match(detail.textContent, /Not here\./);
  } finally { env.dom.window.close(); }
});

test('after an install the state is read again when the window comes back, and the row and the open page say installed', async () => {
  const env = setup({ search: listOf(ONE), installed: (n) => ({ uv: n < 3 ? okWith() : okWith({ name: 'demo-mcp', version: '1.2', commands: [] }), pipx: { state: 'missing' } }) });
  try {
    const detail = await openFirst(env);
    env.window.dispatchEvent(new env.window.Event('focus')); await tick();
    assert.equal(env.calls.reads, 1, 'not on every focus');
    buttonsNamed(detail, 'Install')[0].click(); await tick(); await tick();
    env.calls.back(); await tick(); await tick();
    assert.equal(env.calls.reads, 2);
    assert.doesNotMatch(detail.textContent, /Installed with/, 'the command still runs');
    buttonsNamed(detail, 'Check again')[0].click(); await tick(); await tick();
    assert.equal(env.calls.reads, 3);
    assert.deepEqual(buttonsNamed(detail, 'Check again'), []);
    assert.doesNotMatch(detail.textContent, /Handed to a terminal tab/);
    env.window.dispatchEvent(new env.window.Event('focus')); await tick();
    assert.equal(env.calls.reads, 3, 'held now, so nothing is read any more');
    assert.match(detail.textContent, /Installed with uv, version 1\.2\./, 'Demo_mcp and demo-mcp are one package');
    assert.deepEqual(buttonsNamed(detail, 'Install'), []);
    env.body.querySelector('.sv-registry-results .plugins-back').click();
    assert.equal(resultRows(env.body)[0].querySelector('.plugins-row-meta').textContent, 'installed · uv, pipx, npm · Unverified');
    env.ctl.abort();
    assert.equal(env.calls.back, null, 'a page that is gone does not listen');
  } finally { env.dom.window.close(); }
});

test('only the page of the package being installed waits for it, and a late older answer does not win', async () => {
  const other = { name: 'io.example/other', packages: [{ registry: 'npm', identifier: 'demo-mcp' }] };
  const late = [];
  const env = setup({ search: listOf(ONE, other), installed: (n) => (n === 1 ? { uv: okWith(), pipx: { state: 'missing' } } : new Promise(r => late.push(r))) });
  try {
    const detail = await openFirst(env);
    buttonsNamed(detail, 'Install')[0].click(); await tick(); await tick();
    env.calls.back(); env.window.dispatchEvent(new env.window.Event('focus')); await tick();
    assert.equal(late.length, 1, 'coming back is one read');
    buttonsNamed(detail, 'Check again')[0].click(); await tick();
    assert.equal(late.length, 2);
    late[1]({ uv: okWith({ name: 'demo-mcp', version: '1', commands: [] }), pipx: { state: 'missing' } }); await tick();
    late[0]({ uv: okWith(), pipx: { state: 'missing' } }); await tick();
    assert.match(detail.textContent, /Installed with uv/);
  } finally { env.dom.window.close(); }
  const waiting = setup({ search: listOf(ONE, other), installed: () => ({ uv: okWith(), pipx: { state: 'missing' } }) });
  try {
    const detail = await openFirst(waiting);
    buttonsNamed(detail, 'Install')[0].click(); await tick(); await tick();
    assert.equal(buttonsNamed(detail, 'Check again').length, 1);
    waiting.body.querySelector('.sv-registry-results .plugins-back').click();
    resultRows(waiting.body)[1].querySelector('.plugins-row-open').click();
    assert.deepEqual(buttonsNamed(waiting.body.querySelector('.sv-registry-results .plugins-detail'), 'Check again'), []);
  } finally { waiting.dom.window.close(); }
});

// --- Installed, update and remove (#977 T4) ---

const TOOL = (extra) => ({ id: 'demo-mcp', name: 'demo-mcp', version: '1.2', commands: ['demo-mcp'], projects: [], known: true, update: 'uv tool upgrade demo-mcp', remove: 'uv tool uninstall demo-mcp', ...extra });
const installedBox = (body) => body.querySelector('.sv-installed');
const offline = () => ({ ok: false, reason: 'offline' });

test('the installed list shows the servers only, is not there without one, and does not need the registry', async () => {
  const env = setup({ search: offline, installed: () => ({ uv: okWith(TOOL({ projects: [{ name: 'Alpha', sessions: 2 }] }), TOOL({ id: 'black', name: 'black', known: false })), pipx: { state: 'unknown', onPath: true } }) });
  try {
    env.show(); await tick(); await tick();
    const box = installedBox(env.body);
    assert.equal(box.hidden, false);
    assert.deepEqual([...box.querySelectorAll('.plugins-row')].map(r => r.querySelector('.plugins-row-meta').textContent), ['uv · 1.2 · used by 1 project']);
    assert.match(env.body.querySelector('.sv-installed-msg').textContent, /pipx could not be asked/);
  } finally { env.dom.window.close(); }
  const none = setup({ search: listOf(ONE), installed: () => ({ uv: okWith(TOOL({ known: false })), pipx: { state: 'missing' } }) });
  try {
    none.show(); await tick(); await tick();
    assert.equal(installedBox(none.body).hidden, true);
    assert.equal(none.body.querySelector('.sv-installed-msg').textContent, '');
  } finally { none.dom.window.close(); }
});

test('Update and Remove read once more, name who uses the server, and run nothing without a yes', async () => {
  for (const [label, action] of [['Update', 'update'], ['Remove', 'remove']]) {
    for (const yes of [false, true]) {
      const env = setup({ search: offline, dialog: yes, installed: (n) => ({ uv: okWith(TOOL({ projects: n < 2 ? [] : [{ name: 'Alpha', sessions: 2 }, { name: 'Beta', sessions: 0 }] })), pipx: { state: 'missing' } }) });
      try {
        env.window.api.platform = 'win32';
        env.show(); await tick(); await tick();
        const box = installedBox(env.body);
        box.querySelector('.plugins-row-open').click();
        assert.match(box.textContent, /No project names it/);
        buttonsNamed(box, label)[0].click(); await tick(); await tick(); await tick();
        const [asked] = plain(env.calls.dialogs);
        assert.equal(asked.title, `${label} demo-mcp?`);
        assert.match(asked.message, /2 running sessions may still use it\..*files in use/);
        assert.deepEqual(asked.details.map(d => d.value), ['uv, version 1.2', 'Alpha (2 running sessions), Beta', TOOL()[action]]);
        assert.deepEqual([asked.initialFocus, asked.tone], ['cancel', action === 'remove' ? 'danger' : 'warning']);
        assert.deepEqual(plain(env.calls.installs), yes ? [{ action, runtime: 'uv', identifier: 'demo-mcp', projectPath: null }] : []);
        assert.equal(buttonsNamed(box, 'Check again').length, yes ? 1 : 0);
      } finally { env.dom.window.close(); }
    }
  }
});

test('a removed server leaves the list and is named; a manager that gives no answer changes nothing', async () => {
  const answers = [okWith(TOOL()), okWith(TOOL()), { state: 'unknown', onPath: true }, okWith()];
  const env = setup({ search: listOf(ONE), installed: (n) => ({ uv: answers[Math.min(n, 4) - 1], pipx: { state: 'missing' } }) });
  try {
    env.show(); await tick(); await tick();
    const box = installedBox(env.body);
    box.querySelector('.plugins-row-open').click();
    buttonsNamed(box, 'Remove')[0].click(); await tick(); await tick(); await tick();
    env.calls.back(); await tick(); await tick();
    const line = () => env.body.querySelector('.sv-installed-msg').textContent;
    assert.match(line(), /^uv could not be asked/);
    assert.match(box.textContent, /Installed with uv, version 1\.2/, 'what it held before stays');
    buttonsNamed(box, 'Check again')[0].focus();
    buttonsNamed(box, 'Check again')[0].click(); await tick(); await tick();
    assert.equal(line(), 'demo-mcp is not installed any more.');
    assert.equal(box.hidden, true);
    assert.equal(env.window.document.activeElement, env.body.querySelector('.sv-addon-search input'));
    env.window.dispatchEvent(new env.window.Event('focus')); await tick();
    assert.equal(env.calls.reads, 4, 'nothing is waited for any more');
  } finally { env.dom.window.close(); }
});

test('a manager that gives no answer to the read before the question stops there', async () => {
  const env = setup({ search: offline, installed: (n) => ({ uv: n < 2 ? okWith(TOOL()) : { state: 'unknown', onPath: true }, pipx: { state: 'missing' } }) });
  try {
    env.show(); await tick(); await tick();
    const box = installedBox(env.body);
    box.querySelector('.plugins-row-open').click();
    buttonsNamed(box, 'Remove')[0].click(); await tick(); await tick(); await tick();
    assert.deepEqual([env.calls.dialogs.length, env.calls.installs.length], [0, 0]);
    assert.match(box.textContent, /uv could not be asked\. Try again\./);
  } finally { env.dom.window.close(); }
});

/** The installed list with its first page open; `reads` answers the n-th read, a promise included. */
async function openInstalled(reads, extra) {
  const env = setup({ search: offline, installed: reads, ...extra });
  env.show(); await tick(); await tick();
  const box = installedBox(env.body);
  box.querySelector('.plugins-row-open').click();
  return { env, box, line: () => env.body.querySelector('.sv-installed-msg').textContent };
}
const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };
const both = (uv) => ({ uv, pipx: { state: 'missing' } });

test('one question at a time, on what was read last, and none after leaving the page', async () => {
  const late = [];
  const { env, box } = await openInstalled((n) => (n < 2 ? both(okWith(TOOL())) : new Promise(r => late.push(r))));
  try {
    buttonsNamed(box, 'Update')[0].click();
    buttonsNamed(box, 'Remove')[0].click();
    buttonsNamed(box, 'Remove')[0].click(); await settle();
    assert.equal(late.length, 1);
    late[0](both(okWith(TOOL({ projects: [{ name: 'Alpha', sessions: 3 }] })))); await settle();
    assert.deepEqual(plain(env.calls.dialogs).map(d => [d.title, d.details[1].value]), [['Update demo-mcp?', 'Alpha (3 running sessions)']]);
    assert.equal(env.calls.installs.length, 1);
    buttonsNamed(box, 'Remove')[0].click(); await settle();
    box.querySelector('.plugins-back').click();
    late[1](both(okWith(TOOL()))); await settle();
    assert.equal(env.calls.dialogs.length, 1, 'the page was left before the question');
  } finally { env.dom.window.close(); }
});

test('a read that failed or answered nothing leads to no question', async () => {
  for (const kind of ['failed', 'empty']) {
    const late = [];
    const { env, box } = await openInstalled((n) => (n < 2 ? both(okWith(TOOL())) : new Promise((r, no) => late.push({ r, no }))));
    try {
      buttonsNamed(box, 'Remove')[0].click(); await settle();
      if (kind === 'failed') late[0].no(new Error('gone'));
      else late[0].r(null);
      await settle();
      assert.equal(env.calls.dialogs.length, 0, kind);
      assert.match(box.textContent, /uv could not be asked\. Try again\./, kind);
      buttonsNamed(box, 'Remove')[0].click(); await settle();
      assert.equal(late.length, 2, 'the next click works again');
    } finally { env.dom.window.close(); }
  }
});

test('no answer is never a removal: unsure keeps the list, gone from PATH empties it without a word about the server', async () => {
  for (const [state, stays] of [['unknown', true], ['missing', false]]) {
    const { env, box, line } = await openInstalled((n) => both(n < 3 ? okWith(TOOL()) : { state }));
    try {
      buttonsNamed(box, 'Remove')[0].click(); await settle();
      env.calls.back(); await settle();
      assert.doesNotMatch(line(), /not installed any more/, state);
      assert.equal(box.hidden, !stays, state);
      assert.match(line(), stays ? /uv could not be asked/ : /uv was not found on PATH\./, state);
    } finally { env.dom.window.close(); }
  }
});

test('two environments of one package are told apart', async () => {
  const plainOne = TOOL();
  const dev = TOOL({ id: 'demo-mcp-dev', version: '2', remove: 'pipx uninstall demo-mcp-dev' });
  const { env, box, line } = await openInstalled((n) => ({ uv: { state: 'missing' }, pipx: n < 3 ? okWith(plainOne, dev) : okWith(dev) }));
  try {
    box.querySelector('.plugins-back').click();
    assert.deepEqual([...box.querySelectorAll('.plugins-row-open')].map(b => b.textContent.split('pipx')[0]), ['demo-mcp', 'demo-mcp (demo-mcp-dev)']);
    box.querySelector('.plugins-row-open').click();
    buttonsNamed(box, 'Remove')[0].click(); await settle();
    env.calls.back(); await settle();
    assert.equal(line(), 'demo-mcp is not installed any more.');
    box.querySelector('.plugins-row-open').click();
    assert.deepEqual(buttonsNamed(box, 'Check again'), []);
    buttonsNamed(box, 'Update')[0].click(); await settle();
    env.calls.back(); await settle();
    assert.equal(buttonsNamed(box, 'Check again').length, 1, 'the same version is no update');
    assert.equal(plain(env.calls.installs)[1].identifier, 'demo-mcp-dev');
  } finally { env.dom.window.close(); }
});

test('a server gone before the question is said, and a second click elsewhere is not silent', async () => {
  const late = [];
  const other = TOOL({ id: 'other-mcp', name: 'other-mcp' });
  const { env, box, line } = await openInstalled((n) => (n < 2 ? both(okWith(TOOL(), other)) : new Promise(r => late.push(r))));
  try {
    buttonsNamed(box, 'Remove')[0].click(); await settle();
    box.querySelector('.plugins-back').click();
    box.querySelectorAll('.plugins-row-open')[1].click();
    buttonsNamed(box, 'Remove')[0].click(); await settle();
    assert.match(box.textContent, /Try again in a moment/);
    late[0](both(okWith(other))); await settle();
    assert.equal(line(), 'demo-mcp is not installed any more.');
    assert.equal(env.calls.dialogs.length, 0);
  } finally { env.dom.window.close(); }
});

test('an npm server installs, is asked about alone, and is not mixed up with a PyPI package of its name', async () => {
  const npmOne = { name: 'io.example/npm', packages: [
    { registry: 'npm', identifier: '@demo/mcp', commands: [{ runtime: 'npm', install: 'npm install -g "@demo/mcp"' }] },
    { registry: 'pypi', identifier: 'demo-mcp', commands: [{ runtime: 'uv', install: 'uv tool install demo-mcp' }] },
    { registry: 'npm', identifier: 'demo-mcp', commands: [{ runtime: 'npm', install: 'npm install -g demo-mcp' }] }] };
  const held = { uv: okWith(TOOL({ known: false })), pipx: { state: 'missing' }, npm: okWith() };
  const tool = TOOL({ id: '@demo/mcp', name: '@demo/mcp', update: 'npm install -g "@demo/mcp@latest"', remove: 'npm uninstall -g "@demo/mcp"' });
  const env = setup({ search: listOf(npmOne), installed: (n) => (n < 2 ? held : n === 2 ? { ...held, npm: okWith(tool) } : { npm: okWith(tool) }) });
  try {
    const detail = await openFirst(env);
    assert.equal(buttonsNamed(detail, 'Install').length, 2, 'the npm packages; uv holds the PyPI one');
    buttonsNamed(detail, 'Install')[0].click(); await settle();
    const [asked] = plain(env.calls.dialogs);
    assert.match(asked.message, /install scripts run at once/);
    assert.equal(asked.details[1].value, '@demo/mcp (npm)');
    env.calls.back(); await settle();
    assert.match(detail.textContent, /Installed with npm, version 1\.2/);
    assert.equal(buttonsNamed(detail, 'Install').length, 1);
    buttonsNamed(detail, 'Remove')[0].click(); await settle();
    assert.equal(env.calls.asked, 'npm');
    assert.deepEqual(plain(env.calls.installs).at(-1), { action: 'remove', runtime: 'npm', identifier: '@demo/mcp', projectPath: null });
    assert.match(detail.textContent, /Installed with uv/, 'what was not asked stays');
  } finally { env.dom.window.close(); }
});

test('reads of one manager and of all may overlap: neither answer is lost, and a silent manager is not forgotten', async () => {
  const late = [];
  const npmTool = TOOL({ id: 'npm-mcp', name: 'npm-mcp', update: 'npm install -g npm-mcp@latest', remove: 'npm uninstall -g npm-mcp' });
  const all = (npm) => ({ uv: okWith(TOOL()), pipx: { state: 'missing' }, npm });
  const { env, box, line } = await openInstalled((n) => (n < 3 ? all(okWith(npmTool)) : new Promise(r => late.push(r))));
  try {
    box.querySelector('.plugins-back').click();
    box.querySelectorAll('.plugins-row-open')[1].click();
    buttonsNamed(box, 'Remove')[0].click(); await settle();   // of npm-mcp, handed over
    env.calls.back(); await tick();                            // a full read is out
    box.querySelector('.plugins-back').click();
    box.querySelectorAll('.plugins-row-open')[0].click();
    buttonsNamed(box, 'Update')[0].click(); await tick();      // and one of uv alone
    late[1]({ uv: okWith(TOOL({ version: '1.9' })) }); await settle();
    assert.equal(env.calls.dialogs.length, 2, 'the uv question comes');
    late[0](all(okWith())); await settle();
    assert.equal(line(), 'npm-mcp is not installed any more.', 'the full answer still counts for npm');
    assert.match(box.textContent, /version 1\.9/, 'and does not bring back the older uv answer');
  } finally { env.dom.window.close(); }

  const silentEnv = await openInstalled((n) => (n < 3 ? all(okWith(npmTool)) : n === 3 ? all({ state: 'unknown', onPath: true }) : { uv: okWith(TOOL()) }));
  try {
    const b = silentEnv.box;
    b.querySelector('.plugins-back').click();
    b.querySelectorAll('.plugins-row-open')[1].click();
    buttonsNamed(b, 'Remove')[0].click(); await settle();
    silentEnv.env.calls.back(); await settle();
    assert.match(silentEnv.line(), /npm could not be asked/);
    b.querySelector('.plugins-back').click();
    b.querySelectorAll('.plugins-row-open')[0].click();
    buttonsNamed(b, 'Update')[0].click(); await settle();
    assert.equal(silentEnv.line(), '', 'uv answered, and nothing is said of npm');
    assert.equal(b.querySelectorAll('.plugins-row').length, 2, 'npm keeps what it held');
  } finally { silentEnv.env.dom.window.close(); }
});

test('a manager gone from PATH stays in mind while another is read alone, and a second return reads once more', async () => {
  const npmTool = TOOL({ id: 'npm-mcp', name: 'npm-mcp' });
  const { env, box, line } = await openInstalled((n) => (n < 3 ? { uv: okWith(TOOL()), npm: okWith(npmTool) } : n === 3 ? { uv: okWith(TOOL()), npm: { state: 'missing' } } : { uv: okWith(TOOL()) }));
  try {
    box.querySelector('.plugins-back').click();
    box.querySelectorAll('.plugins-row-open')[1].click();
    buttonsNamed(box, 'Remove')[0].click(); await settle();
    env.calls.back(); await settle();
    assert.equal(line(), 'npm was not found on PATH.');
    box.querySelector('.plugins-row-open').click();
    buttonsNamed(box, 'Update')[0].click(); await settle();
    assert.doesNotMatch(line(), /not installed any more/);
    const { reads } = env.calls;
    env.calls.back(); env.calls.back(); env.calls.back(); await settle();
    assert.equal(env.calls.reads, reads + 2, 'the one that runs, and one after it');
  } finally { env.dom.window.close(); }
});

test('a link or an alias has no Update and says why', async () => {
  const { update, ...linked } = TOOL({ foreign: true });
  assert.ok(update);
  const { env, box } = await openInstalled(() => both(okWith(linked)));
  try {
    assert.deepEqual([buttonsNamed(box, 'Update').length, buttonsNamed(box, 'Remove').length], [0, 1]);
    assert.match(box.textContent, /not updated from here/);
  } finally { env.dom.window.close(); }
});

test('a wait ends after ten minutes', async () => {
  const { env, box } = await openInstalled(() => both(okWith(TOOL())));
  try {
    buttonsNamed(box, 'Update')[0].click(); await settle();
    const now = env.window.Date.now();
    env.window.Date.now = () => now + 11 * 60 * 1000;
    env.calls.back(); await settle();
    assert.deepEqual(buttonsNamed(box, 'Check again'), []);
    const { reads } = env.calls;
    env.window.dispatchEvent(new env.window.Event('focus')); await tick();
    assert.equal(env.calls.reads, reads);
  } finally { env.dom.window.close(); }
});

test('an update is seen once the version is another', async () => {
  const env = setup({ search: offline, installed: (n) => ({ uv: okWith(TOOL({ version: n < 4 ? '1.2' : '1.3' })), pipx: { state: 'missing' } }) });
  try {
    env.show(); await tick(); await tick();
    const box = installedBox(env.body);
    box.querySelector('.plugins-row-open').click();
    buttonsNamed(box, 'Update')[0].click(); await tick(); await tick(); await tick();
    env.calls.back(); await tick(); await tick();
    assert.equal(buttonsNamed(box, 'Check again').length, 1);
    buttonsNamed(box, 'Check again')[0].click(); await tick(); await tick();
    assert.match(box.textContent, /version 1\.3/);
    assert.deepEqual(buttonsNamed(box, 'Check again'), []);
  } finally { env.dom.window.close(); }
});

test('a registry server that is installed can be updated and removed from its own page', async () => {
  const env = setup({ search: listOf(ONE), installed: () => ({ uv: okWith(TOOL({ known: false })), pipx: { state: 'missing' } }) });
  try {
    const detail = await openFirst(env);
    assert.deepEqual([buttonsNamed(detail, 'Update').length, buttonsNamed(detail, 'Remove').length, buttonsNamed(detail, 'Install').length], [1, 1, 0]);
    buttonsNamed(detail, 'Remove')[0].click(); await tick(); await tick(); await tick();
    assert.deepEqual(plain(env.calls.installs), [{ action: 'remove', runtime: 'uv', identifier: 'demo-mcp', projectPath: null }]);
  } finally { env.dom.window.close(); }
});

test('servers from the official registry say so', async () => {
  const { dom, body } = setup({ search: () => ({ ok: true, from: 'official', results: [{ name: 'a', packages: [] }] }) });
  try {
    buttonsNamed(body, 'Search')[0].click(); await tick(); await tick();
    assert.match(body.textContent, /GitHub's registry did not answer\. These come from the official MCP Registry\./);
  } finally { dom.window.close(); }
});

test('a settings search keeps a matching row and hides the others (rows are .settings-field)', () => {
  const { dom, window, body } = setup();
  try {
    // The settings search's own rule (settings-panel.js applyGlobalSearch): a field shows when its text holds the query.
    const visible = (q) => [...body.querySelectorAll('.settings-cat .settings-field')]
      .filter(f => f.textContent.toLowerCase().includes(q.toLowerCase()))
      .map(f => f.dataset.key).filter(Boolean);
    // A row holds the name and its one state; the summary and the licence are on its page (spec 40 D1).
    assert.deepEqual(visible('Demo Docs'), ['demo-docs']);
    assert.deepEqual(visible('not checked yet'), ids(window));
    assert.deepEqual(visible('no such thing'), []);
  } finally { dom.window.close(); }
});

// --- Add to project (T6): the picker and the hand-off. ---

const PROJECTS = { ok: true, projects: [
  { projectPath: '/work/zeta', displayName: 'Zeta', registered: true },
  { projectPath: '/work/alpha', displayName: '', registered: true },
  { projectPath: '/work/hidden', displayName: 'Hidden', registered: true, hidden: true },
  { projectPath: '/work/gone', displayName: 'Gone', registered: true, missing: true },
  { projectPath: '/work/alpha/.claude/worktrees/wt1', displayName: 'wt1', registered: true, worktreeRoot: '/work/alpha' },
  { projectPath: '/work/<b>odd</b>', displayName: '<img src=x onerror="window.__pwned=1">', registered: true },
  // Not on the list: one a backend's config alone knows, and one the user removed.
  { projectPath: '/work/config-only', displayName: '', registered: false, configOnly: true },
  { projectPath: '/work/removed', displayName: 'Removed', registered: false, removedAt: 1 },
] };

test('the project list is read on the first show only, and lists only projects on the list, present and not worktrees, as text', async () => {
  const { dom, window, body, calls, show } = setup({ projects: PROJECTS });
  try {
    let picker = openAddon(body, 'demo-code').querySelector('select');
    assert.equal(picker.disabled, true, 'nothing to pick before the list is read');
    await tick();
    assert.equal(calls.projects, 0, 'not read at bind');
    show(); await tick(); await tick();
    show(); await tick();
    assert.equal(calls.projects, 1);
    assert.equal(picker.disabled, false, 'an open page is filled in place');
    picker = openAddon(body, 'demo-docs').querySelector('select');
    const options = [...picker.options].slice(1).map(o => [o.value, o.textContent]);
    assert.deepEqual(JSON.parse(JSON.stringify(options)), [
      ['/work/<b>odd</b>', '<img src=x onerror="window.__pwned=1">'],
      ['/work/alpha', 'alpha'],
      ['/work/zeta', 'Zeta'],
    ]);
    assert.equal(picker.querySelector('img, b'), null);
    assert.equal(window.__pwned, undefined);
    assert.equal(picker.disabled, false);
    assert.ok(picker.classList.contains('settings-select'));
  } finally { dom.window.close(); }
});

test('a failed or empty project list says so and offers nothing to press', async () => {
  for (const [projects, words] of [[{ error: 'nope' }, /could not be read/], [{ ok: true, projects: [] }, /No project to add to yet/]]) {
    const { dom, body, show } = setup({ projects });
    try {
      show(); await tick(); await tick();
      const row = openAddon(body, 'demo-docs');
      assert.match(row.querySelector('select').options[0].textContent, words);
      assert.equal([...row.querySelectorAll('button')].find(b => b.textContent === 'Add to project').disabled, true);
    } finally { dom.window.close(); }
  }
});

test('Add to project warns, then opens the project with the catalog id as the seed; Cancel opens nothing', async () => {
  const run = async (dialog) => {
    const env = setup({ projects: PROJECTS, dialog });
    env.show(); await tick(); await tick();
    const row = openAddon(env.body, 'demo-data');
    row.querySelector('select').value = '/work/zeta';
    [...row.querySelectorAll('button')].find(b => b.textContent === 'Add to project').click();
    await tick(); await tick();
    return env;
  };
  const yes = await run(true);
  try {
    assert.equal(yes.calls.dialogs.length, 1);
    assert.match(yes.calls.dialogs[0].message, /not saved are lost/);
    assert.deepEqual(JSON.parse(JSON.stringify(yes.calls.opened)), [{ scope: 'project', projectPath: '/work/zeta', seed: { addon: 'demo-data' } }]);
  } finally { yes.dom.window.close(); }
  const no = await run(false);
  try {
    assert.equal(no.calls.dialogs.length, 1);
    assert.deepEqual(no.calls.opened, []);
  } finally { no.dom.window.close(); }
});

test('Add to project without a chosen project asks for one and opens nothing', async () => {
  const { dom, body, calls, show } = setup({ projects: PROJECTS });
  try {
    show(); await tick(); await tick();
    const row = openAddon(body, 'demo-code');
    [...row.querySelectorAll('button')].find(b => b.textContent === 'Add to project').click();
    await tick();
    assert.match(body.textContent, /Choose a project first\./);
    assert.deepEqual(calls.dialogs, []);
    assert.deepEqual(calls.opened, []);
  } finally { dom.window.close(); }
});

test('in a project window the page offers "Add to this project" and no picker, and reads no project list (E9)', async () => {
  const dom = new JSDOM(PAGE, { url: 'http://localhost/', runScripts: 'outside-only' });
  try {
    const ctx = dom.getInternalVMContext();
    for (const rel of SCRIPTS) vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
    const { window } = dom;
    window.MCP_ADDON_CATALOG = EXAMPLE;
    let projectsRead = 0;
    window.api = { getProjectsAdmin: async () => { projectsRead++; return { ok: true, projects: [] }; }, checkExternalMcp: async () => ({ ok: true, results: [] }) };
    const added = [];
    const body = window.document.getElementById('body');
    window.settingsExternalMcp.bindAddons(body, new window.AbortController().signal, { projectAdd: (item) => added.push(item.id) });
    const showIt = () => body.querySelector('section[data-cat="mcp-addons"]').dispatchEvent(new window.CustomEvent('settings-cat-shown', { bubbles: true }));
    showIt(); await tick();
    showIt(); await tick();
    const page = openAddon(body, 'demo-code');
    assert.equal(page.querySelector('select'), null);
    buttonsNamed(page, 'Add to this project')[0].click();
    assert.deepEqual(added, ['demo-code']);
    assert.equal(projectsRead, 0);
  } finally { dom.window.close(); }
});

test('two registry hits with one name are two rows, each opening its own page', async () => {
  const { dom, body } = setup({
    search: () => ({ ok: true, results: [
      { name: 'same', description: 'first one', packages: [] },
      { name: 'same', description: 'second one', packages: [] },
    ] }),
  });
  try {
    buttonsNamed(body, 'Search')[0].click(); await tick(); await tick();
    assert.equal(resultRows(body).length, 2);
    resultRows(body)[1].querySelector('.plugins-row-open').click();
    assert.match(body.querySelector('.sv-registry-results .plugins-detail').textContent, /second one/);
  } finally { dom.window.close(); }
});

test('Check again updates an open catalog page in place', async () => {
  let state = 'missing';
  const { dom, body, show } = setup({ check: answering(() => ({ state })) });
  try {
    show(); await tick(); await tick();
    const page = openAddon(body, 'demo-code');
    assert.match(page.textContent, /uv: not found on PATH/);
    state = 'found';
    buttonsNamed(body, 'Check again')[0].click(); await tick(); await tick();
    assert.equal(body.querySelector('.sv-addon-catalog .plugins-detail [data-addon]'), page, 'the same page, not rebuilt');
    assert.match(page.textContent, /uv: found/);
  } finally { dom.window.close(); }
});
