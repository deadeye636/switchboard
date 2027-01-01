'use strict';
// The documentation index behind the `docs` MCP tools (#973, spec 59): one worker per project root, started and ended by
// `src/app/docs-reader.js`. It lists the documentation files (Markdown and reStructuredText), cuts them into sections and searches
// them with FTS5 in a database in memory. Nothing is written to disk and nothing is watched: every request first brings the index up to date by stat.
//
// The file system is read synchronously, the thread has one caller. The one program it starts (version control's file list) is
// started asynchronously, so a hanging one does not keep the thread from being ended, and several repositories are listed at
// once. Requests that wait together share one update. A message `{ end: true }` kills what still runs and ends the thread.
//
// CONTAINMENT: the root arrives with its links already resolved and checked against network shares (`src/app/docs-reader.js`).
// A file is read only when it is in the list below, no part of it below the root is a link (checked with `lstat`, so a link
// that points to a network share is never followed), its real path is inside the root (`path-containment.js`), and the file
// opened is the one that was checked.
//
// Folders the project names (`src/app/docs-folders.js`) are read too, by a walk that asks no version control: naming one is the
// permission. They come after the project's own files, so a bound cuts them first. Folders the user excludes (#1005) are left
// out of every list before anything is opened, and the three limits a user can set (`src/shared/docs-limits.js`) come with each
// request too; both are checked again here.
//
// workerData: { docsRoot }. A request is `{ id, op: 'search'|'section'|'outline'|'status', args, folders, exclude, limits }`, the reply `{ id, result }` or
// `{ id, failed: true }`; `{ alive: true }` comes while a long update reads files. No reply holds an absolute path or an error message.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { parentPort, workerData, isMainThread } = require('worker_threads');
const vcs = require('../vcs');
const { isInside } = require('../app/path-containment');
const { isBuildDir, isAsarArchive } = require('../app/build-dirs');
const { normalizeFolders, excludedFolders, inGitFolder } = require('../app/docs-folders');
const { docsIndexLimits } = require('../shared/docs-limits');
const { closeProbeStdin } = require('../app/terminal/shell-profiles');

const EXTENSIONS = ['.md', '.markdown', '.rst'];
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILE_SECTIONS = 2000;
const MAX_NESTED_REPOS = 50;         // repositories inside the project folder, at any depth
const NESTED_PARALLEL = 4;            // of them listed at once
const NESTED_BUDGET_MS = 4000;        // for all their lists; with LIST_TIMEOUT_MS below the reader's time limit
const MAX_ANSWER_CHARS = 16000;       // one section, one outline
const MAX_HITS = 5;
const MAX_TITLE_CHARS = 200;
const MAX_EXCERPT_CHARS = 400;
const MAX_QUERY_CHARS = 1000;         // of the words searched
const MAX_QUERY_SCAN_CHARS = 100000;
const MAX_QUERY_WORDS = 32;
const MAX_WALK_ENTRIES = 50000;
const MAX_WALK_DEPTH = 12;
const LIST_TIMEOUT_MS = 10000;
const ALIVE_MS = 1000;
const LIST_MAX_BYTES = 32 * 1024 * 1024;   // every file of a repository is named, not only the Markdown ones
const LIMITS = Object.freeze({ ...docsIndexLimits(), maxFileBytes: MAX_FILE_BYTES, maxFileSections: MAX_FILE_SECTIONS, maxNestedRepos: MAX_NESTED_REPOS, nestedParallel: NESTED_PARALLEL, nestedBudgetMs: NESTED_BUDGET_MS, maxAnswerChars: MAX_ANSWER_CHARS, maxWalkEntries: MAX_WALK_ENTRIES });

const STOP_WORDS = new Set(('a an and are as at be but by can do does for from has have how i if in into is it its may of on or '
  + 'should so than that the their then there these they this to was we what when where which who why will with would you your').split(' '));

const isDocument = (name) => EXTENSIONS.includes(path.extname(name).toLowerCase());
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

// --- the parser ---------------------------------------------------------------------------------------

/** A heading's text without the closing `#`s. Scans from the end: a pattern here is quadratic on a long line. */
function headingTitle(rest) {
  const s = rest.trim();
  let i = s.length;
  while (i && s[i - 1] === '#') i--;
  const closing = i < s.length && (i === 0 || s[i - 1] === ' ' || s[i - 1] === '\t');
  return clip(closing ? s.slice(0, i).trimEnd() : s, MAX_TITLE_CHARS);
}

/** The headings of Markdown lines, as `{ at, level, title }` with `at` the line's index. */
function* markdownHeadings(lines) {
  let start = 0;
  if (/^---\s*$/.test(lines[0] || '')) {
    const close = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l));
    if (close > 0) start = close + 1;
  }
  let fence = null;
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    const t = l.trimStart();
    const mark = /^(`{3,}|~{3,})/.exec(t);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !t.slice(mark[1].length).trim()) fence = null;
      continue;
    }
    if (mark && !(mark[1][0] === '`' && t.includes('`', mark[1].length))) { fence = mark[1]; continue; }
    const h = /^ {0,3}(#{1,6})/.exec(l);
    if (!h) continue;
    const rest = l.slice(h[0].length);
    if (rest && rest[0] !== ' ' && rest[0] !== '\t') continue;
    yield { at: i, level: h[1].length, title: headingTitle(rest) };
  }
}

// --- reStructuredText ---------------------------------------------------------------------------------
// Every check looks at a line once, without a pattern that can backtrack: one crafted file must not stall the worker.

const PUNCTUATION = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');
const indented = (l) => l[0] === ' ' || l[0] === '\t';
const blank = (l) => l === undefined || !l.trim();

/** `{ char, length }` when the line is one punctuation character repeated, else null. */
function adornment(l) {
  if (!l || !PUNCTUATION.has(l[0])) return null;
  const s = l.trimEnd();
  for (let i = 1; i < s.length; i++) if (s[i] !== s[0]) return null;
  return { char: s[0], length: s.length };
}

// East Asian wide and fullwidth characters take two columns, combining marks none; docutils measures titles this way.
const WIDE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1F64F}\u{1F900}-\u{1F9FF}\u{20000}-\u{3FFFD}]/u;
function columns(text) {
  let n = 0;
  for (const c of text) {
    if (c === '\t') n += 8 - (n % 8);
    else if (!/\p{Mn}/u.test(c)) n += WIDE.test(c) ? 2 : 1;
  }
  return n;
}

const tableBorder = (l) => l[0] === '=' && /^=+(?: +=+)+$/.test(l.trimEnd());

/**
 * For each line, where a simple table that starts there ends, or 0. As docutils reads it: at the next border when a blank line
 * follows it, else at the one after (the first was the end of the header).
 */
function tableEnds(lines) {
  const ends = new Array(lines.length).fill(0);
  let next = 0;    // the next border below the line
  let after = 0;   // and the one below that
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!tableBorder(lines[i])) continue;
    if (next) ends[i] = blank(lines[next + 1]) ? next : after;
    after = next;
    next = i;
  }
  return ends;
}

// Lines that start something else than a title when a punctuation line follows them: a bullet, a line block (`|` alone, not a
// `|substitution|`), a grid table, a doctest, an anonymous target, a field (`:name: value`, not a `:role:` before its text)
// and an option with its description (two spaces apart).
const NOT_A_TITLE = /^(?:(?:[-*+\u2022\u2023\u2043]|\||>>>|__)(?:\s|$)|\+-|\.\.|:[^:`]+:(?:\s|$))/;
const option = (l) => /^(?:--?|[+/])[A-Za-z0-9]/.test(l) && l.trimEnd().includes('  ');
// An underline narrower than its title still makes a heading from this length on (docutils warns and takes it).
const SHORT_ADORNMENT = 4;
const wideEnough = (length, text) => length >= SHORT_ADORNMENT || length >= columns(text);

/** The overlined title that starts at line `i`, as `{ char, text }`, or null. */
function overlined(lines, i) {
  const over = adornment(lines[i]);
  const text = over && lines[i + 1];
  if (!over || blank(text) || adornment(text)) return null;
  const under = adornment(lines[i + 2]);
  if (!under || under.char !== over.char || under.length !== over.length || !wideEnough(over.length, text.trimEnd())) return null;
  return { char: over.char, text };
}

/**
 * The headings of reStructuredText lines: a text line with an underline of one punctuation character at least as wide (or four
 * long), the same line above it optionally. A level per adornment style, in order of appearance. Indented lines (literal blocks,
 * directive and comment bodies), transitions and tables make none.
 */
function* rstHeadings(lines) {
  const styles = [];
  const ends = tableEnds(lines);
  const level = (style) => {
    const known = styles.indexOf(style);
    return known >= 0 ? known + 1 : styles.push(style);
  };
  const title = (l) => clip(l.trim().replace(/\t/g, ' '), MAX_TITLE_CHARS);
  let free = 0;          // the line after the last heading: a title may follow it directly
  let literal = false;   // a paragraph ended in `::`
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (blank(l)) continue;
    if (literal) {
      literal = false;
      // A quoted literal block: not indented, every line starting with the same punctuation character. An overlined title is not one.
      if (!indented(l) && PUNCTUATION.has(l[0]) && blank(lines[i - 1]) && !overlined(lines, i)) {
        while (i + 1 < lines.length && lines[i + 1][0] === l[0]) i++;
        continue;
      }
    }
    if (ends[i]) { i = ends[i]; continue; }
    // Only a paragraph announces a quoted block: not an indented line, and not a directive such as `.. contents::`.
    if (!indented(l) && !l.startsWith('..') && l.trimEnd().endsWith('::')) literal = true;
    if (indented(l)) continue;
    const startsBlock = i === free || blank(lines[i - 1]) || indented(lines[i - 1]) || lines[i - 1].startsWith('..');
    if (!startsBlock) continue;
    if (adornment(l)) {
      const over = overlined(lines, i);
      if (over) {
        yield { at: i, level: level(`${over.char}${over.char}`), title: title(over.text) };
        i += 2;
        free = i + 1;
      }
      continue;
    }
    const under = adornment(lines[i + 1]);
    if (!under || NOT_A_TITLE.test(l) || option(l) || !wideEnough(under.length, l.trimEnd())) continue;
    yield { at: i, level: level(under.char), title: title(l) };
    i += 1;
    free = i + 1;
  }
}

/**
 * A documentation text as `{ text, lineCount, sections, cut }`; `name` says which kind it is (`.rst`, else Markdown). A section
 * is a heading and the lines up to the next heading of any level: `{ line, end, level, title, from, to }`, lines 1-based with
 * `end` inclusive, `from`/`to` offsets into `text` (the file with `\n` line ends). The text before the first heading is a
 * section of level 0 (title `name`) when it holds anything; a file without headings is that one section. In Markdown a `#`
 * inside a code fence or the front matter is no heading, and only `#` headings count, not the underlined kind. At most `max`
 * sections: the last one then runs to the end and `cut` is true.
 */
function parseSections(source, name, max = MAX_FILE_SECTIONS) {
  const lines = String(source).replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const text = lines.join('\n');
  const sections = [{ line: 1, end: lines.length, level: 0, title: name, from: 0, to: text.length }];
  let cut = false;
  let at = 0;
  let from = 0;
  const headings = /\.rst$/i.test(name) ? rstHeadings(lines) : markdownHeadings(lines);
  for (const h of headings) {
    while (at < h.at) from += lines[at++].length + 1;
    // The level-0 section counts only when it holds something, so it is weighed at the first heading.
    if (sections.length === 1 && !sections[0].level && !text.slice(0, from).trim()) sections.pop();
    if (sections.length >= max) { cut = true; break; }
    if (sections.length) { const last = sections[sections.length - 1]; last.end = h.at; last.to = Math.max(last.from, from - 1); }
    sections.push({ line: h.at + 1, end: lines.length, level: h.level, title: h.title, from, to: text.length });
  }
  if (sections.length === 1 && !sections[0].level && !text.trim()) sections.pop();
  if (sections.length > max) { cut = true; sections.length = max; }
  return { text, lineCount: lines.length, sections, cut };
}

/**
 * `{ match, cut }`: the FTS5 query for the words of `query`, each quoted and OR'ed, so nothing in it is read as syntax ('' for
 * no word), and whether words were left out. Stop words go first, then the bounds apply.
 */
function matchQuery(query) {
  const all = String(query || '');
  const words = [...new Set((all.slice(0, MAX_QUERY_SCAN_CHARS).match(/[\p{L}\p{M}\p{N}_]+/gu) || []).map((w) => w.toLowerCase()))];
  const kept = words.filter((w) => !STOP_WORDS.has(w));
  const pool = kept.length ? kept : words;
  const used = [];
  let chars = 0;
  for (const w of pool) {
    if (used.length >= MAX_QUERY_WORDS || chars + w.length > MAX_QUERY_CHARS) continue;
    used.push(w);
    chars += w.length;
  }
  return { match: used.map((w) => `"${w}"`).join(' OR '), cut: used.length < pool.length || all.length > MAX_QUERY_SCAN_CHARS };
}

// --- the file list ------------------------------------------------------------------------------------

/**
 * What version control lists below `cwd`: `{ files, repos }`, both relative to it, the documentation files and the folders that are
 * repositories with a list of their own. `running` holds the child while it runs.
 */
function versionedList(provider, cwd, running, timeout = LIST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = execFile(provider.bin, provider.listFilesArgs(),
      { cwd, timeout, maxBuffer: LIST_MAX_BYTES, encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        running.delete(child);
        if (err) return reject(new Error('the file list could not be read'));
        const files = new Set();
        const repos = new Set();
        for (const line of String(stdout).split('\0')) {
          const found = line && provider.parseListEntry(line);
          if (!found) continue;
          if (found.repo) repos.add(found.repo);
          else if (isDocument(found.file)) files.add(found.file);
        }
        resolve({ files: [...files], repos: [...repos].sort() });
      });
    running.add(child);
    closeProbeStdin(child);
  });
}

/** The directory names that make a folder a repository, one per provider. */
const markers = () => vcs.list().map((p) => p.marker).filter(Boolean);

/** The folder `rel` below `root` when it is there and reached through no link: true, false (a link, or no look), null (gone). */
function plainFolder(root, rel) {
  let at = root;
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..' || isAsarArchive(part)) return false;
    at = path.join(at, part);
    let st;
    try { st = fs.lstatSync(at); } catch (err) { return gone(err) ? null : false; }
    if (st.isSymbolicLink()) return false;
    if (!st.isDirectory()) return null;
  }
  return true;
}

/**
 * The documentation files of the repositories in `queue` (folders below `root`), and of those inside them, each through its own
 * version control, so what it ignores stays unread. A few are listed at once, under one time limit. What is past a bound,
 * reached through a link, configured to open a network path or cannot answer is counted in `count.reposLeftOut`.
 */
async function readNested(root, queue, limits, running, files, count, excluded) {
  const deadline = Date.now() + limits.nestedBudgetMs;
  let taken = 0;
  const one = async (rel) => {
    if (excluded.has(rel)) return;
    const plain = plainFolder(root, rel);
    if (plain === null) return;
    if (!plain) throw new Error('reached through a link');
    const dir = path.join(root, rel);
    const names = fs.readdirSync(dir);
    const marker = names.find((n) => markers().includes(n.toLowerCase()));
    // A submodule that was never checked out is an empty folder: there is nothing to read.
    if (!marker && !names.length) return;
    if (taken++ >= limits.maxNestedRepos) throw new Error('over the bound');
    const provider = vcs.list().find((p) => marker && p.marker === marker.toLowerCase());
    if (!provider || typeof provider.listFilesArgs !== 'function') throw new Error('no file list');
    if (provider.configNamesNetwork(dir)) throw new Error('its configuration names a network path');
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('out of time');
    const list = await versionedList(provider, dir, running, Math.min(LIST_TIMEOUT_MS, left));
    for (const f of list.files) files.push(`${rel}/${f}`);
    for (const r of list.repos) queue.push(`${rel}/${r}`);
  };
  const active = new Set();
  while (queue.length || active.size) {
    while (queue.length && active.size < limits.nestedParallel) {
      const job = one(queue.shift()).catch(() => { count.reposLeftOut++; }).finally(() => active.delete(job));
      active.add(job);
    }
    if (active.size) await Promise.race(active);
  }
}

/**
 * The documentation files below `dir` (project-relative `prefix`). No link is followed, generated folders are skipped, and
 * `budget` bounds the entries of all walks of one update together. A folder that is a repository is not walked: it is handed
 * back in `repos`, for its own version control to list. In a folder the project names (`named`) it is walked like any other,
 * only `.git` itself is never entered. An excluded folder is not entered, so it costs nothing of the budget.
 */
function walk(dir, prefix, limits, budget, excluded, named = false) {
  const files = [];
  const repos = [];
  const count = { cut: false, unreadable: 0 };
  const names = markers();
  const visit = (at, pre, depth) => {
    let entries;
    try { entries = fs.readdirSync(at, { withFileTypes: true }); } catch { count.unreadable++; return; }
    if (!named && depth && entries.some((e) => names.includes(e.name.toLowerCase()))) { repos.push(pre.slice(0, -1)); return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (++budget.seen > limits.maxWalkEntries) { count.cut = true; return; }
      if (isAsarArchive(e.name) || e.isSymbolicLink() || names.includes(e.name.toLowerCase())) continue;
      if (e.isDirectory()) {
        if (isBuildDir(e.name) || excluded.has(pre + e.name)) continue;
        if (depth >= MAX_WALK_DEPTH) { count.cut = true; continue; }
        visit(path.join(at, e.name), `${pre}${e.name}/`, depth + 1);
      } else if (e.isFile() && isDocument(e.name)) files.push(pre + e.name);
    }
  };
  visit(dir, prefix, 0);
  return { files, repos, ...count };
}

/**
 * A named folder as it is on the disk now: `{ rel }` (the disk's own spelling), `{ missing }`, or `{ refused }` when it is
 * reached through a link, leaves the project or is `.git`.
 */
function namedFolder(root, folder) {
  const plain = plainFolder(root, folder);
  if (plain === null) return { missing: true };
  if (!plain) return { refused: true };
  try {
    const real = fs.realpathSync.native(path.join(root, folder));
    const rel = path.relative(root, real);
    if (!rel || !isInside(real, root) || inGitFolder(root, real)) return { refused: true };
    return { rel: rel.split(path.sep).join('/') };
  } catch {
    return { refused: true };
  }
}

/**
 * Throws when something on the way up says "repository" but no provider could read it (a broken link, no right to look):
 * walking would read what it ignores.
 */
function assertNoRepository(root) {
  for (let dir = root; ; dir = path.dirname(dir)) {
    for (const name of markers()) {
      try { fs.lstatSync(path.join(dir, name)); } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
        throw new Error('the repository could not be looked at');
      }
      throw new Error('the repository could not be read');
    }
    if (path.dirname(dir) === dir) return;
  }
}

/**
 * The project-relative paths ('/' separated) of the documentation files. The project's own come first: what version control
 * knows or would add, else a walk, and in both cases what the repositories inside know. Then those of the folders the project
 * names, which `named` maps to their folder. Throws when version control is there at the root and cannot answer: a walk would
 * read what the project ignores. What the user excludes is in none of them.
 */
async function listFiles(root, limits, running, wanted, excluded) {
  const provider = vcs.detect(root);
  if (!provider) assertNoRepository(root);
  const budget = { seen: 0 };
  const list = !provider || typeof provider.listFilesArgs !== 'function'
    ? walk(root, '', limits, budget, excluded)
    : { cut: false, unreadable: 0, ...await versionedList(provider, root, running) };
  const count = { cut: list.cut, unreadable: list.unreadable, reposLeftOut: 0 };
  await readNested(root, list.repos, limits, running, list.files, count, excluded);
  const files = list.files.filter((f) => !excluded.has(f)).sort();

  const { folders, refused } = normalizeFolders(wanted);
  const named = new Map();
  const info = folders.length || refused ? { read: 0, missing: 0, refused, cut: new Set() } : null;
  const own = new Set(files);
  for (const folder of folders) {
    const found = namedFolder(root, folder);
    if (found.missing) { info.missing++; continue; }
    if (found.refused) { info.refused++; continue; }
    if (excluded.has(found.rel)) continue;
    info.read++;
    const inside = walk(path.join(root, found.rel), `${found.rel}/`, limits, budget, excluded, true);
    count.unreadable += inside.unreadable;
    if (inside.cut) count.cut = true;
    if (inside.cut || inside.unreadable) info.cut.add(folder);
    for (const file of inside.files.sort()) {
      if (own.has(file) || excluded.has(file)) continue;
      own.add(file);
      files.push(file);
      named.set(file, folder);
    }
  }
  return { files, named, folders: info, ...count };
}

const gone = (err) => err.code === 'ENOENT' || err.code === 'ENOTDIR';

/**
 * `{ st }` for a listed file that may be read, `{ unreadable: true }` when the disk refuses to say, or null: gone, not a
 * regular file, reached through a link, or outside the root.
 */
function statInside(root, rel, dirs) {
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || isAsarArchive(p))) return null;
  let at = root;
  let st = null;
  for (let i = 0; i < parts.length; i++) {
    at = path.join(at, parts[i]);
    const last = i === parts.length - 1;
    if (!last && dirs.has(at)) { if (!dirs.get(at)) return null; continue; }
    try { st = fs.lstatSync(at); } catch (err) { return gone(err) ? null : { unreadable: true }; }
    const ok = !st.isSymbolicLink() && (last ? st.isFile() : st.isDirectory());
    if (!last) dirs.set(at, ok);
    if (!ok) return null;
  }
  return isInside(at, root) ? { st } : null;
}

/** The bytes of the file that was checked: opened once, compared with the check, read from that handle. Throws otherwise. */
function readChecked(file, st) {
  const fd = fs.openSync(file, 'r');
  try {
    const now = fs.fstatSync(fd);
    const other = (a, b) => !!a && !!b && a !== b;
    if (!now.isFile() || now.size !== st.size || now.mtimeMs !== st.mtimeMs || other(now.ino, st.ino) || other(now.dev, st.dev)) {
      throw new Error('the file changed');
    }
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, read);
      if (!n) break;
      read += n;
    }
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

// --- the index ----------------------------------------------------------------------------------------

/** A string of its own: a cut from a text keeps the whole text in memory. */
const detached = (s) => Buffer.from(s).toString();

/** `alive` is called about once a second while files are read, so who waits can tell a long first read from a hanging one. */
function createIndex(projectRoot, overrides, alive = () => {}) {
  const base = { ...LIMITS, ...(overrides || {}) };
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  db.exec("create virtual table s using fts5(title, body, file unindexed, line unindexed, tokenize='porter unicode61 remove_diacritics 2')");
  const insert = db.prepare('insert into s (title, body, file, line) values (?, ?, ?, ?)');
  const remove = db.prepare('delete from s where rowid = ?');
  const find = db.prepare("select file, line, snippet(s, 1, '', '', ' … ', 40) as cut from s where s match ? order by bm25(s, 6, 1), file, line limit ?");
  const running = new Set();
  // rel -> { stamp, bytes, raw, sections: { line, title }[], cut, max, rows: rowid[] }. `raw` is the file's bytes, outside the
  // JavaScript heap: as strings, texts with one character past Latin-1 each take twice their size of it.
  const known = new Map();
  let skipped = new Map();   // rel -> why
  let notes = {};
  let excludes = excludedFolders([]);   // as of the last update
  let root = null;

  const drop = (rel) => {
    const entry = known.get(rel);
    if (!entry) return;
    for (const id of entry.rows) remove.run(id);
    known.delete(rel);
  };

  /** Puts a file's sections into the search, at most `max` of them. */
  const put = (rel, entry, max) => {
    for (const id of entry.rows) remove.run(id);
    const { text, sections, cut } = parseSections(entry.raw.toString('utf8'), path.basename(rel), max);
    entry.rows = sections.map((s) => {
      const body = s.level ? text.indexOf('\n', s.from) + 1 : s.from;
      return insert.run(`${s.title} ${rel}`, body > 0 && body < s.to ? text.slice(body, s.to) : '', rel, s.line).lastInsertRowid;
    });
    Object.assign(entry, { sections: sections.map((s) => ({ line: s.line, title: detached(s.title) })), cut, max });
  };

  const update = db.transaction((listed, limits) => {
    const dirs = new Map();
    const present = new Set();
    const nowSkipped = new Map();
    const count = { tooLarge: 0, overTotal: 0, overFiles: 0, unreadable: listed.unreadable, reposLeftOut: listed.reposLeftOut, sectionsCut: false, listCut: listed.cut };
    const folderOf = (rel) => listed.named.get(rel);
    const cutIn = (rel) => { if (folderOf(rel) !== undefined) listed.folders.cut.add(folderOf(rel)); };
    let namedFiles = 0;
    let bytes = 0;
    let used = 0;
    let told = 0;   // at once: listing the files may have used most of the time limit
    for (const rel of listed.files) {
      if (Date.now() - told >= ALIVE_MS) { told = Date.now(); alive(); }
      const skip = (why) => { count[why]++; nowSkipped.set(rel, why); cutIn(rel); };
      const found = statInside(root, rel, dirs);
      if (!found) continue;
      if (found.unreadable) { skip('unreadable'); continue; }
      const st = found.st;
      if (present.size >= limits.maxFiles) { skip('overFiles'); continue; }
      if (st.size > limits.maxFileBytes) { skip('tooLarge'); continue; }
      if (bytes + st.size > limits.maxTotalBytes) { skip('overTotal'); continue; }
      const stamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      const max = Math.max(0, Math.min(limits.maxFileSections, limits.maxSections - used));
      let entry = known.get(rel);
      if (!entry || entry.stamp !== stamp) {
        let raw;
        try { raw = readChecked(path.join(root, rel), st); } catch (err) {
          if (!gone(err)) skip('unreadable');
          continue;
        }
        drop(rel);
        entry = { stamp, bytes: st.size, rows: [], raw };
        put(rel, entry, max);
        known.set(rel, entry);
      } else if ((entry.cut && max > entry.max) || entry.sections.length > max) put(rel, entry, max);
      present.add(rel);
      bytes += entry.bytes;
      used += entry.sections.length;
      if (entry.cut) { count.sectionsCut = true; cutIn(rel); }
      if (folderOf(rel) !== undefined) namedFiles++;
    }
    for (const rel of [...known.keys()]) if (!present.has(rel)) drop(rel);
    skipped = nowSkipped;
    const f = listed.folders;
    notes = f ? { ...count, folders: { read: f.read, files: namedFiles, missing: f.missing, refused: f.refused, cut: f.cut.size } } : count;
    excludes = listed.excluded;
    if (excludes.hits()) notes = { ...notes, excluded: excludes.hits() };
  });

  let closed = false;
  const sync = async ({ folders, exclude, limits: set }) => {
    if (closed) throw new Error('closed');
    // Its links are resolved by the caller already; this settles the spelling, and fails when the folder is gone.
    root = root || fs.realpathSync.native(projectRoot);
    if (!fs.statSync(root).isDirectory()) throw new Error('no project folder');
    const limits = set ? { ...base, ...docsIndexLimits(set) } : base;
    const excluded = excludedFolders(exclude);
    const listed = { ...await listFiles(root, limits, running, folders, excluded), excluded };
    if (closed) throw new Error('closed');
    try { update(listed, limits); } catch (err) {
      // The transaction is undone, the map beside it is not: start the next update from nothing.
      db.exec('delete from s');
      known.clear();
      throw err;
    }
  };

  // One update runs at a time. Requests that wait for one and were sent with the same settings share it.
  let tail = Promise.resolve();
  const waiting = new Map();   // the settings -> the update not yet started
  const fresh = (wanted) => {
    const key = JSON.stringify(wanted);
    let update = waiting.get(key);
    if (!update) {
      update = tail.then(() => { waiting.delete(key); return sync(wanted); });
      waiting.set(key, update);
      // The next update starts a turn later, so those who waited for this one read its index first.
      tail = update.catch(() => {}).then(() => new Promise((resolve) => setImmediate(resolve)));
    }
    return update;
  };

  /** A requested path to the listed one. Windows names a file without regard to case. */
  const resolve = (file) => {
    if (known.has(file) || skipped.has(file)) return file;
    if (process.platform !== 'win32') return null;
    const want = file.toLowerCase();
    return [...known.keys(), ...skipped.keys()].find((k) => k.toLowerCase() === want) || null;
  };
  // The sections bound is the search's: a file read or outlined is parsed with the per-file bound alone.
  const fileOf = (file) => {
    const rel = resolve(file);
    if (rel === null) return { error: { ok: false, code: excludes.has(file) ? 'left-out-excluded' : 'not-found' } };
    if (skipped.has(rel)) return { error: { ok: false, code: `left-out-${skipped.get(rel)}` } };
    return { rel, parsed: parseSections(known.get(rel).raw.toString('utf8'), path.basename(rel), base.maxFileSections) };
  };
  const ops = {
    // For the project's settings page: how much the search covers. Numbers only.
    status() {
      return { ok: true, files: known.size };
    },
    search({ query }) {
      const { match, cut } = matchQuery(query);
      const hits = (match ? find.all(match, MAX_HITS) : []).map((r) => {
        const s = known.get(r.file).sections.find((x) => x.line === r.line);
        return { file: r.file, line: r.line, title: s.title, excerpt: clip(String(r.cut || '').replace(/\s+/g, ' ').trim(), MAX_EXCERPT_CHARS) };
      });
      return { ok: true, files: known.size, hits, queryCut: cut };
    },
    section({ file, line }) {
      const { error, rel, parsed } = fileOf(file);
      if (error) return error;
      const s = parsed.sections.find((x) => line >= x.line && line <= x.end);
      if (!s) return { ok: false, code: 'no-section' };
      const text = parsed.text.slice(s.from, s.to).trimEnd();
      return { ok: true, file: rel, line: s.line, end: s.end, title: s.title, text: text.slice(0, base.maxAnswerChars), cut: text.length > base.maxAnswerChars };
    },
    outline({ file }) {
      const { error, rel, parsed } = fileOf(file);
      if (error) return error;
      const headings = [];
      let chars = 0;
      let cut = parsed.cut;
      for (const s of parsed.sections) {
        if (!s.level) continue;
        chars += s.title.length + 16;
        if (chars > base.maxAnswerChars) { cut = true; break; }
        headings.push({ line: s.line, level: s.level, title: s.title });
      }
      return { ok: true, file: rel, lines: parsed.lineCount, headings, cut, empty: !parsed.text.trim() };
    },
  };

  return {
    async handle(op, args, folders, { exclude, limits } = {}) {
      if (!Object.prototype.hasOwnProperty.call(ops, op)) throw new Error('unknown request');
      await fresh({ folders: folders || [], exclude: exclude || [], limits: limits || null });
      return { ...ops[op](args || {}), notes };
    },
    close() {
      closed = true;
      for (const child of running) child.kill();
      running.clear();
      db.close();
    },
  };
}

if (!isMainThread && parentPort && workerData && typeof workerData.docsRoot === 'string') {
  let index = null;
  let ended = false;
  const answer = async (m) => {
    if (ended) return;
    try {
      index = index || createIndex(workerData.docsRoot, workerData.limits, () => parentPort.postMessage({ alive: true }));
      const result = await index.handle(m.op, m.args, m.folders, { exclude: m.exclude, limits: m.limits });
      if (!ended) parentPort.postMessage({ id: m.id, result });
    } catch {
      // A raw message may carry a path, so none is passed on.
      if (!ended) parentPort.postMessage({ id: m.id, failed: true });
    }
  };
  parentPort.on('message', (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.end) {
      ended = true;
      try { if (index) index.close(); } catch { /* already closed */ }
      parentPort.close();
      return;
    }
    answer(m);
  });
}

module.exports = { parseSections, matchQuery, createIndex, LIMITS };
