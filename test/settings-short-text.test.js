'use strict';
// #919 — a settings field says one short sentence under its label; the rest sits behind the "?".
//
// WHAT THIS GUARDS:
//   Text a user reads WITHOUT opening a "?" in the two settings windows: every `.settings-description` and
//   every `.settings-hint` note (field descriptions and section notes alike, #919 O3), plus every backend
//   descriptor's `configFields[].description` and `integrations.fields[].description` (those are drawn by
//   the panel from the descriptor, so the descriptor is where the text has to be short). A visible text may
//   have at most MAX_WORDS words and one sentence. Text inside `.settings-more` does not count: that is where
//   the rest goes.
//
// HOW THE WINDOWS ARE RENDERED:
//   No `setup*` harness exists for the settings windows, so this does what
//   `settings-project-action-close.test.js` does: every script settings.html names (read FROM the page, so
//   the list cannot drift), in that order, into one jsdom vm context, then `openSettingsViewer` for the
//   global scope and for a project. The backend list the panel asks for is the real registry's, so the
//   rendered text is the shipped text. One world per scope, built once and shared by the tests below.
//
// WHAT IT CANNOT SEE (say so rather than imply coverage):
//   - Text a page draws only after a fetch or a deeper click: a profile's endpoint fields, the template editor
//     dialog, the plugins and marketplace rows loaded from main. The same limit as the word count of a dynamic
//     `${}`: it counts as one word.
//   - A backend's launch page (opened by its gear in the global window, and its `backend:*` pane in the project
//     window) IS read, except the rows drawn from descriptor `configFields`: those are measured at the
//     descriptors below, so they are not counted twice. Only the page's own static text is read here.
//   - Whether a line is "short" beyond the two numbers. It measures; it does not judge.
//
// THE ALLOW-LISTS ARE COPIES, and a copy drifts. PENDING is a copy of the inventory in
// docs/plans/919-settings-short-text/PLAN.md (a local, gitignored file: the list here is what survives
// it): each step T3 to T12 of that plan shortens the lines of its group and deletes their keys here. A key
// whose text now passes, or whose field is gone, FAILS the test (`.claude/rules/guards-and-scripts.md`: a
// stale entry fails), so the list can only shrink. The permanent exemptions are further down, each with the
// reason and with a check that the thing it exempts still exists.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { pageScripts } = require('./helpers/page-scripts');
const backends = require('../src/backends');

const REN = path.join(__dirname, '..', 'src', 'renderer');
const MAX_WORDS = 20;
const MAX_SENTENCES = 1;
const PROJECT_PATH = '/projects/example/alpha';

// ---------------------------------------------------------------------------------------------------------
// The counter. Pure, so the shapes it must catch are asserted directly below.
// ---------------------------------------------------------------------------------------------------------

// Abbreviations whose full stop does not end a sentence. Anything else followed by a space and more text
// does: the guard errs towards catching (a false positive is one reviewed line, a miss is silent).
const ABBREVIATIONS = /\b(e\.g|i\.e|etc|vs|approx|cf)\./gi;

function wordCount(text) {
  return String(text).trim().split(/\s+/).filter(Boolean).length;
}

// "Empty = X." or "0 = never." after a sentence is a second sentence here (#919 O2): no fragment loophole.
function sentenceCount(text) {
  const t = String(text).trim().replace(ABBREVIATIONS, (m) => m.replace(/\./g, '\u0000'));
  if (!t) return 0;
  // A closing quote or bracket after the stop still ends the sentence: `stop." Then`, `below.) Next`.
  return t.split(/(?<=[.!?]["'\u201d)\]]*)\s+(?=\S)/).filter((s) => s.trim()).length;
}

function offence(text) {
  const words = wordCount(text);
  const sentences = sentenceCount(text);
  if (words > MAX_WORDS || sentences > MAX_SENTENCES) return { words, sentences };
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// Rendering the two windows.
// ---------------------------------------------------------------------------------------------------------

const DOM_FIXTURE = `<!DOCTYPE html><html><body>
  <div id="settings-viewer" style="display:none;">
    <div id="settings-viewer-header"><span id="settings-viewer-title">Settings</span></div>
    <div id="settings-viewer-body"></div>
  </div>
</body></html>`;

// What main sends for `backends-list`, reduced to what the settings panel reads. The configFields are the
// registry's own, so the rendered inline fields are the shipped ones.
function backendList() {
  return backends.list().map((b) => ({
    id: b.id, label: b.label, status: b.status, enabled: true, available: true, isProfile: !!b.isProfile,
    transcriptsOf: b.transcriptsOf || null, modeLabel: b.modeLabel || null,
    configFields: b.configFields || [], supportsSubagents: b.supportsSubagents === true,
    usage: b.usage ? { live: !!b.usage.live, read: true } : null,
    integrations: b.integrations ? { title: b.integrations.title, fields: b.integrations.fields || [] } : null,
  }));
}

function makeApi() {
  const anyCall = () => new Proxy(function () {}, {
    get: (t, p) => (p === 'then' ? undefined : anyCall()),
    apply: () => Promise.resolve({ ok: true }),
  });
  const list = backendList();
  const target = {
    platform: 'linux',
    getSetting: async () => ({}),
    getShellProfiles: async () => [],
    projectTagsGet: async () => [],
    projectTagsListAll: async () => [],
    tagDefsList: async () => ({ ok: true, tags: [] }),
    getAboutInfo: async () => ({}),
    backends: {
      list: async () => ({ backends: list, defaultLaunchTarget: list[0].id }),
      listResources: async () => ({ ok: true, resources: [] }),
    },
    profiles: { list: async () => ({ profiles: [] }) },
  };
  return new Proxy(target, { get: (t, p) => (p in t ? t[p] : (p === 'then' ? undefined : anyCall())) });
}

async function renderWindow(scope) {
  const dom = new JSDOM(DOM_FIXTURE, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.api = makeApi();
  window.bookmarksTags = { pickColor: () => '#61afef', palette: ['#e06c75'] };
  const ctx = dom.getInternalVMContext();
  const srcs = pageScripts('settings.html').filter((s) => !s.endsWith('settings-window.js'));
  assert.ok(srcs.length > 5, 'settings.html script list not found — did the page change shape?');
  for (const rel of srcs) vm.runInContext(fs.readFileSync(path.join(REN, rel), 'utf8'), ctx, { filename: rel });
  await window.openSettingsViewer(scope, scope === 'project' ? PROJECT_PATH : undefined);
  // The backend list and the plugin pages fill in after the first paint.
  await new Promise((r) => setTimeout(r, 300));
  const body = window.document.getElementById('settings-viewer-body');
  const seen = new Map();
  const items = collect(scope, body, seen);
  if (scope === 'global') items.push(...await collectGearPages(body, seen));
  window.close();
  return items;
}

const squash = (s) => String(s).replace(/\s+/g, ' ').trim();

// The text a user reads without opening a "?": the element's text minus every `.settings-more` inside it.
function visibleText(el) {
  const clone = el.cloneNode(true);
  clone.querySelectorAll('.settings-more').forEach((m) => m.remove());
  return squash(clone.textContent);
}

// The description of a launch-option row drawn from a descriptor (`configFields`): its text is measured once, at
// the descriptor, so a page does not count it a second time. The notes inside such a row (the per-mode notes, the
// requires and withheld lines) are the panel's own text and ARE measured.
const isDescriptorDescription = (el) => {
  if (!el.classList.contains('settings-description')) return false;
  const field = el.closest('.settings-field');
  return !!(field && field.querySelector('.backend-inherit-cb, .backend-default-input, .gcd-inherit'));
};

// A label as a person reads it: the icon slot beside a name is not part of it (it spelled "CxCodex").
function labelText(label) {
  const clone = label.cloneNode(true);
  clone.querySelectorAll('.backend-icon-slot').forEach((n) => n.remove());
  return squash(clone.textContent);
}

// Every field description and note under `root`, as { key, text, cat, el }. `seen` counts keys across the whole
// window so a repeated key gets `#2`. The key is `<window>/<category>/<field label>`, or
// `<window>/<category>/note: <first five words>` for a note that belongs to no field (so editing a note's opening
// words renames its key); a field's key is its label, which stays put while the text under it is edited.
function collectFrom(scope, catId, root, seen, out) {
  for (const el of root.querySelectorAll('.settings-description, .settings-hint')) {
    if (el.closest('.settings-more') || isDescriptorDescription(el)) continue;
    const text = visibleText(el);
    if (!text) continue;
    const field = el.closest('.settings-field');
    const label = field && field.querySelector('.settings-label');
    const isNote = el.classList.contains('settings-hint');
    let name;
    if (label) name = labelText(label) + (isNote ? ' (note)' : '');
    else name = 'note: ' + text.split(' ').slice(0, 5).join(' ');
    let key = `${scope}/${catId}/${name}`;
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    if (n > 1) key += ` #${n}`;
    out.push({ key, text, cat: catId, el });
  }
}

function collect(scope, body, seen = new Map()) {
  const out = [];
  for (const cat of body.querySelectorAll('section.settings-cat[data-cat]')) {
    collectFrom(scope, cat.dataset.cat, cat, seen, out);
  }
  return out;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// The global window draws a backend's launch page only after its gear is clicked, and replaces the list while it
// is open: open each page, read it, press Back. Its descriptor rows are skipped (measured at the descriptor).
async function collectGearPages(body, seen) {
  const out = [];
  const ids = [...body.querySelectorAll('.backend-gear')].map((g) => g.dataset.id);
  for (const id of ids) {
    const gear = body.querySelector(`.backend-gear[data-id="${id}"]`);
    if (!gear) continue;
    gear.click();
    await wait(30);
    const page = body.querySelector('.backend-page');
    if (page) collectFrom('global', `backends:${id}`, page, seen, out);
    const back = body.querySelector('[data-act="back"]');
    if (back) back.click();
    await wait(30);
  }
  return out;
}

let windowsPromise = null;
function windows() {
  if (!windowsPromise) {
    windowsPromise = (async () => ({ global: await renderWindow('global'), project: await renderWindow('project') }))();
  }
  return windowsPromise;
}

// ---------------------------------------------------------------------------------------------------------
// The descriptors.
// ---------------------------------------------------------------------------------------------------------

// `descriptor:<backend id>/<field id>`, one per field that has a description, universal fields once per
// backend (their text is written once in src/backends/index.js; the key says which backend it was seen on).
function descriptorItems() {
  const out = [];
  for (const b of backends.list()) {
    for (const f of b.configFields || []) {
      if (f && f.description) out.push({ key: `descriptor:${b.id}/${f.id}`, text: squash(f.description) });
    }
    const integ = b.integrations && b.integrations.fields;
    for (const f of integ || []) {
      if (f && f.description) out.push({ key: `descriptor:${b.id}/integration ${f.id}`, text: squash(f.description) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// The ratchet. Every key is a current offender; the value is why it is allowed. Each step of #919 deletes
// its keys. PENDING_SEED is grouped by step and flattened below so a line says which step owns it.
// ---------------------------------------------------------------------------------------------------------

const PENDING_SEED = {
  T3: [
    "global/sessions/Ask before closing while sessions run",
    "global/sessions/Show tool calls expanded",
    "global/sessions/Enter while a turn runs",
    "global/sessions/Check spelling",
    "global/sessions/Spelling languages",
    "global/sessions/Documents in the conversation",
    "global/sessions/Largest first page shown as a thumbnail (KB)",
    "global/sessions/First-page thumbnail for a whole PDF",
    "global/sessions/CLI shell",
    "global/sessions/Terminal shell",
    "global/sessions/Session sidebar on a new session",
    "global/sessions/Session sidebar state applies to",
    "global/sessions/Order of the session sidebar\'s sections",
    "global/sessions/Sections shown in the session sidebar",
    "global/maintenance/Export settings",
    "global/maintenance/Import settings",
    "global/maintenance/Rebuild session cache",
    "global/maintenance/Log level",
  ],
  T4: [
    "global/terminal/Font",
    "global/terminal/Font size",
    "global/terminal/Mouse mode",
    "global/terminal/GPU rendering (WebGL)",
    "global/editor/External editor",
    "global/editor/Clicking a file link opens",
    "global/editor/Previewable files open as",
    "global/editor/Source editor",
    "global/editor/Where the formatting bar sits",
    "global/editor/HTML formatting in Markdown",
    "global/documents/Plan directories",
    "global/documents/Plans directory",
    "global/documents/Plan insert template",
    "global/documents/Plan prompt — asked of this session\'s agent",
    "global/documents/Skills directory",
    "global/documents/Skill insert template",
    "global/documents/Task insert template",
    "global/documents/Picking a skill runs it",
    "global/documents/Handoff directories",
    "global/documents/Save handoffs to",
    "global/documents/Handoff insert template",
    "global/documents/Summarise prompt — asked of this session\'s agent",
    "global/documents/Read prompt — given to a new session",
    "global/secrets/Secret temp-file sweep (minutes)",
  ],
  T5: [
    "global/layout/Fold projects idle for (days)",
    "global/layout/Auto-close delay (seconds)",
    "global/layout/Live-render background sessions",
    "global/projects/Show GitHub or GitLab issues",
    "global/projects/Issue provider",
    "global/projects/Path to gh",
    "global/projects/Path to glab",
    "global/projects/Favorites as a separate list",
    "global/projects/Add projects automatically",
    "global/projects/Show second line",
    "global/projects/Show background tasks",
    "global/projects/Show branch & change counts",
    "global/projects/Subagent row layout",
    "global/projects/Hide orphan subagents older than (days)",
    "global/projects/Max visible sessions",
    "global/projects/Hide sessions older than (days)",
    "global/projects/Auto-hide inactive projects after (days)",
  ],
  T6: [
    "global/tags/note: Hidden keeps the tag on",
    "global/usage/Codex",
    "global/usage/Usage colours — short-cycle limits (%)",
    "global/usage/Usage colours — long-cycle limits & quota (%)",
    "global/usage/Usage icon in the system tray",
    "global/usage/Which backend the icon shows",
    "global/usage/Icon style",
    "global/usage/Alert sound",
    "global/usage/Show \"While you were away\"",
    "global/shortcuts/note: At least one modifier (Ctrl,",
  ],
  T7: [
    "global/idle-maintenance/Maintenance while idle",
    "global/idle-maintenance/Minutes between refreshes",
    "global/idle-maintenance/Compact after a cold refresh",
    "project/project/Display name",
    "project/project/Tags",
    "project/project/Show GitHub or GitLab issues",
    "project/project/Issue provider",
    "project/plans/Plan directories",
    "project/plans/Plans directory",
    "project/plans/Point this project\'s CLIs at it",
    "project/skills/Skills directory",
    "project/skills/Skill insert template",
    "project/skills/Task insert template",
    "project/handoffs/Handoff directories",
    "project/handoffs/Save handoffs to",
    "project/handoffs/Handoff insert template",
    "project/idle-maintenance/Maintenance while idle",
    "project/idle-maintenance/Minutes between refreshes",
    "project/idle-maintenance/Compact after a cold refresh",
    "project/shells/CLI shell",
    "project/shells/Terminal shell",
  ],
  T8: [
    "global/launchers/note: Saved commands — any script",
    "global/launchers/note: No terminal tools yet. Add",
    "global/mcp-addons/note: Found means the program is",
    "global/mcp-addons/Search the MCP registry",
    "global/plugins-mcps/Open a project\'s MCP servers",
    "global/instructions/note: The files that apply to",
    "project/launchers/note: Saved commands for this project\'s",
    "project/launchers/note: No terminal tools yet. Add",
    "project/mcp/note: The switch turns a server",
    "project/mcp/Start sessions with only this project\'s MCP servers",
    "project/mcp/Servers (JSON)",
    "project/mcp-addons/note: Found means the program is",
    "project/mcp-addons/Search the MCP registry",
    "project/instructions/note: This project\'s files. The files",
  ],
  T9: [
    "global/backends/note: No templates yet. A template",
    "global/backends/Default for new sessions",
    "global/backends:claude/note: A handoff is written either",
    "global/backends:claude/Summarise prompt — asked of a Claude Code session",
    "global/backends:claude/Read prompt — given to a new Claude Code session",
    "global/backends:claude/note: What the command palette\'s Write",
    "global/backends:claude/Plan prompt — asked of a Claude Code session",
    "global/backends:claude/note: A handoff is written either #2",
    "global/backends:claude/Summarise prompt — asked of a Claude (GUI) session",
    "global/backends:claude/Read prompt — given to a new Claude (GUI) session",
    "global/backends:claude/note: What the command palette\'s Write #2",
    "global/backends:claude/Plan prompt — asked of a Claude (GUI) session",
    "global/backends:codex/note: A handoff is written either",
    "global/backends:codex/Summarise prompt — asked of a Codex session",
    "global/backends:codex/Read prompt — given to a new Codex session",
    "global/backends:codex/note: What the command palette\'s Write",
    "global/backends:codex/Plan prompt — asked of a Codex session",
    "global/backends:codex/note: A handoff is written either #2",
    "global/backends:codex/Summarise prompt — asked of a Codex (GUI) session",
    "global/backends:codex/Read prompt — given to a new Codex (GUI) session",
    "global/backends:codex/note: What the command palette\'s Write #2",
    "global/backends:codex/Plan prompt — asked of a Codex (GUI) session",
    "global/backends:agy/note: A handoff is written either",
    "global/backends:agy/Summarise prompt — asked of a Antigravity CLI session",
    "global/backends:agy/Read prompt — given to a new Antigravity CLI session",
    "global/backends:agy/note: What the command palette\'s Write",
    "global/backends:agy/Plan prompt — asked of a Antigravity CLI session",
    "global/backends:hermes/note: A handoff is written either",
    "global/backends:hermes/Summarise prompt — asked of a Hermes session",
    "global/backends:hermes/Read prompt — given to a new Hermes session",
    "global/backends:hermes/note: What the command palette\'s Write",
    "global/backends:hermes/Plan prompt — asked of a Hermes session",
    "global/backends:pi/note: A handoff is written either",
    "global/backends:pi/Summarise prompt — asked of a Pi session",
    "global/backends:pi/Read prompt — given to a new Pi session",
    "global/backends:pi/note: What the command palette\'s Write",
    "global/backends:pi/Plan prompt — asked of a Pi session",
    "global/backends:pi/note: A handoff is written either #2",
    "global/backends:pi/Summarise prompt — asked of a Pi (GUI) session",
    "global/backends:pi/Read prompt — given to a new Pi (GUI) session",
    "global/backends:pi/note: What the command palette\'s Write #2",
    "global/backends:pi/Plan prompt — asked of a Pi (GUI) session",
  ],
  T10: [
    "descriptor:claude/permissionMode",
    "descriptor:claude/model",
    "descriptor:claude/effort",
    "descriptor:claude/restricted",
    "descriptor:claude/autocompact",
    "descriptor:claude/discoveryTools",
    "descriptor:claude/reviewTools",
    "descriptor:claude/taskTools",
    "descriptor:claude/afkTimeoutSec",
    "descriptor:claude/preLaunchCmd",
    "descriptor:claude/integration attentionHooks",
    "global/backends:claude/Claude Code hooks for attention",

    "descriptor:codex/preLaunchCmd",
    "descriptor:agy/preLaunchCmd",
    "descriptor:hermes/preLaunchCmd",
    "descriptor:pi/preLaunchCmd",
    "descriptor:claude-native/permissionMode",
    "descriptor:claude-native/model",
    "descriptor:claude-native/effort",
    "descriptor:claude-native/restricted",
    "descriptor:claude-native/autocompact",
    "descriptor:claude-native/discoveryTools",
    "descriptor:claude-native/reviewTools",
    "descriptor:claude-native/taskTools",
    "descriptor:claude-native/promptSuggestionsOff",
  ],
  T11: [
    "descriptor:codex/model",
    "descriptor:codex/effort",
    "descriptor:codex/profile",
    "descriptor:codex/localProvider",
    "descriptor:codex/configOverrides",
    "descriptor:codex/diffTool",
    "descriptor:codex/discoveryTools",
    "descriptor:codex/reviewTools",
    "descriptor:codex/taskTools",
    "descriptor:agy/model",
    "descriptor:agy/mode",
    "descriptor:agy/effort",
    "descriptor:agy/skipPermissions",
    "descriptor:agy/diffTool",
    "descriptor:agy/discoveryTools",
    "descriptor:agy/reviewTools",
    "descriptor:agy/taskTools",
    "descriptor:hermes/model",
    "descriptor:hermes/provider",
    "descriptor:hermes/acceptHooks",
    "descriptor:hermes/yolo",
    "descriptor:hermes/ignoreUserConfig",
    "descriptor:codex-native/model",
    "descriptor:codex-native/effort",
    "descriptor:codex-native/discoveryTools",
    "descriptor:codex-native/reviewTools",
    "descriptor:codex-native/taskTools",
  ],
  T12: [
    "descriptor:pi/provider",
    "descriptor:pi/tools",
    "descriptor:pi/excludeTools",
    "descriptor:pi/conventionPrompts",
    "descriptor:pi/subagentTool",
    "descriptor:pi/subagentAgentsDir",
    "descriptor:pi/resourcesFrom",
    "descriptor:pi/sourceHooks",
    "descriptor:pi/mcpServers",
    "descriptor:pi/useTheme",
    "descriptor:pi/discoveryTools",
    "descriptor:pi/reviewTools",
    "descriptor:pi/taskTools",
    "descriptor:pi-native/provider",
    "descriptor:pi-native/tools",
    "descriptor:pi-native/excludeTools",
    "descriptor:pi-native/conventionPrompts",
    "descriptor:pi-native/subagentTool",
    "descriptor:pi-native/subagentAgentsDir",
    "descriptor:pi-native/resourcesFrom",
    "descriptor:pi-native/sourceHooks",
    "descriptor:pi-native/mcpServers",
    "descriptor:pi-native/discoveryTools",
    "descriptor:pi-native/reviewTools",
    "descriptor:pi-native/taskTools",
    "descriptor:pi-native/approvalGate",
    "descriptor:pi-native/approvalRules",
  ],
};

const PENDING = {};
for (const [step, keys] of Object.entries(PENDING_SEED)) {
  for (const k of keys) {
    assert.ok(!(k in PENDING), `allow-list key listed twice: ${k}`);
    PENDING[k] = `pending #919 ${step}`;
  }
}

// What is exempt for good, each with the reason, and each checked to still exist (an exemption that no longer
// exempts anything is stale, like a pending key).
const PERMANENT = {
  about: 'The About block is a credits and runtime panel, not a field: its prose is not a setting description (#919 D6).',
  'backend-mode-note': 'The pinned per-mode backend notes say what a mode removes and are deliberately visible; test/backends-panel-modes.test.js pins that (#919 D6).',
};

function isPermanentlyExempt(item) {
  if (item.cat === 'about') return 'about';
  if (item.el && item.el.classList.contains('backend-mode-note')) return 'backend-mode-note';
  return null;
}

function offenders(items) {
  const found = [];
  for (const it of items) {
    const o = offence(it.text);
    if (o) found.push({ ...it, ...o });
  }
  return found;
}

function report(list) {
  return list.map((o) => `  ${JSON.stringify(o.key)}  (${o.words} words, ${o.sentences} sentence${o.sentences === 1 ? '' : 's'})`).join('\n');
}

const HOW_TO_FIX = [
  'Shorten the line to one sentence of at most ' + MAX_WORDS + ' words and move the rest into a `.settings-more` block',
  'behind the "?" (`.settings-help`, wired by `bindHelpToggles`); for a descriptor field put the rest in `more`.',
  'Do NOT add the key to PENDING: that list only shrinks (#919).',
].join(' ');

// ---------------------------------------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------------------------------------

test('the counter catches the shapes it must catch, and lets one short sentence through', () => {
  const twenty = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty';
  assert.equal(wordCount(twenty), 20);
  assert.equal(offence(twenty + '.'), null, 'exactly 20 words is allowed');
  assert.deepEqual(offence(twenty + ' extra.'), { words: 21, sentences: 1 }, '21 words is one too many');
  assert.deepEqual(offence('Writes the file. Reads it back.'), { words: 6, sentences: 2 }, 'two short sentences are two');
  assert.deepEqual(offence('Command or path that opens files. Empty = the OS default.'), { words: 11, sentences: 2 },
    'a trailing "Empty = X." fragment is a second sentence (O2): no loophole');
  assert.deepEqual(offence('Days before a project folds. 0 = never.'), { words: 8, sentences: 2 }, 'and so is "0 = never."');
  assert.equal(offence('Shown on launch, e.g. the first run; i.e. once.'), null, 'abbreviations do not end a sentence');
  assert.equal(offence('Reads settings.json in the project root; empty means none!'), null, 'a dot inside a name is not a boundary');
  assert.equal(offence('Where plans are read from; empty = the default.'), null, 'a semicolon merges into one sentence');
  assert.deepEqual(offence('Type "stop." Then it ends.'), { words: 5, sentences: 2 }, 'a stop inside closing quotes still ends the sentence');
  assert.deepEqual(offence('Shown in the list (see below.) Next one.'), { words: 8, sentences: 2 }, 'and so does a stop inside a closing bracket');
  assert.equal(offence('Type "stop" to end (or press Esc).'), null, 'a quote or bracket mid-sentence is not a boundary');
});

test('text behind the "?" does not count, text beside it does', () => {
  const dom = new JSDOM('<div class="settings-description">Short line. <span class="settings-more">' + 'long '.repeat(40) + 'tail. More.</span></div>');
  const el = dom.window.document.querySelector('.settings-description');
  assert.equal(visibleText(el), 'Short line.');
  assert.equal(offence(visibleText(el)), null, 'only the short line is measured');
  dom.window.close();
});

test('the settings windows render fields and notes to measure', async () => {
  const w = await windows();
  for (const scope of ['global', 'project']) {
    const items = w[scope];
    assert.ok(items.length > 40, `${scope}: only ${items.length} descriptions found — did the markup or the harness change?`);
    assert.ok(items.some((i) => i.el.closest('.settings-field')), `${scope}: no field description found`);
    assert.ok(items.some((i) => i.el.classList.contains('settings-hint')), `${scope}: no section note found`);
  }
});

test('every visible description and note in the two settings windows is one short sentence', async () => {
  const w = await windows();
  const all = [...w.global, ...w.project];
  const unlisted = offenders(all).filter((o) => !isPermanentlyExempt(o) && !(o.key in PENDING));
  assert.equal(unlisted.length, 0,
    `${unlisted.length} settings text(s) are longer than one sentence of ${MAX_WORDS} words:\n${report(unlisted)}\n${HOW_TO_FIX}`);
});

test('every backend descriptor description is one short sentence', () => {
  const unlisted = descriptorItems()
    .map((i) => ({ ...i, ...(offence(i.text) || {}), bad: !!offence(i.text) }))
    .filter((i) => i.bad && !(i.key in PENDING));
  assert.equal(unlisted.length, 0,
    `${unlisted.length} descriptor description(s) are longer than one sentence of ${MAX_WORDS} words:\n${report(unlisted)}\n${HOW_TO_FIX}`);
});

test('a pending key whose text is short now, or whose field is gone, is stale and fails', async () => {
  const w = await windows();
  const live = new Set();
  for (const o of offenders([...w.global, ...w.project])) if (!isPermanentlyExempt(o)) live.add(o.key);
  for (const i of descriptorItems()) if (offence(i.text)) live.add(i.key);
  const stale = Object.keys(PENDING).filter((k) => !live.has(k));
  assert.equal(stale.length, 0,
    `${stale.length} allow-list key(s) no longer name an offender; delete them from PENDING_SEED:\n${stale.map((k) => '  ' + JSON.stringify(k)).join('\n')}`);
});

test('the permanent exemptions still exempt something', async () => {
  const w = await windows();
  const hit = new Set();
  for (const it of [...w.global, ...w.project]) {
    const why = isPermanentlyExempt(it);
    if (why && offence(it.text)) hit.add(why);
  }
  for (const name of Object.keys(PERMANENT)) {
    assert.ok(hit.has(name), `permanent exemption "${name}" matches no offending text any more; remove it (${PERMANENT[name]})`);
  }
});

test('a descriptor field with `more` carries a plain string, and the forms draw it behind a "?" (T2)', () => {
  const modelChoices = require('../src/renderer/lib/model-choices');
  for (const b of backends.list()) {
    const fields = [...(b.configFields || []), ...((b.integrations && b.integrations.fields) || [])];
    for (const f of fields) {
      if (!f || f.more === undefined) continue;
      assert.equal(typeof f.more, 'string', `descriptor:${b.id}/${f.id}: more is plain text`);
      assert.ok(f.more.trim(), `descriptor:${b.id}/${f.id}: more is not empty`);
      assert.ok(!/<[a-z/][^>]*>/i.test(f.more), `descriptor:${b.id}/${f.id}: more is escaped text, so markup would show as typed`);
      assert.match(modelChoices.helpButtonHtml(f), /settings-help/, `descriptor:${b.id}/${f.id}: a field with more renders a "?"`);
      assert.match(modelChoices.moreHtml(f), /settings-more/, `descriptor:${b.id}/${f.id}: and its block`);
    }
  }
});
