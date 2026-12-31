'use strict';
// #212 — the renderer must not name a backend, and `integrations` is what replaced the one place that
// still did (`if (backend.id === 'claude')` gated the block onto Claude's gear page).
//
// The declaration is now the whole contract, and it spans three files that nothing else ties together:
//   backends/<id>/index.js   declares the fields
//   main.js                  passes the declaration over IPC (`backends-list`)
//   backends-panel.js        renders whatever arrived
//   settings-panel.js        reads the control back at save time, BY ITS `domId`
//
// That last hop is a bare string shared across two files with no import between them: rename `domId` on
// one side and the toggle keeps rendering, keeps taking clicks, and silently stops saving. Nothing else
// in the suite would notice — settings-panel.js falls back to the stored value when the control is
// absent (deliberately: the gear page is usually not in the DOM). So the fallback that makes the save
// path safe is exactly what would hide the break. Hence this file.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const claude = require('../src/backends/claude');
const codex = require('../src/backends/codex');
const agy = require('../src/backends/agy');
const hermes = require('../src/backends/hermes');
const pi = require('../src/backends/pi');

const BACKENDS = [claude, codex, agy, hermes, pi];

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('an integrations declaration is complete and typed', () => {
  for (const backend of BACKENDS) {
    if (!backend.integrations) continue;   // declaring none is the normal case, not a defect
    const spec = backend.integrations;
    assert.ok(spec.title, `${backend.id}: integrations needs a title — it is the section heading`);
    assert.ok(Array.isArray(spec.fields) && spec.fields.length,
      `${backend.id}: an integrations block with no fields renders an empty section`);
    for (const f of spec.fields) {
      assert.ok(f.id, `${backend.id}: an integration field needs an id — it IS the setting key`);
      assert.ok(f.domId, `${backend.id}.${f.id} needs a domId — settings-panel.js finds the control by it`);
      assert.ok(['toggle', 'select'].includes(f.type),
        `${backend.id}.${f.id}: "toggle" and "select" are the types backends-panel.js renders; a new one needs a branch there`);
      if (f.type === 'select') assert.ok(f.choices.includes(f.default), `${backend.id}.${f.id}: the default is one of the choices`);
      assert.ok(f.label, `${backend.id}.${f.id} needs a label — it is rendered`);
      assert.ok(f.description, `${backend.id}.${f.id} needs a description — every other settings control has one`);
    }
  }
});

// Declaring NO integrations is the normal case, so every test above passes vacuously for a backend that
// declares none — including Claude, if the declaration were ever dropped. It must not be: settings-panel.js
// still carries the other half (it writes the hook via `configureAttentionHook` when the value changes),
// so losing the declaration leaves a save path for a setting that has no control anywhere. The toggle
// would simply be gone from the UI, with the suite green.
test('claude still declares the attention hook — the save path has no other control', () => {
  const fields = ((claude.integrations || {}).fields || []).map(f => f.id);
  assert.ok(fields.includes('attentionHooks'),
    'claude must declare attentionHooks: settings-panel.js writes the hook on change, but only this declaration renders the toggle that changes it');
});

// Every backend describes ITSELF. The settings list used to hold the five blurbs in a map keyed by id
// (#212), so adding a backend meant editing the renderer to make it look finished — and a backend whose
// author forgot got a blank line under its name, with nothing to say so.
test('every backend carries its own one-line description', () => {
  for (const b of BACKENDS) {
    assert.ok(b.description, `${b.id} declares no description — the Backends list would render a blank line`);
    assert.ok(!/\n/.test(b.description), `${b.id}'s description must be one line — it renders in a single row`);
  }
});

// The declaration is useless if it cannot reach the renderer. `backends-list` hand-picks the JSON-safe
// fields off the descriptor, so a capability that is not named there simply never arrives — which looks
// exactly like "the backend declares nothing" and renders nothing, with no error.
test('backends-list carries the integrations declaration over IPC', () => {
  assert.match(read('src/main.js'), /integrations:\s*backends\.integrationsOf\(b\)/,
    'main.js `backends-list` must pass `integrations` through, or the panel never sees it');
  assert.match(read('src/main.js'), /endpointEnv:\s*b\.endpointEnv/,
    'main.js `backends-list` must pass `endpointEnv` through, or the profile editor hides the Endpoint fields for every base');
  assert.match(read('src/main.js'), /description:\s*b\.description/,
    'main.js `backends-list` must pass `description` through, or the Backends list renders blank lines');
});

// #972: what only a template's descriptor carries has to reach the window too. Its base and its own options were not in the
// projection, so every template read as one on Claude and what its record set reached no launch, with the tests of both
// halves green. The fields are derived: what a real template descriptor has and its base has not.
test('backends-list passes every template-only field the renderer reads, and never the env', () => {
  const backends = require('../src/backends');
  const profiles = require('../src/backends/profiles');
  const record = { id: 'tpl', name: 'T', backendId: 'codex', options: { model: 'm' }, env: { KEY: 'v' } };
  backends.init({ getGlobalSettings: () => ({}), profiles: { list: () => [record], get: () => record } });
  let only;
  try {
    const base = backends.get('codex');
    only = Object.keys(backends.get('tpl')).filter((k) => !(k in base));
  } finally { backends.init({ getGlobalSettings: () => ({}), profiles }); }
  const src = stripComments(read('src/main.js'));
  const at = src.indexOf("ipcMain.handle('backends-list'");
  const projection = src.slice(at, src.indexOf('ipcMain.handle(', at + 1));
  const readers = ['src/renderer/dialogs/dialogs.js', 'src/renderer/panels/backends-panel.js', 'src/shared/backend-modes.js'].map((f) => stripComments(read(f))).join('\n');
  const wanted = only.filter((k) => k !== 'isProfile' && new RegExp(`\\.${k}\\b`).test(readers));
  for (const known of ['baseId', 'baseLabel', 'templateOptions']) assert.ok(wanted.includes(known), `${known} is found; if not, this test is about nothing`);
  for (const field of wanted) assert.match(projection, new RegExp(`\\b${field}:[^\\n]*\\bb\\.${field}\\b`), `backends-list must pass \`${field}\` through`);
  assert.doesNotMatch(projection, /templateEnv/, 'the env of a template can hold a key and stays in main');
});

// Every declared domId must be one settings-panel.js actually reads back. This is the hop with no
// import graph behind it.
test('every declared integration domId is read by the save path', () => {
  const savePath = read('src/renderer/panels/settings-panel.js');
  for (const backend of BACKENDS) {
    for (const f of (backend.integrations || {}).fields || []) {
      assert.ok(savePath.includes(`#${f.domId}`),
        `${backend.id}.${f.id}: settings-panel.js never reads #${f.domId}, so the toggle renders but never saves`);
      assert.ok(savePath.includes(`settings.${f.id}`),
        `${backend.id}.${f.id}: settings-panel.js never writes settings.${f.id}`);
    }
  }
});

// The other half of #212: dialogs.js used to emit Anthropic's logo as a raw SVG string, but only when the
// backend id read `claude`. The logo now lives in backend-icons.js's ART map and Claude reaches it by
// declaring `icon: 'anthropic'` — so the popover calls one code path for every backend.
//
// That declaration is a bare slug matched against a map in another file, with nothing importing either
// end: rename one side and Claude quietly falls back to a "C" monogram. Nobody would call that a crash,
// which is precisely why it needs a test rather than an eye.
test('a declared icon slug resolves to real artwork', () => {
  const src = read('src/renderer/backends/backend-icons.js');
  // The ART keys, read off the source — the renderer has no module system, so it cannot be required.
  const artBlock = src.slice(src.indexOf('var ART = {'), src.indexOf('function colourFor'));
  assert.ok(artBlock.includes("anthropic: {"), 'the ART map must still hold the anthropic artwork');
  assert.equal(claude.icon, 'anthropic',
    'claude declares the slug the ART map is keyed by; rename either side and the popover silently shows a monogram');
});

// The point of the whole exercise: the renderer renders what the descriptor declares, and does not know
// who declared it. #212's acceptance: these files "contain no backend id literal except where a comment
// states it is reading a legacy record".
//
// An earlier version of this test searched for the literal string `id === '<id>'` and was GREEN while
// `backends-panel.js` held `const isClaudeBase = () => baseId === 'claude'` — the capital I in `baseId`
// was enough to slip past it. A test that only finds the spelling you happened to remove is a test that
// certifies whatever you did not think of, so match the SHAPE instead: any comparison against a backend
// id, in either order, either quote style, `==` or `===`.
const ID_COMPARE = (id) => new RegExp(
  `(===?\\s*['"]${id}['"])|(['"]${id}['"]\\s*===?)`,
);

// Strip comments so prose may explain WHY a backend is named while code may not. The shared stripper, not
// two regexes written here: this file used to remove BLOCK comments first, which lets a `/**` inside a line
// comment open a block and delete real code from what this guard scans. Over-stripping can only HIDE a
// violation from a guard, so nothing would have reported it. See `test/helpers/strip-comments.js` for the
// measurement and for what the stripper still cannot do.
const { stripComments } = require('./helpers/strip-comments');

// The names a file may bind a backend id to, each because it is NOT a guess: a record written before the
// multi-LLM era, or a coupling in another module that this file only reports. Anything else must resolve to
// the first launchable backend. Adding a name here is meant to be a deliberate act — say why.
const ALLOWED_BINDINGS = {
  'src/renderer/panels/backends-panel.js': [
    'LEGACY_TEMPLATE_BASE',      // a template record from before #161 carries no backendId
  ],
  'src/renderer/dialogs/dialogs.js': [
    'LEGACY_TEMPLATE_BASE',      // ditto, for a template's baseId
  ],
  // #146 — the welcome tour names capability ids (`attentionHooks`, `mcpEmulation`) and asks the
  // registry which backend declares them, so it binds no backend id at all.
  'src/renderer/dialogs/welcome-tour.js': [],
  // #989 — draws main's `{ paused, inUse }`; no backend and no session.
  'src/renderer/shell/statusbar-idle.js': [],
  // #229 — it reads `openedWithCommand`, the answer the BACKEND gave and the core stamped onto the row.
  // No backend id, and no transcript grammar either: the derivation never leaves the backend's folder.
  'src/renderer/lib/continuation-title.js': [],
  // #960 — places a search hit in what the viewer drew; it is handed role, text and time, never an entry.
  'src/renderer/lib/search-hit.js': [],
  // #779 — reads a paste's HTML; no backend, no format of any CLI.
  'src/renderer/lib/rich-paste.js': [],
  // #878 — the launch form's model list and levels per model; reads the rows main sends and the form's attributes.
  'src/renderer/lib/model-choices.js': [],
  'src/renderer/panels/settings-panel.js': [],
  'src/renderer/panels/settings-tags.js': [],
  'src/renderer/panels/settings-maintenance.js': [],
  'src/renderer/panels/settings-shortcuts.js': [],
  'src/renderer/panels/settings-project-tags.js': [],
  'src/renderer/panels/settings-external-mcp.js': [],
  // #918 T8 — other projects' access and the global ask setting; names no backend.
  'src/renderer/panels/settings-mcp-access.js': [],
  'src/renderer/panels/settings-browser-access.js': [],
  // #803 T6 — the Plugins manager's list-to-detail kit; it is handed rows and callbacks and names no backend.
  'src/renderer/panels/plugins-kit.js': [],
  // #803 T9 — the Plugins, Apps and Skills views; every label, state and sentence is served by main.
  'src/renderer/panels/plugins-views.js': [],
  'src/renderer/panels/plugins-resources.js': [],
  // #803 T10 — the Plugins group of the settings screen: nav, sections, wiring; names no backend.
  'src/renderer/panels/settings-instructions.js': [],
  'src/renderer/panels/settings-ssh.js': [],
  'src/renderer/panels/settings-plugins.js': [],
  'src/renderer/panels/settings-global-html.js': [],
  'src/renderer/shell/session-restore.js': [],
  'src/renderer/shell/detach-window.js': [],
  'src/renderer/shell/statusbar-usage.js': [],
  'src/renderer/shell/usage-tray.js': [],
  'src/renderer/shell/usage-tray-icon.js': [],
  'src/renderer/shell/search-bar.js': [],
  'src/renderer/shell/native-notifications.js': [],
  'src/renderer/shell/attention-engine.js': [],
  'src/renderer/shell/sidebar-collapse.js': [],
  // #614 — staged prompts. The queue is keyed by session id and gated on the shared status vocabulary,
  // so no backend has a queue of its own here and none is named.
  'src/renderer/shell/prompt-queue.js': [],
  'src/renderer/shell/prompt-staging.js': [],
  // #615 — the terminal's attention frame. `needs-attention` is formed backend-neutrally for every
  // backend, and a per-backend list here would be exactly the id reflex 5 forbids: where a backend states
  // no reason, the caption is the neutral sentence, not a missing frame.
  'src/renderer/terminal/terminal-attention-notice.js': [],
  'src/renderer/shell/sidebar-filters.js': [],
  'src/renderer/shell/sidebar-sort.js': [],
  'src/renderer/shell/session-ipc.js': [],
  'src/renderer/shell/away-overview-view.js': [],
  'src/renderer/shell/presence-report.js': [],
  'src/renderer/shell/stall-report.js': [],
  'src/renderer/shell/terminal-pressure.js': [],
  'src/renderer/shell/pixel-icon.js': [],
  // #225 — the eight files #212's acceptance did not scope. Every one of them is now either a documented
  // migration or a resolution to the first launchable backend, so seven of the eight bind nothing at all.
  'src/renderer/backends/backend-registry.js': [
    'LEGACY_SESSION_BACKEND',    // a session row indexed before provenance existed WAS Claude
  ],
  'src/renderer/app.js': [],
  'src/renderer/session/timeline-view.js': [],
  'src/renderer/session/flow-view.js': [],
  'src/shared/flow-text.js': [],
  'src/shared/backend-modes.js': [],
  'src/renderer/shell/sidebar.js': [],
  // #218 splits the monoliths. A new file is NOT covered by these guards until it is listed here —
  // they iterate this map, not the directory — so a split that forgets a line moves code out from
  // under the check and reports nothing. Add the file WITH its split.
  'src/renderer/shell/sidebar-subagents.js': [],
  'src/renderer/shell/spring-cleaning.js': [],
  'src/renderer/shell/sidebar-session-row.js': [],
  'src/renderer/shell/sidebar-lineage.js': [],
  'src/renderer/shell/sidebar-events.js': [],
  'src/renderer/shell/sidebar-vcs.js': [],
  'src/renderer/shell/project-menu.js': [],
  'src/renderer/views/project-check-run.js': [],
  'src/renderer/views/project-check-view.js': [],
  'src/renderer/shell/session-nav.js': [],
  'src/renderer/views/grid-view.js': [],
  'src/renderer/views/grid-gestures.js': [],
  'src/renderer/views/grid-bulk-actions.js': [],
  'src/renderer/views/grid-snap-popover.js': [],
  'src/renderer/views/pane-tree.js': [],
  'src/renderer/views/panes-view.js': [],
  'src/renderer/views/browser-pane.js': [],
  'src/renderer/handoff/handoff.js': [],
  'src/renderer/handoff/handoff-extract.js': [],
  'src/renderer/panels/projects-admin.js': [],
  'src/renderer/session/session-health.js': [],
  'src/renderer/session/live-session-rows.js': [],
  'src/renderer/session/composer-completion.js': [],
  'src/renderer/session/composer-actions.js': [],
  'src/renderer/session/shell-line-status.js': [],
  'src/renderer/session/approval-card.js': [],
  'src/renderer/session/branch-tree-dialog.js': [],
  'src/renderer/session/file-restore.js': [],
  'src/renderer/session/servers-dialog.js': [],
  'src/renderer/session/issue-preview-dialog.js': [],
  'src/renderer/jsonl/document-card.js': [],
  'src/renderer/jsonl/document-viewer.js': [],
  'src/renderer/session/streamed-entry.js': [],
  'src/renderer/session/conversation-view.js': [],
  'src/renderer/session/session-sidebar.js': [],
  'src/renderer/views/stats-chart.js': [],
  'src/renderer/views/stats-view.js': [],
  'src/renderer/terminal/palette-core.js': [],
  'src/renderer/shell/command-palette.js': [],
  'src/renderer/shell/command-palette-rank.js': [],
  'src/renderer/shell/command-actions.js': [],
  'src/renderer/terminal/variable-palette.js': [],
  'src/renderer/lib/variable-order.js': [],
  'src/renderer/lib/sidebar-groups.js': [],
  'src/renderer/lib/session-changes-rows.js': [],
  'src/renderer/lib/file-tree.js': [],
  'src/renderer/diff-render.js': [],
  'src/renderer/changed-files.js': [],
  'src/renderer/session-changes.js': [],
  'src/renderer/terminal/plan-palette.js': [],
  'src/renderer/terminal/skill-palette.js': [],
  'src/renderer/terminal/task-palette.js': [],
  'src/renderer/terminal/handoff-palette.js': [],
  'src/renderer/terminal/page-key-routing.js': [],
  'src/renderer/terminal/newline-key-routing.js': [],
  'src/renderer/terminal/wheel-routing.js': [],
  'src/renderer/terminal/selection-text.js': [],
  // #281 — the editor's formatting bar. Both files are about file kinds, not backends.
  'src/renderer/views/format-commands.js': [],
  'src/renderer/views/format-toolbar.js': [],
  // #440 — the Agent Files tab renders backend resource groups. It carries a backendId through to the
  // read call, which is data from main, never a literal it decides on.
  'src/renderer/views/plans-memory-view.js': [],
  'src/renderer/views/plan-groups.js': [],
  'src/renderer/views/text-sync.js': [],
  // #439 — the capability matrix. It renders the catalog and the answers main sent it, so it names no
  // backend and holds no per-backend table; if it ever needs one, the descriptor is the place.
  'src/renderer/panels/backend-capabilities.js': [],
};

test('the renderer never branches on a backend id', () => {
  for (const rel of Object.keys(ALLOWED_BINDINGS)) {
    const code = stripComments(read(rel));
    for (const backend of BACKENDS) {
      const m = code.match(ID_COMPARE(backend.id));
      assert.equal(m, null,
        `${rel} compares against the backend id "${backend.id}" (${m && m[0]}) — the descriptor must carry that, not the renderer`);
    }
  }
});

test('the renderer names a backend only where it is binding a documented non-guess', () => {
  for (const [rel, allowed] of Object.entries(ALLOWED_BINDINGS)) {
    const code = stripComments(read(rel));
    for (const backend of BACKENDS) {
      // Every surviving occurrence of the id must be the right-hand side of one of the allowed bindings.
      const occurrences = (code.match(new RegExp(`['"]${backend.id}['"]`, 'g')) || []).length;
      // Anchored to the exact constant name: without the `\b` any `MY_LEGACY_TEMPLATE_BASE = 'claude'`
      // would count itself as bound and launder a fresh hardcode through the allow-list.
      const bound = allowed.reduce((n, name) =>
        n + (code.match(new RegExp(`\\b${name}\\s*=\\s*['"]${backend.id}['"]`, 'g')) || []).length, 0);
      assert.equal(occurrences, bound,
        `${rel} spells "${backend.id}" ${occurrences}x but binds it ${bound}x — an id literal outside a documented binding is a guess (#212). Resolve it to the first launchable backend, or add a named constant here with the reason.`);
    }
  }
});

// A quoted literal is not the only way to name a backend, and the counter above only sees quoted ones.
// `BACKEND_BLURB` lived in backends-panel.js for the whole of this issue and both guards walked past it:
// an object literal keyed by BARE backend ids (`claude: '…'`), holding the one-line descriptions the
// settings list shows. Its own comment said the quiet part — "the descriptor carries no description" —
// which is precisely the thing #212 says must not be true. It is the descriptor's job now.
//
// So: no `<id>:` key either. Comments are stripped first, so prose is free.
test('the renderer keeps no table keyed by backend id', () => {
  for (const rel of Object.keys(ALLOWED_BINDINGS)) {
    const code = stripComments(read(rel));
    for (const backend of BACKENDS) {
      const m = code.match(new RegExp(`(^|[{,\\s])${backend.id}\\s*:`, 'm'));
      assert.equal(m, null,
        `${rel} has an object key "${backend.id}:" — a per-backend table in the renderer is the descriptor's data living in the wrong process. Declare it in backends/${backend.id}/index.js and project it through backends-list.`);
    }
  }
});
