// app/project-check.js — what a project's agent setup costs and where it is broken, without a model (#964, spec 57, stage 1).
//
// Three checks over the files a CLI puts into a session's context:
//   C1  size: what loads at every start and what on demand, per CLI, with the limits the CLI has
//   C2  references that lead nowhere: a path, a markdown link, an npm script, an import
//   C3  passages that stand in more than one file
//
// WHICH files load, when, and up to which size is each backend's answer (`contextFiles`, `src/backends/context-files.js`).
// This module names no backend, no file name of theirs and no limit; it adds up, looks inside the text and compares.
//
// It reads and reports. Nothing is written and no session is started. Everything is bounded (the constants below) and the
// long loops give the event loop a turn, because this runs in the main process.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createReader, linesOf } = require('../backends/context-files');
const { pathKey } = require('./path-containment');
const { ignoredNames } = require('./vcs-ignore');
const { readableError } = require('./readable-error');
const resourceInventory = require('./resource-inventory');
const skills = require('./skills');
const { worktreeDirsIn } = require('../shared/worktree-path');

const CHARS_PER_TOKEN = 4;      // the same rough rule the session flow uses; always shown as an estimate
const MAX_REFS = 300;           // rows C2 answers per CLI
const MAX_LOOKUPS = 3000;       // different references C2 looks for
const MAX_PASSAGES = 200;       // rows C3 answers per CLI
const MAX_PASSAGE = 20000;      // characters of one passage that are compared
const MIN_WORDS = 12;           // a shorter passage repeats by chance
const NEAR = 0.6;               // share of the shorter passage's three-word runs that stand in the other one too
const MAX_SHARED = 40;          // a run in more passages than this finds no near copy (an exact one is found in any number)
const MAX_LINE = 20000;         // a longer line is data, not a sentence; its references are not looked for

const LISTED = ['skill', 'agent', 'command']; // kinds whose text belongs to their use, not to every session

let ctx = null;

/**
 * @param {object} context `{ backends, log, configuredModel(descriptor, projectPath), sessionsOf(projectPath), figuresOf(sessionId) }`; the last
 *   three may be left out. `sessionsOf` answers the stored session rows of a project, `figuresOf` the sidebar's context figures of one.
 */
function init(context) {
  ctx = context;
}

const tokensOf = (chars) => Math.ceil(chars / CHARS_PER_TOKEN);
const breathe = () => new Promise((resolve) => setImmediate(resolve));

// ── C2: references ───────────────────────────────────────────────────────────────────────────────────────────────────

// A path worth checking: at least one folder, an extension, plain characters. A glob, a placeholder, a variable or a URL has a
// character that is not in this set, so an example is not taken for a claim.
const PATH_SHAPE = /^(?:\.{1,2}\/|~\/)?[\w.@+-]+(?:\/[\w.@+-]+)*\/[\w.@+-]*\.[A-Za-z][A-Za-z0-9]{0,7}$/;
const EXAMPLE = /(?:^|\/)(?:path\/to|your-[\w-]+|my-(?:app|project|skill|plugin|file|component)|foo|bar|baz|example)(?:[/.]|$)/i;
// `YYYY-MM-DD-slug.md`, `NN-name.md`: a naming pattern, not a file.
const PATTERN_NAME = /(?:YYYY|\bNN\b|\bXX|<|>)/;

function pathOf(token) {
  if (token.length > 500 || token.startsWith('@')) return null; // `@scope/name/x.css`: a package
  const t = token.replace(/\\/g, '/').replace(/[#?].*$/, '').replace(/:\d+(?:[-:]\d+)?$/, '');
  if (!PATH_SHAPE.test(t) || EXAMPLE.test(t) || PATTERN_NAME.test(t)) return null;
  if (/^[\w-]+(?:\.[\w-]+)+\//.test(t) && !t.startsWith('.')) return null; // a host name: example.com/x.html
  return t;
}

const MAX_SCRIPTS = 20; // per line
const PLAIN_WORD = /^(?:to|it|the|a|an|in|on|for|from|with|and|or|as|is|this|that|your|scripts?|commands?)$/i;
/**
 * The scripts `npm run` names in one line, word by word: a pattern that allows any number of flags takes exponential time on a
 * hostile line. In a sentence only what is clearly a name counts ("npm run to start it" names none).
 */
function scriptsNamedIn(line, code) {
  const out = [];
  let looked = 0;
  let ticks = 0;
  let from = 0;
  for (let at = line.indexOf('npm run '); at >= 0 && looked < MAX_SCRIPTS; at = line.indexOf('npm run ', at + 8)) {
    looked += 1;
    for (; from < at; from++) if (line[from] === '`') ticks += 1;
    if (at && /[\w-]/.test(line[at - 1])) continue; // `pnpm run`
    const words = line.slice(at + 8, at + 508).split(/[`;&|,()"']/, 1)[0].split(/\s+/).filter(Boolean);
    if (words.some((w) => /^(?:--prefix|--workspaces?|-w|-C)(?:=|$)/.test(w))) continue; // another folder's package
    const i = words.findIndex((w) => !w.startsWith('-'));
    const target = i < 0 ? '' : words[i].replace(/[.:!?]+$/, '');
    if (!/^[\w:.][\w:.-]*$/.test(target) || PLAIN_WORD.test(target)) continue;
    if (code || ticks % 2 || target.includes(':') || i === words.length - 1) out.push(target);
  }
  return out;
}

/** What one text refers to: `{ kind: 'path'|'link'|'script', target, line }`. */
function referencesOf(text) {
  const out = [];
  for (const { line, n, code } of linesOf(text)) {
    if (line.length > MAX_LINE) continue;
    for (const target of scriptsNamedIn(line, code)) out.push({ kind: 'script', target, line: n });
    if (code) continue;
    for (const m of line.matchAll(/`([^`\s]+)`/g)) {
      const target = pathOf(m[1]);
      if (target) out.push({ kind: 'path', target, line: n });
    }
    const plain = line.replace(/`[^`]*`/g, '');
    for (const m of plain.matchAll(/\]\(<?([^)\s>(]{1,1000})>?(?:\s+"[^"]{0,500}")?\)/g)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(m[1])) continue;
      let target = m[1];
      try { target = decodeURIComponent(target); } catch { /* as written */ }
      target = target.replace(/[#?].*$/, '');
      if (target && !/[*{}$<>|]/.test(target)) out.push({ kind: 'link', target, line: n });
    }
  }
  return out;
}

/** Does the project's ignore file name `target` or a folder it is in? Such a file may be generated and absent today. */
async function ignoreAsker(reader, projectPath) {
  const names = ignoredNames((await reader.read(path.join(projectPath, '.gitignore'))).text || '');
  return (target) => {
    const parts = target.replace(/^\.\//, '').split('/');
    return parts.some((_, i) => names.has(parts.slice(0, i + 1).join('/')));
  };
}

/**
 * The project's files by name, the npm scripts of every package in it and the packages those name. A worktree is a copy, not
 * a part of the project. `truncated` when it is too large to be seen whole: then nothing is claimed to be missing.
 */
async function projectFiles(reader, projectPath) {
  const copies = new Set(worktreeDirsIn(projectPath).map((p) => path.normalize(p)));
  const all = await reader.walk(projectPath, () => true, { skipDir: (_n, p) => copies.has(p) });
  const byName = new Map();
  const scripts = new Set();
  const packages = new Set();
  let hasPackage = false;
  for (const f of all.files) {
    const name = path.basename(f).toLowerCase();
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push('/' + path.relative(projectPath, f).split(path.sep).join('/').toLowerCase());
    if (name !== 'package.json') continue;
    let pkg = null;
    try { pkg = JSON.parse((await reader.read(f)).text || ''); } catch { continue; }
    if (!pkg || typeof pkg !== 'object') continue;
    hasPackage = true;
    for (const k of Object.keys(pkg.scripts || {})) scripts.add(k);
    for (const k of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies })) packages.add(k.toLowerCase());
  }
  return { truncated: all.truncated, byName, scripts, packages, hasPackage };
}

/**
 * The references of `files` that lead nowhere: `{ rows, truncated, cut }`, `cut` when there were more than are looked for. A global file speaks about every project, so only what
 * does not depend on one is checked there: a link beside it and a path under the home folder.
 */
async function deadReferences(files, projectPath) {
  const reader = createReader([projectPath, os.homedir()]);
  const there = new Map();
  const exists = (p) => { if (!there.has(p)) there.set(p, reader.exists(p)); return there.get(p); };
  const generated = await ignoreAsker(reader, projectPath);
  let project = null;
  const seen = async () => (project ||= await projectFiles(reader, projectPath));
  let truncated = false;
  const lookedFor = new Set();
  let cut = false;

  /** Is a path the project does not have at the obvious places there after all, or no claim about the project? */
  const accountedFor = async (ref) => {
    if (generated(ref.target)) return true;
    const p = await seen();
    if (p.truncated) { truncated = true; return true; }
    const wanted = '/' + ref.target.replace(/^(?:\.{1,2}\/)+/, '').toLowerCase();
    if ((p.byName.get(path.posix.basename(wanted)) || []).some((f) => f.endsWith(wanted))) return true;
    if (ref.kind !== 'path') return false;
    const parts = ref.target.split('/');
    if (p.packages.has(parts[0].toLowerCase())) return true; // `lodash/fp.js`
    return parts.length === 2 && /\.js$/i.test(parts[1]) && !(await exists(path.join(projectPath, parts[0]))); // `vercel/next.js`: a repository
  };

  const rows = [];
  for (const f of files) {
    const beside = path.dirname(f.path);
    const reported = new Set();
    for (const ref of referencesOf(f.text)) {
      const key = ref.kind + '\0' + ref.target;
      if (reported.has(key)) continue;
      if (!lookedFor.has(key) && lookedFor.size >= MAX_LOOKUPS) { cut = true; continue; }
      lookedFor.add(key);
      let dead = false;
      if (ref.kind === 'script') {
        if (f.scope !== 'project') continue;
        const p = await seen();
        if (p.truncated) truncated = true;
        dead = p.hasPackage && !p.truncated && !p.scripts.has(ref.target);
      // A skill or an agent names files under the home folder that its run may create; an instruction file names what is there.
      } else if (ref.target.startsWith('~/')) dead = !LISTED.includes(f.kind) && !(await exists(path.join(os.homedir(), ref.target.slice(2))));
      else if (f.scope !== 'project') dead = ref.kind === 'link' && !(await exists(path.resolve(beside, ref.target)));
      else dead = !(await exists(path.resolve(beside, ref.target))) && !(await exists(path.join(projectPath, ref.target))) && !(await accountedFor(ref));
      if (!dead) continue;
      reported.add(key);
      rows.push({ path: f.path, name: f.name, scope: f.scope, line: ref.line, kind: ref.kind, target: ref.target });
    }
    await breathe();
  }
  return { rows, truncated, cut };
}

// ── C3: passages that stand more than once ───────────────────────────────────────────────────────────────────────────

/** The paragraphs and list items of one text: `{ line, text, words }`. Code, tables and headings are left out. */
function passagesOf(text) {
  const out = [];
  let open = null;
  const close = () => {
    if (open) {
      const words = open.text.slice(0, MAX_PASSAGE).toLowerCase().replace(/[`*_>#[\]()]/g, ' ').split(/[^\p{L}\p{N}./:-]+/u).filter(Boolean);
      if (words.length >= MIN_WORDS) out.push({ line: open.line, text: open.text.trim(), words });
    }
    open = null;
  };
  let front = /^---\s*(?:\r?\n|$)/.test(text);
  for (const { line, n, code } of linesOf(text)) {
    if (front) { if (n > 1 && /^---\s*$/.test(line)) front = false; continue; }
    if (code || !line.trim() || /^\s*(?:#|\||---+\s*$)/.test(line)) { close(); continue; }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) close();
    if (open) open.text += ' ' + line.trim(); else open = { line: n, text: line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim() };
  }
  close();
  return out;
}

function runsOf(words) {
  const out = new Set();
  for (let i = 0; i + 2 < words.length; i++) out.add(words[i] + ' ' + words[i + 1] + ' ' + words[i + 2]);
  return out;
}

/**
 * The passages that stand in more than one of `files`, or twice in one. At least one copy has to load at every start: only
 * then is the second one paid for beside it. `{ text, chars, exact, places: [{ path, name, scope, line, always }] }`.
 */
async function duplicatePassages(files) {
  const all = [];
  for (const f of files) {
    for (const p of passagesOf(f.text)) all.push({ ...p, file: f, runs: runsOf(p.words) });
    await breathe();
  }
  const groupOf = all.map((_, i) => i);
  const root = (i) => { while (groupOf[i] !== i) i = groupOf[i]; return i; };
  const firstOf = new Map(); // the same words -> the first passage that has them
  const byRun = new Map();
  for (let i = 0; i < all.length; i++) {
    if (i % 200 === 0) await breathe();
    const words = all[i].words.join(' ');
    if (firstOf.has(words)) { groupOf[i] = firstOf.get(words); continue; } // its runs are the first one's
    firstOf.set(words, i);
    for (const r of all[i].runs) { const at = byRun.get(r); if (at) at.push(i); else byRun.set(r, [i]); }
  }

  for (let i = 0; i < all.length; i++) {
    if (i % 200 === 0) await breathe();
    if (groupOf[i] !== i && firstOf.get(all[i].words.join(' ')) !== i) continue;
    const common = new Map();
    for (const r of all[i].runs) {
      const at = byRun.get(r);
      if (at.length < 2 || at.length > MAX_SHARED) continue;
      for (const j of at) if (j > i) common.set(j, (common.get(j) || 0) + 1);
    }
    for (const [j, n] of common) {
      if (n / Math.min(all[i].runs.size, all[j].runs.size) >= NEAR) groupOf[root(j)] = root(i);
    }
  }
  const groups = new Map();
  all.forEach((p, i) => { const r = root(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(p); });
  const out = [];
  for (const g of groups.values()) {
    if (g.length < 2 || !g.some((p) => p.file.load === 'always')) continue;
    out.push({
      text: g[0].text.length > 240 ? g[0].text.slice(0, 239) + '…' : g[0].text,
      chars: g[0].text.length,
      exact: g.every((p) => p.words.join(' ') === g[0].words.join(' ')),
      places: g.map((p) => ({ path: p.file.path, name: p.file.name, scope: p.file.scope, line: p.line, always: p.file.load === 'always' })),
    });
  }
  return out.sort((a, b) => b.chars * (b.places.length - 1) - a.chars * (a.places.length - 1));
}

// ── The answer ───────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * At most `max` rows for each CLI, so that a long list of one never empties another's. `keysOf(row)` names the CLIs a row
 * belongs to; it stays while one of them has room. `{ rows, more }`, `more` = CLI key -> rows left out.
 */
function capPerCli(rows, max, keysOf) {
  const kept = new Map();
  const more = new Map();
  const add = (map, k) => map.set(k, (map.get(k) || 0) + 1);
  const out = rows.filter((r) => {
    const keys = keysOf(r);
    const room = keys.some((k) => (kept.get(k) || 0) < max);
    for (const k of keys) add(room ? kept : more, k);
    return room;
  });
  return { rows: out, more };
}

/** The context window, in tokens, of the CLI's newest session among `rows`; null when it is not known. */
function lastWindow(rows, cliKey) {
  const shared = resourceInventory._shared;
  const ours = rows.filter((r) => {
    const descriptor = !r.parentSessionId && shared.backendById(r.backendId);
    return descriptor && shared.cliOf(descriptor).key === cliKey;
  }).sort((a, b) => new Date(b.modified) - new Date(a.modified));
  if (!ours.length) return null;
  try { return (ctx.figuresOf(ours[0].sessionId) || {}).windowTokens || null; } catch { return null; }
}

const LOAD_ORDER = ['always', 'listing', 'on-demand'];

/**
 * Measure one project: `{ ok, clis, references, duplicates, declines }` or `{ ok: false, reason }`.
 *   clis        per CLI `{ cli, files, totals, windowTokens, notes }`, `windowTokens` being the window of its last session here or null; a file is `{ path, name, scope, kind, load, tokens, demandTokens, flags }`,
 *               `more: { references, duplicates }` counts the rows of that CLI that were left out
 *   references  C2, one row per file and target; `clis` are the keys of the CLIs that load the file
 *   duplicates  C3, per CLI: two CLIs never load each other's files, so a passage in both costs nothing twice
 *   declines    the CLIs that do not say what they load
 *   notes       what the checks could not see
 */
async function measureProject({ projectPath } = {}) {
  if (typeof projectPath !== 'string' || !projectPath || !skills.projectAllowed(projectPath)) {
    return { ok: false, reason: 'That project is not on the list.' };
  }
  try {
    if (!(await fs.promises.stat(projectPath)).isDirectory()) throw new Error('not a folder');
  } catch { return { ok: false, reason: 'The project folder is not there.' }; }

  const shared = resourceInventory._shared;
  let sessions = [];
  try { sessions = (ctx.sessionsOf && ctx.sessionsOf(projectPath)) || []; } catch { sessions = []; } // the share of the window is left out then
  const clis = [];
  const declines = [];
  const every = new Map(); // one entry per real file, for the checks that do not depend on the CLI
  const usedBy = new Map(); // the same keys -> the keys of the CLIs that load the file
  const broken = [];
  const duplicates = [];
  for (const b of shared.inventoryBackends()) {
    const descriptor = shared.backendById(b.id);
    if (!descriptor) continue;
    const cli = shared.cliOf(descriptor);
    let answer = null;
    if (typeof descriptor.contextFiles === 'function') {
      let model = null;
      try { model = typeof ctx.configuredModel === 'function' ? ctx.configuredModel(descriptor, projectPath) : null; } catch { model = null; }
      try { answer = await descriptor.contextFiles({ projectPath, model }); } catch (err) {
        ctx.log.warn(`[project-check] ${descriptor.id} could not be measured: ${(err && err.code) || (err && err.name) || 'error'}`);
        declines.push({ cli, sentence: `${cli.label} could not be measured. The log names the kind of error.` });
        continue;
      }
    }
    if (!answer) { declines.push({ cli, sentence: `${cli.label} does not say yet which files it loads.` }); continue; }

    const files = answer.files.map((f) => ({
      path: f.path, name: f.name, scope: f.scope, kind: f.kind, load: f.load,
      tokens: tokensOf(f.always), demandTokens: tokensOf(f.onDemand), flags: f.flags,
    })).sort((a, b2) => LOAD_ORDER.indexOf(a.load) - LOAD_ORDER.indexOf(b2.load) || b2.tokens - a.tokens || b2.demandTokens - a.demandTokens);
    const sum = (scope, key) => files.filter((f) => !scope || f.scope === scope).reduce((n, f) => n + f[key], 0);
    clis.push({
      cli, files, windowTokens: lastWindow(sessions, cli.key), notes: answer.notes || [],
      totals: { always: sum(null, 'tokens'), global: sum('global', 'tokens'), project: sum('project', 'tokens'), onDemand: sum(null, 'demandTokens') },
    });
    for (const f of answer.files) {
      const k = pathKey(f.path);
      if (!every.has(k)) { every.set(k, f); usedBy.set(k, []); }
      if (!usedBy.get(k).includes(cli.key)) usedBy.get(k).push(cli.key);
    }
    for (const r of answer.broken || []) {
      const f = answer.files.find((x) => x.path === r.path);
      broken.push({
        path: r.path, name: r.name || (f ? f.name : path.basename(r.path)), scope: r.scope || (f ? f.scope : 'project'),
        line: r.line, kind: r.kind || 'import', target: r.target, cli: cli.key,
      });
    }
    for (const d of await duplicatePassages(answer.files.filter((f) => !LISTED.includes(f.kind)))) duplicates.push({ cli, tokens: tokensOf(d.chars), ...d });
  }

  const dead = await deadReferences([...every.values()], projectPath);
  const references = [...broken, ...dead.rows].map(({ cli, ...r }) => ({ ...r, clis: usedBy.get(pathKey(r.path)) || [cli] }));
  const refs = capPerCli(references, MAX_REFS, (r) => r.clis);
  const twice = capPerCli(duplicates, MAX_PASSAGES, (d) => [d.cli.key]);
  return {
    ok: true, declines,
    clis: clis.map((c) => ({ ...c, more: { references: refs.more.get(c.cli.key) || 0, duplicates: twice.more.get(c.cli.key) || 0 } })),
    notes: [
      ...(dead.truncated ? ['The project is too large to be looked through whole, so a path or a script that seems to be missing is not reported.'] : []),
      ...(dead.cut ? [`The files name more than ${MAX_LOOKUPS} paths, links and scripts. The rest was not looked for.`] : []),
    ],
    references: refs.rows, duplicates: twice.rows,
  };
}

function registerIpc(ipcMain) {
  ipcMain.handle('measure-project', async (_e, projectPath) => {
    try { return await measureProject({ projectPath }); } catch (err) {
      return { ok: false, reason: readableError(err, 'The project could not be measured.', ctx && ctx.log) };
    }
  });
}

module.exports = {
  init, registerIpc, measureProject,
  _referencesOf: referencesOf, _deadReferences: deadReferences, _duplicatePassages: duplicatePassages, _passagesOf: passagesOf, _capPerCli: capPerCli, _ctx: () => ctx,
};
