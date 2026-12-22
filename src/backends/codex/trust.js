// backends/codex/trust.js — Codex' per-project trust, in its own config (#171).
//
// Codex asks "Do you trust this directory?" the first time it runs somewhere, and remembers the answer
// in (CODEX_HOME|~/.codex)/config.toml:
//
//   [projects.'d:\example\example']
//   trust_level = "trusted"
//
// Ticking "Trusted" in the project manager used to write Claude's config and nothing else — so the
// column said "trusted" and Codex asked anyway. This is the other half.
//
// We do NOT parse or rewrite the whole TOML. That file is Codex' own, it holds settings we do not
// understand, and a round-trip through a serializer would reformat all of it. We touch exactly the one
// `[projects.'<path>']` table, the way claude-config touches exactly one field of ~/.claude.json.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeTextFile } = require('../../app/safe-write');

// Codex' home, following the isolated store first (#241). SWITCHBOARD_STORE_CODEX names the sessions dir;
// the home is its parent. CODEX_HOME is the CLI's own variable and stays the next-best answer.
//
// This one WRITES: the Projects admin's trust toggle edits `config.toml`, so without the override a demo
// instance edited the user's real Codex config — the same defect that was fixed for Claude's `.claude.json`.
function codexHome() {
  const store = process.env.SWITCHBOARD_STORE_CODEX;
  if (store) return path.dirname(store);
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function configPath() {
  return path.join(codexHome(), 'config.toml');
}

// A TOML table header for a project path. Codex writes it single-quoted (a literal string), which is what
// makes a Windows path with backslashes safe to store verbatim — and we match that whenever we can.
//
// But a literal string cannot contain a single quote and has no escape at all, so a directory named with
// an apostrophe (`D:\Bob's stuff`) produced `[projects.'D:\Bob's stuff']`: not merely wrong, but INVALID
// TOML in the middle of somebody else's config, which then fails to parse as a whole. Such a path goes in
// a basic string instead, where the backslashes have to be doubled.
function tableHeader(projectPath) {
  const p = String(projectPath);
  if (!/['\r\n]/.test(p)) return `[projects.'${p}']`;
  const escaped = p
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `[projects."${escaped}"]`;
}

// The two spellings above, read back. A basic string carries escapes; a literal one is verbatim.
const HEADER_RE = /^\s*\[projects\.(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\]\s*$/;
const BASIC_ESCAPES = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };

/** The project path a `[projects.…]` header names, or null if the line is not one. */
function headerPath(line) {
  const m = String(line).match(HEADER_RE);
  if (!m) return null;
  if (m[1] != null) return m[1];                                   // literal string: what you see
  return m[2].replace(/\\(.)/g, (_, c) => (c in BASIC_ESCAPES ? BASIC_ESCAPES[c] : c));
}

/**
 * Every project's trust level, as written in the file: Map<projectPath, 'trusted' | string>.
 *
 * Paths are returned VERBATIM. A real config carries the same directory twice, in different case
 * (`d:\example\x` and `D:\Example\x`) — Codex writes whatever cwd it was started with, so the caller
 * has to compare case-insensitively on Windows.
 */
function parseTrust(toml) {
  const out = new Map();
  const lines = String(toml || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const project = headerPath(lines[i]);
    if (project == null) continue;
    // Read the table's body until the next table header.
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*\[/.test(lines[j])) break;
      const t = lines[j].match(/^\s*trust_level\s*=\s*["']([^"']*)["']/);
      if (t) { out.set(project, t[1]); break; }
    }
  }
  return out;
}

/**
 * The same answer for many projects, reading and parsing the config ONCE.
 *
 * The Projects admin asks for every row it renders, and `get` opens config.toml each time — so a machine
 * with fifty projects parsed the file fifty times to draw one table.
 */
function getMany(projectPaths) {
  const out = new Map();
  let toml;
  try { toml = fs.readFileSync(configPath(), 'utf8'); } catch {
    for (const p of projectPaths) out.set(p, null);
    return out;
  }
  const levels = new Map();
  for (const [p, level] of parseTrust(toml)) levels.set(norm(p), level);
  for (const p of projectPaths) {
    const level = levels.get(norm(p));
    out.set(p, level === undefined ? null : level === 'trusted');
  }
  return out;
}

/**
 * Set (or clear) a project's trust in a TOML string, returning the new string.
 *
 * `trusted: false` removes the `trust_level` line rather than writing `"untrusted"` — the absence of a
 * level is what Codex reads as "ask me", and inventing a value it may not know is worse than saying
 * nothing. An empty table is left behind, which is harmless and preserves any other keys the user put
 * there.
 *
 * `trusted: null` takes the answer back altogether (#945): the table goes too when nothing else is in it.
 * That is for a folder the app itself trusted and has removed (a task's worktree), where every table left
 * behind is one more dead entry in the user's config. Adding a table and dropping it again gives the text
 * back as it was, so the append below keeps the file's own ending: its blank lines, or a missing newline.
 */
function setTrust(toml, projectPath, trusted) {
  const src = String(toml || '');
  const lines = src.split(/\r?\n/);
  const header = tableHeader(projectPath);

  // Find the table by the path it NAMES, not by the text it is written with — the same path can be
  // spelled as a literal or as an escaped basic string, and matching the raw line would miss the other.
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headerPath(lines[i]) === projectPath) { start = i; break; }
  }

  // No table yet: append one (only when there is something to say).
  if (start === -1) {
    if (!trusted) return src;
    const endsLine = src === '' || src.endsWith('\n');
    const gap = src === '' ? '' : (endsLine ? '\n' : '\n\n');
    return `${src}${gap}${header}\ntrust_level = "trusted"${endsLine ? '\n' : ''}`;
  }

  // Table exists: find its body and replace/remove the trust_level line.
  let end = lines.length;
  for (let j = start + 1; j < lines.length; j++) {
    if (/^\s*\[/.test(lines[j])) { end = j; break; }
  }
  const body = lines.slice(start + 1, end).filter(l => !/^\s*trust_level\s*=/.test(l));
  if (trusted) body.unshift('trust_level = "trusted"');

  if (trusted === null && body.every(l => !l.trim())) {
    // The header goes, and with it the one blank line that set the table apart.
    const before = lines.slice(0, start);
    const after = [...body, ...lines.slice(end)];
    if (before.length) { if (!before[before.length - 1].trim()) before.pop(); }
    else if (after.length > 1 && !after[0].trim()) after.shift();
    return [...before, ...after].join('\n');
  }

  return [...lines.slice(0, start + 1), ...body, ...lines.slice(end)].join('\n');
}

// --- file access ---

/** The trust level Codex has recorded for this project, or null when it has never been asked. */
function get(projectPath) {
  if (!projectPath) return null;
  let toml;
  try { toml = fs.readFileSync(configPath(), 'utf8'); } catch { return null; }
  const map = parseTrust(toml);
  const wanted = norm(projectPath);
  for (const [p, level] of map) {
    if (norm(p) === wanted) return level === 'trusted';
  }
  return null;
}

// How many times the read-modify-write is re-derived before giving up (#542). Same shape and same reason
// as `claude/config.js`: a refusal means the file moved, and the answer to that is to look again, not to
// write what we already know is out of date.
const WRITE_ATTEMPTS = 3;

/** A short pause, so three attempts are three tries rather than three collisions with one write burst. */
function pauseBeforeRetry(random = Math.random) {
  const until = Date.now() + 5 + Math.floor(random() * 15);
  while (Date.now() < until) { /* wait */ }
}

/**
 * Write the trust level (`true`, `false`, or `null` to take the answer back, see `setTrust`), through
 * `safe-write.js` like every other write into a file a CLI owns (#542).
 *
 * The atomicity was here from the start; the BASELINE was not. This is a read-modify-write over a file
 * Codex rewrites whenever it is asked to remember something, and the whole document goes back — so
 * anything it stored between our read and our write was not overwritten by a conflicting value, it was
 * simply absent from the text we handed back. The gap is a user's reaction time in a dialog, not
 * milliseconds. `writeTextFile` refuses when the file no longer holds what we parsed, and the mutation is
 * re-derived against what is actually there. It also keeps the file's own line endings, which a
 * `config.toml` with CRLF lines otherwise loses in full on the first trust click.
 */
function set(projectPath, trusted) {
  if (!projectPath) return { ok: false, error: 'No project path' };
  const file = configPath();
  let backedUp = false;
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    if (attempt > 1) pauseBeforeRetry();
    let toml = '';
    try { toml = fs.readFileSync(file, 'utf8'); } catch {
      // No config yet — Codex writes one on first run. Creating it just for a trust entry is honest
      // enough (the table is all it would contain), but only if the directory is there.
      if (!fs.existsSync(codexHome())) return { ok: false, error: 'Codex is not installed here' };
    }

    // Update EVERY spelling of the path the file already carries (a real config holds `d:\x` and `D:\X`
    // as separate tables), so trusting a project does not leave a stale untrusted twin behind.
    let next = toml;
    const existing = [...parseTrust(toml).keys()].filter(p => norm(p) === norm(projectPath));
    for (const spelling of existing) next = setTrust(next, spelling, trusted);
    if (!existing.length) next = setTrust(next, projectPath, trusted);

    if (toml && !backedUp) {
      // Once per call, not once per attempt: a retry's copy would overwrite the backup with the other
      // writer's newer version, and a `.bak` that tracks the file it is a fallback FOR is not one.
      try { fs.copyFileSync(file, file + '.bak'); backedUp = true; } catch (err) { return failure(err); }
    }

    // `toml` is '' when there was no file. Passing it as the baseline is what we want either way: with
    // nothing on disk the compare is skipped and the file is created, and if Codex created one in the
    // meantime the compare refuses and the next attempt reads what it wrote.
    const res = writeTextFile(file, next, { expectPrevious: toml, mustExist: false });
    if (res.ok) return { ok: true };
    if (res.code === 'stale') continue;
    return failure(res.cause);
  }
  return { ok: false, error: "Codex' trust file could not be written: another program kept changing it. Try again." };
}

// The message names `config.toml` under the user's Codex home, and this answer is shown in a dialog
// (#457). A backend words its own refusal rather than reaching into `src/app/`.
function failure(err) {
  return { ok: false, error: `Codex' trust file could not be written (${err && err.code ? err.code : 'unknown error'}).` };
}

function norm(p) {
  const t = String(p || '').replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? t.toLowerCase() : t;
}

module.exports = { get, getMany, set, parseTrust, setTrust, configPath, _WRITE_ATTEMPTS: WRITE_ATTEMPTS };
