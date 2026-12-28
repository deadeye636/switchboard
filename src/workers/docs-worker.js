'use strict';
// The documentation index behind the `docs` MCP tools (#973, spec 59): one worker per project root, started and ended by
// `src/app/docs-reader.js`. It lists the Markdown files, cuts them into sections and searches them with FTS5 in a database in
// memory. Nothing is written to disk and nothing is watched: every request first brings the index up to date by stat.
//
// Everything here is synchronous on purpose: the thread has one caller, a request runs to its end before the next one is read,
// and the one program it starts (version control's file list) is waited for, so ending the worker leaves no child behind.
//
// CONTAINMENT: a file is read only when it is in the list below, no part of it below the root is a link (checked with `lstat`,
// so a link that points to a network share is never followed), and its real path is inside the root (`path-containment.js`).
//
// workerData: { docsRoot }. A request is `{ id, op: 'search'|'section'|'outline'|'status', args }`, the reply `{ id, result }` or
// `{ id, failed: true }`. No reply holds an absolute path or an error message.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parentPort, workerData, isMainThread } = require('worker_threads');
const vcs = require('../vcs');
const { isInside } = require('../app/path-containment');
const { isBuildDir, isAsarArchive } = require('../app/build-dirs');

const EXTENSIONS = ['.md', '.markdown'];
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_SECTIONS = 20000;
const MAX_ANSWER_CHARS = 16000;       // one section, one outline
const MAX_HITS = 5;
const MAX_TITLE_CHARS = 200;
const MAX_EXCERPT_CHARS = 400;
const MAX_QUERY_CHARS = 1000;
const MAX_QUERY_WORDS = 32;
const MAX_WALK_ENTRIES = 50000;
const MAX_WALK_DEPTH = 12;
const LIST_TIMEOUT_MS = 10000;
const LIST_MAX_BYTES = 8 * 1024 * 1024;
const LIMITS = Object.freeze({ maxFiles: MAX_FILES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES, maxSections: MAX_SECTIONS, maxAnswerChars: MAX_ANSWER_CHARS, maxWalkEntries: MAX_WALK_ENTRIES });

const STOP_WORDS = new Set(('a an and are as at be but by can do does for from has have how i if in into is it its may of on or '
  + 'should so than that the their then there these they this to was we what when where which who why will with would you your').split(' '));

const isMarkdown = (name) => EXTENSIONS.includes(path.extname(name).toLowerCase());
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// --- the parser ---------------------------------------------------------------------------------------

/**
 * A Markdown text as `{ lines, sections }`. A section is a heading and the lines up to the next heading of any level:
 * `{ line, end, level, title }`, 1-based, `end` inclusive. The text before the first heading is a section of level 0
 * (title `name`) when it holds anything; a file without headings is that one section. A `#` inside a code fence or the
 * front matter is no heading. Only `#` headings count, not the underlined kind.
 */
function parseSections(text, name) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  let start = 0;
  if (/^---\s*$/.test(lines[0] || '')) {
    const close = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (close > 0) start = close + 1;
  }
  const sections = [{ line: 1, end: lines.length, level: 0, title: name }];
  let fence = null;
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    if (fence) {
      const close = l.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = l.match(/^\s*(`{3,}(?=[^`]*$)|~{3,})/);
    if (open) { fence = open[1]; continue; }
    const h = l.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/);
    if (!h) continue;
    const title = (h[2] || '').replace(/(^|[ \t])#+[ \t]*$/, '').trim();
    sections[sections.length - 1].end = i;
    sections.push({ line: i + 1, end: lines.length, level: h[1].length, title });
  }
  const first = sections[0];
  if (!lines.slice(0, first.end).join('').trim()) sections.shift();
  return { lines, sections };
}

/** The FTS5 query for the words of `query`, each quoted and OR'ed, so nothing in it is read as syntax. '' for no word. */
function matchQuery(query) {
  const words = [...new Set((String(query || '').slice(0, MAX_QUERY_CHARS).match(/[\p{L}\p{M}\p{N}_]+/gu) || []).map((w) => w.toLowerCase()))];
  const kept = words.filter((w) => !STOP_WORDS.has(w));
  return (kept.length ? kept : words).slice(0, MAX_QUERY_WORDS).map((w) => `"${w}"`).join(' OR ');
}

// --- the file list ------------------------------------------------------------------------------------

/** Without version control: the Markdown files below the root. No link is followed, generated folders are skipped. */
function walk(root, limits) {
  const out = [];
  let seen = 0;
  let cut = false;
  const visit = (dir, prefix, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (++seen > limits.maxWalkEntries) { cut = true; return; }
      if (isAsarArchive(e.name) || e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (isBuildDir(e.name)) continue;
        if (depth >= MAX_WALK_DEPTH) { cut = true; continue; }
        visit(path.join(dir, e.name), `${prefix}${e.name}/`, depth + 1);
      } else if (e.isFile() && isMarkdown(e.name)) out.push(prefix + e.name);
    }
  };
  visit(root, '', 0);
  return { files: out, cut };
}

/**
 * The project-relative paths ('/' separated) of its Markdown files: what version control knows or would add, else a walk.
 * Throws when version control is there and cannot answer: a walk would read what the project ignores.
 */
function listFiles(root, limits) {
  const provider = vcs.detect(root);
  if (!provider || typeof provider.listFilesArgs !== 'function') return walk(root, limits);
  const out = execFileSync(provider.bin, provider.listFilesArgs({ extensions: EXTENSIONS }), {
    cwd: root, timeout: LIST_TIMEOUT_MS, maxBuffer: LIST_MAX_BYTES, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  return { files: [...new Set(out.split('\0').filter((f) => f && isMarkdown(f)))].sort(), cut: false };
}

/** The stat of a listed file, or null: gone, not a regular file, reached through a link, or outside the root. */
function statInside(root, rel, dirs) {
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || isAsarArchive(p))) return null;
  let at = root;
  let st = null;
  for (let i = 0; i < parts.length; i++) {
    at = path.join(at, parts[i]);
    const last = i === parts.length - 1;
    if (!last && dirs.has(at)) { if (!dirs.get(at)) return null; continue; }
    try { st = fs.lstatSync(at); } catch { st = null; }
    const ok = !!st && !st.isSymbolicLink() && (last ? st.isFile() : st.isDirectory());
    if (!last) dirs.set(at, ok);
    if (!ok) return null;
  }
  return isInside(at, root) ? st : null;
}

// --- the index ----------------------------------------------------------------------------------------

function createIndex(root, overrides) {
  const limits = { ...LIMITS, ...(overrides || {}) };
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec("create virtual table s using fts5(title, body, file unindexed, line unindexed, tokenize='porter unicode61 remove_diacritics 2')");
  const insert = db.prepare('insert into s (title, body, file, line) values (?, ?, ?, ?)');
  const remove = db.prepare('delete from s where rowid = ?');
  const find = db.prepare("select file, line, snippet(s, 1, '', '', ' … ', 40) as cut from s where s match ? order by bm25(s, 6, 1), file, line limit ?");
  const known = new Map();   // rel -> { stamp, bytes, lines, sections, rows: rowid[] }
  let skipped = new Set();
  let notes = {};

  const drop = (rel) => {
    const entry = known.get(rel);
    if (!entry) return;
    for (const id of entry.rows) remove.run(id);
    known.delete(rel);
  };

  const sync = db.transaction(() => {
    if (!fs.statSync(root).isDirectory()) throw new Error('no project folder');
    const listed = listFiles(root, limits);
    const dirs = new Map();
    const present = new Set();
    const nowSkipped = new Set();
    const count = { tooLarge: 0, overTotal: 0, overFiles: 0, sectionsCut: false, listCut: listed.cut };
    let bytes = 0;
    let used = 0;
    for (const rel of listed.files) {
      const st = statInside(root, rel, dirs);
      if (!st) continue;
      const skip = (why) => { count[why]++; nowSkipped.add(rel); };
      if (present.size >= limits.maxFiles) { skip('overFiles'); continue; }
      if (st.size > limits.maxFileBytes) { skip('tooLarge'); continue; }
      if (bytes + st.size > limits.maxTotalBytes) { skip('overTotal'); continue; }
      const stamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      let entry = known.get(rel);
      if (!entry || entry.stamp !== stamp) {
        let text;
        try { text = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { continue; }
        drop(rel);
        entry = { stamp, bytes: st.size, rows: [], ...parseSections(text, path.basename(rel)) };
        known.set(rel, entry);
      }
      present.add(rel);
      bytes += entry.bytes;
      const take = Math.min(entry.sections.length, limits.maxSections - used);
      if (take < entry.sections.length) count.sectionsCut = true;
      used += take;
      if (entry.rows.length === take) continue;
      for (const id of entry.rows) remove.run(id);
      entry.rows = entry.sections.slice(0, take).map((s) => insert.run(
        `${s.title} ${rel}`, entry.lines.slice(s.level ? s.line : s.line - 1, s.end).join('\n'), rel, s.line).lastInsertRowid);
    }
    for (const rel of [...known.keys()]) if (!present.has(rel)) drop(rel);
    skipped = nowSkipped;
    notes = count;
  });

  /** A requested path to the listed one. Windows names a file without regard to case. */
  const resolve = (file) => {
    if (known.has(file) || skipped.has(file)) return file;
    if (process.platform !== 'win32') return null;
    const want = file.toLowerCase();
    return [...known.keys(), ...skipped].find((k) => k.toLowerCase() === want) || null;
  };
  const fileOf = (file) => {
    const rel = resolve(file);
    if (rel === null) return { error: { ok: false, code: 'not-found' } };
    if (skipped.has(rel)) return { error: { ok: false, code: 'left-out' } };
    return { rel, entry: known.get(rel) };
  };
  // A section past the section bound is not in the search, but its file is read and outlined like any other.
  const ops = {
    // For the project's settings page: how much the search covers. Numbers only.
    status() {
      return { ok: true, files: known.size };
    },
    search({ query }) {
      const match = matchQuery(query);
      const hits = (match ? find.all(match, MAX_HITS) : []).map((r) => {
        const s = known.get(r.file).sections.find((x) => x.line === r.line);
        return { file: r.file, line: r.line, title: clip(s.title, MAX_TITLE_CHARS), excerpt: clip(String(r.cut || '').replace(/\s+/g, ' ').trim(), MAX_EXCERPT_CHARS) };
      });
      return { ok: true, files: known.size, hits };
    },
    section({ file, line }) {
      const { error, rel, entry } = fileOf(file);
      if (error) return error;
      const s = entry.sections.find((x) => line >= x.line && line <= x.end);
      if (!s) return { ok: false, code: 'no-section' };
      const text = entry.lines.slice(s.line - 1, s.end).join('\n').replace(/\s+$/, '');
      return { ok: true, file: rel, line: s.line, end: s.end, title: clip(s.title, MAX_TITLE_CHARS), text: text.slice(0, limits.maxAnswerChars), cut: text.length > limits.maxAnswerChars };
    },
    outline({ file }) {
      const { error, rel, entry } = fileOf(file);
      if (error) return error;
      const headings = [];
      let chars = 0;
      let cut = false;
      for (const s of entry.sections) {
        if (!s.level) continue;
        const title = clip(s.title, MAX_TITLE_CHARS);
        chars += title.length + 16;
        if (chars > limits.maxAnswerChars) { cut = true; break; }
        headings.push({ line: s.line, level: s.level, title });
      }
      return { ok: true, file: rel, lines: entry.lines.length, headings, cut };
    },
  };

  return {
    handle(op, args) {
      if (!Object.prototype.hasOwnProperty.call(ops, op)) throw new Error('unknown request');
      sync();
      return { ...ops[op](args || {}), notes };
    },
    close: () => db.close(),
  };
}

if (!isMainThread && parentPort && workerData && typeof workerData.docsRoot === 'string') {
  let index = null;
  parentPort.on('message', (m) => {
    if (!m || typeof m !== 'object') return;
    try {
      index = index || createIndex(workerData.docsRoot, workerData.limits);
      parentPort.postMessage({ id: m.id, result: index.handle(m.op, m.args) });
    } catch {
      // The index may be half updated: the next request builds it new. A raw message may carry a path, so none is passed on.
      try { if (index) index.close(); } catch { /* already closed */ }
      index = null;
      parentPort.postMessage({ id: m.id, failed: true });
    }
  });
}

module.exports = { parseSections, matchQuery, createIndex, LIMITS };
