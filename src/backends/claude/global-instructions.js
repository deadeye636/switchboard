// backends/claude/global-instructions.js — what an ISOLATED instance's Claude sees of the user's own instructions (#938).
//
// A Claude started with CLAUDE_CONFIG_DIR loads nothing from `~/.claude` (#926). The isolated instance chooses one of
// three levels, and this module makes its store match before every launch:
//
//   off     nothing. A store this module never touched is not touched now either.
//   read    `~/.claude/CLAUDE.md` and the rules come in; Claude's edit tools are refused under `~/.claude`.
//   shared  the same instructions, and Claude may edit the real files. The rules folder is a link to the real one.
//
// Measured with `scripts/measure-claude-config-dir.js` (Claude 2.1.357), and it decides the shape:
//   - an imported rule loads ALWAYS, its `paths:` header ignored. So in `read` a rule with that header is copied into
//     the store's `rules` folder, where the header works; every other rule is imported, so a relative import inside it
//     still resolves next to the real file;
//   - a link (or a folder) INSIDE the store's `rules` is read like the folder itself. So everything this module adds
//     there sits in one folder of its own, and the store's own rules stay beside it.
//
// What this module added is written down in STATE_FILE, and only that is ever taken back. Nothing here writes into
// `~/.claude`: `shared` creates a link in the store, and it is Claude that writes through it.
//
// Synchronous on purpose: several sessions restored at once all pass through here, and two interleaved passes over one
// store would undo each other. It is a handful of small local files, and only an isolated instance gets here.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeTextFile, applyEncoding } = require('../../app/safe-write');
const { isAtOrInside, samePath } = require('../../app/path-containment');

const SETTING = 'isolatedGlobalInstructions';
const LEVELS = ['off', 'read', 'shared'];
const RULES_DIR = 'switchboard-global';
const STATE_FILE = '.switchboard-global-instructions.json';
const DENY = 'Edit(~/.claude/' + '**)';   // in two parts: the source guards read the whole pattern as a comment opener
const BLOCK_MARK = '<!-- switchboard:global-instructions ';
const BLOCK_START = `${BLOCK_MARK}(written by Switchboard at every launch) -->`;
const BLOCK_END = '<!-- /switchboard:global-instructions -->';
const MAX_RULES = 500;
const MAX_DEPTH = 8;

function levelOf(settings) {
  const value = settings && settings[SETTING];
  return LEVELS.includes(value) ? value : 'off';
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function lstat(p) {
  try { return fs.lstatSync(p); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function write(file, text, previous) {
  // The rename in `writeTextFile` would put a plain file where the user has a link.
  const st = lstat(file);
  if (st && st.isSymbolicLink()) throw new Error(`${path.basename(file)} of the isolated store is a link; Switchboard does not replace it`);
  const res = writeTextFile(file, text, { mustExist: false, expectPrevious: previous });
  if (!res.ok) throw res.cause || new Error(res.error || res.code);
}

/** Every rule file under `root`, as forward-slash paths relative to it. */
function ruleFiles(root, rel = '', depth = 0, out = []) {
  let entries;
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return out; }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (out.length >= MAX_RULES) break;
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    let kind = entry;
    if (entry.isSymbolicLink()) { try { kind = fs.statSync(path.join(root, child)); } catch { continue; } }
    if (kind.isDirectory()) { if (depth < MAX_DEPTH) ruleFiles(root, child, depth + 1, out); }
    else if (kind.isFile() && /\.md$/i.test(entry.name)) out.push(child);
  }
  return out;
}

/** A rule an import line would change: one with a `paths:` header, or a name an import line cannot carry. */
function mustCopy(rel, text) {
  if (!/^[\w./-]+$/.test(rel)) return true;
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return !!header && /^paths\s*:/m.test(header[1]);
}

/**
 * The text without the block. Only the markers and the import lines this module writes go: a line somebody put between
 * the markers, or behind a start whose end was deleted, is theirs and stays.
 */
function withoutBlock(text) {
  const lines = text.split('\n');
  const out = [];
  const ours = (line) => !line.trim() || line.startsWith('@~/.claude/');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === BLOCK_END) continue;
    if (!lines[i].startsWith(BLOCK_MARK)) { out.push(lines[i]); continue; }
    while (out.length && !out[out.length - 1].trim()) out.pop();
    const rest = lines.slice(i + 1);
    const end = rest.findIndex((line) => line.trim() === BLOCK_END);
    const again = rest.findIndex((line) => line.startsWith(BLOCK_MARK));
    const closed = end >= 0 && (again < 0 || end < again);
    const theirs = closed ? rest.slice(0, end).filter((line) => !ours(line)) : [];
    if (closed) i += end + 1;
    else while (i + 1 < lines.length && ours(lines[i + 1])) i++;
    while (i + 1 < lines.length - 1 && !lines[i + 1].trim()) i++;
    const more = theirs.length || lines.slice(i + 1).some((line) => line.trim());
    if (out.length && more) out.push('');
    out.push(...theirs);
    if (i + 1 >= lines.length) out.push('');
  }
  return out.join('\n');
}

function writeBlock(store, lines) {
  const file = path.join(store, 'CLAUDE.md');
  const before = readText(file);
  const text = (before || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');   // `writeTextFile` puts both back
  if (!lines.length && !text.includes(BLOCK_MARK)) return;
  const own = withoutBlock(text);
  const block = lines.length ? `${BLOCK_START}\n\n${lines.join('\n')}\n\n${BLOCK_END}\n` : '';
  const next = own.trim() ? (block ? `${own.replace(/\n*$/, '\n')}\n${block}` : own) : block;
  if (next === text) return;
  // The file held nothing but the block: it was this module's.
  if (!next) { fs.unlinkSync(file); return; }
  write(file, next, before);
}

/** Add or take back the one permission rule. Throws on a settings file that is not JSON, and leaves it alone. */
function setDeny(store, wanted, ownsFile) {
  const file = path.join(store, 'settings.json');
  const before = readText(file);
  if (before === null && !wanted) return;
  const settings = before && before.trim() ? JSON.parse(before.replace(/^\uFEFF/, '')) : {};
  const permissions = settings.permissions || {};
  const deny = Array.isArray(permissions.deny) ? permissions.deny : [];
  if (deny.includes(DENY) === wanted) return;
  const next = wanted ? [...deny, DENY] : deny.filter((rule) => rule !== DENY);
  settings.permissions = { ...permissions, deny: next };
  if (!next.length) delete settings.permissions.deny;
  if (!Object.keys(settings.permissions).length) delete settings.permissions;
  if (!wanted && ownsFile && !Object.keys(settings).length) { fs.unlinkSync(file); return; }
  write(file, JSON.stringify(settings, null, 2) + '\n', before);
}

function hasDeny(store) {
  const text = readText(path.join(store, 'settings.json'));
  if (!text || !text.trim()) return false;
  const deny = (JSON.parse(text.replace(/^\uFEFF/, '')).permissions || {}).deny;
  return Array.isArray(deny) && deny.includes(DENY);
}

/** Take the rules folder this module made away. A link is unlinked, never walked into. */
function removeRules(dir) {
  const st = lstat(dir);
  if (!st) return;
  if (st.isSymbolicLink()) fs.unlinkSync(dir);
  else fs.rmSync(dir, { recursive: true, force: true });
}

function linkRules(dir, target) {
  const st = lstat(dir);
  if (st && st.isSymbolicLink() && samePath(dir, target)) return;
  removeRules(dir);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.symlinkSync(target, dir, 'junction');   // no admin rights on Windows; the type is ignored elsewhere
}

/** Drop everything in the copies folder that is no copy any more. A link is unlinked, never followed. */
function pruneCopies(dir, copies, rel = '') {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) pruneCopies(dir, copies, child);
    else if (entry.isSymbolicLink() || !copies.has(child)) fs.unlinkSync(path.join(dir, child));
  }
}

function copyRules(dir, copies) {
  const st = lstat(dir);
  if (st && !st.isDirectory()) removeRules(dir);   // the link of a former `shared`
  if (!copies.size) { removeRules(dir); return; }
  if (lstat(dir)) pruneCopies(dir, copies);
  for (const [rel, text] of copies) {
    const file = path.join(dir, rel);
    const before = readText(file);
    if (before !== text) write(file, text, before);
  }
}

/**
 * Make the isolated store `store` show the level. Throws on a failure; `prepareIsolatedHome` words it.
 * Returns the level that applies now.
 */
function apply({ level, store, home = path.join(os.homedir(), '.claude') }) {
  const stateFile = path.join(store, STATE_FILE);
  const stateText = readText(stateFile);
  if (level === 'off' && stateText === null) return 'off';
  // A store that IS the real home, or lies in it, has nothing to take over and would link or deny itself.
  if (isAtOrInside(store, home)) throw new Error('the isolated store lies inside the global Claude folder');

  let state = {};
  try { state = JSON.parse(stateText || '{}') || {}; } catch { state = {}; }
  const rulesDir = path.join(store, 'rules', RULES_DIR);
  // The store's own `rules` may itself lead to the real folder, which may be a link too; then everything below would
  // land there.
  const storeRules = path.dirname(rulesDir);
  const linked = lstat(storeRules);
  if ((linked && linked.isSymbolicLink()) || [home, path.join(home, 'rules')].some((real) => isAtOrInside(storeRules, real))) {
    throw new Error('the rules folder of the isolated store is a link or lies in the global Claude folder; remove the link first');
  }
  // Leaving `shared` starts with its link, before anything that can fail.
  const own = lstat(rulesDir);
  if (level !== 'shared' && state.ownsRules === true && own && own.isSymbolicLink()) fs.unlinkSync(rulesDir);

  // Each step runs even if another failed, and the first failure is thrown at the end: an unreadable settings file
  // must not leave the link to the real rules in place.
  let failure = null;
  const attempt = (step) => { try { return step(); } catch (err) { failure = failure || err; return undefined; } };

  const ownsRules = state.ownsRules === true || lstat(rulesDir) === null;
  const ownsSettings = state.ownsSettings === true || lstat(path.join(store, 'settings.json')) === null;
  const ownsDeny = state.ownsDeny === true || attempt(() => hasDeny(store)) === false;
  const nextState = JSON.stringify({ level, ownsRules, ownsDeny, ownsSettings }, null, 2) + '\n';
  // Before the first change, so an interrupted pass still knows what is its own.
  if (level !== 'off' && nextState !== stateText) write(stateFile, nextState, stateText);

  // The refusal goes in before the instructions, and without it `read` brings none.
  if (level === 'read') attempt(() => setDeny(store, true));
  else if (ownsDeny) attempt(() => setDeny(store, false, ownsSettings));
  const given = level === 'read' && failure ? 'off' : level;

  const lines = [];
  const copies = new Map();
  const realRules = path.join(home, 'rules');
  if (given !== 'off' && fs.existsSync(path.join(home, 'CLAUDE.md'))) lines.push('@~/.claude/CLAUDE.md');
  if (given === 'read') {
    for (const rel of ruleFiles(realRules)) {
      attempt(() => {
        // The way `writeTextFile` spells a new file, so an unchanged rule compares equal at the next launch.
        const text = applyEncoding(fs.readFileSync(path.join(realRules, rel), 'utf8'));
        if (mustCopy(rel, text)) copies.set(rel, text); else lines.push(`@~/.claude/rules/${rel}`);
      });
    }
  }
  if (ownsRules) {
    attempt(() => (given === 'shared' && fs.existsSync(realRules) ? linkRules(rulesDir, realRules) : copyRules(rulesDir, copies)));
  } else if (level !== 'off') {
    failure = failure || new Error(`a folder rules/${RULES_DIR} that Switchboard did not create is in the way`);
  }
  attempt(() => writeBlock(store, lines));
  if (failure) throw failure;   // with the state file kept, so the next launch tries the rest again
  if (level === 'off') fs.unlinkSync(stateFile);
  return level;
}

/**
 * The descriptor hook: called before every launch, does something only in an isolated instance. Never throws — a
 * session without the global instructions is better than no session — and the log says what is missing.
 */
function prepareIsolatedHome({ settings, log } = {}) {
  const projects = process.env.SWITCHBOARD_STORE_CLAUDE;
  if (!projects) return null;
  const level = levelOf(settings);
  try {
    return apply({ level, store: path.dirname(projects) });
  } catch (err) {
    if (log) log.warn(`[global-instructions] level "${level}" could not be applied completely: ${err.message}`);
    return null;
  }
}

module.exports = { prepareIsolatedHome, apply, levelOf, SETTING, LEVELS, RULES_DIR, STATE_FILE, DENY };
