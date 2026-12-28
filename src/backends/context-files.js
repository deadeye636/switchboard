'use strict';
// backends/context-files.js — the format-free half of the `contextFiles` hook (#964, spec 57): read instruction files without
// following a project's text to someone else's machine, take frontmatter apart, walk a folder. What a CLI loads, when, and up
// to which size is its own folder's answer (`claude/context-files.js`, `codex/context-files.js`); nothing here names a CLI or a limit.
//
// The hook is `contextFiles({ projectPath, model })`, async, and answers `{ files, broken, notes }` or null to decline:
//   files   `{ path, name, scope: 'global'|'project', kind, load: 'always'|'on-demand'|'listing', text, always, onDemand, flags }`
//             text      the file as read, for the checks that look inside it
//             always    characters that reach the model at every start (for a listing: the name and description)
//             onDemand  characters that reach it when the file is used
//             flags     `{ level: 'limit'|'depends'|'advice', text }`: over a limit, over it with some models only, a recommendation
//   broken  `{ path, line, target }`: a reference in the CLI's own grammar that leads nowhere (an import)
//   notes   sentences about what the answer leaves out

const fs = require('fs');
const path = require('path');

const yaml = require('js-yaml');
const { isBuildDir, isAsarArchive } = require('../app/build-dirs');
const { isForeignNetworkPath } = require('../app/network-path');

const MAX_BYTES = 4 * 1024 * 1024; // a larger file is left out and counted in `skipped`
const MAX_DIRS = 8000;             // folders one walk opens
const MAX_FILES = 60000;           // files one walk looks at
const MAX_LINKS = 8;               // links one path may lead through

/**
 * The filesystem as one measurement sees it. The paths come from files the user did not write (a cloned repository names an
 * import, a link, a symbolic link), and touching a network path can hand the user's login to its host (`network-path.js`). So
 * every path is checked first, and every link on the way is read before it is followed: a path on a share that is not one of `known`'s
 * is never touched. `skippedNotes` says how many files were left out.
 */
function createReader(known) {
  const homes = known.filter(Boolean);
  const links = new Map(); // a folder or file -> what its link says, or null; asked once per measurement
  const skipped = { network: new Set(), size: new Set(), text: new Set() };

  const linkOf = (p) => {
    if (!links.has(p)) {
      links.set(p, fs.promises.lstat(p).then((st) => (st.isSymbolicLink() ? fs.promises.readlink(p) : null)).catch(() => null));
    }
    return links.get(p);
  };

  /**
   * Where `p` really is, or null when it may not be touched. Walks it from its root and goes on from a link's own target, so
   * neither a link in the middle nor one that is relative to another link's target gets past the check.
   */
  async function settle(p, hops = { left: MAX_LINKS }) {
    if (isForeignNetworkPath(p, homes)) return null;
    const full = path.resolve(p);
    if (isForeignNetworkPath(full, homes)) return null;
    let at = path.parse(full).root;
    for (const part of full.slice(at.length).split(/[\\/]+/).filter(Boolean)) {
      if (isAsarArchive(part)) return null; // one stat and Electron keeps it open (build-dirs.js)
      at = path.join(at, part);
      const link = await linkOf(at);
      if (link == null) continue;
      if (hops.left-- <= 0) return null;
      at = await settle(path.resolve(path.dirname(at), link), hops);
      if (at == null) return null;
    }
    return at;
  }
  const mayTouch = async (p) => (await settle(p)) != null;

  /** `{ text }`, `{ missing: true }`, or `{ skipped: 'network'|'size'|'text' }`. A BOM is dropped. */
  async function read(file) {
    const leave = (why) => { skipped[why].add(file); return { skipped: why }; };
    if (!(await mayTouch(file))) return leave('network');
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile()) return { missing: true };
      if (st.size > MAX_BYTES) return leave('size');
      const buf = await fs.promises.readFile(file);
      if (buf.includes(0)) return leave('text');
      return { text: buf.toString('utf8').replace(/^\uFEFF/, '') };
    } catch { return { missing: true }; }
  }

  /** Is something there? A path that may not be touched counts as there: nothing is claimed about it. */
  async function exists(p) {
    if (!(await mayTouch(p))) return true;
    try { await fs.promises.stat(p); return true; } catch { return false; }
  }

  /**
   * Every file under `dir` that `wants(name, fullPath)` accepts, build and dependency folders left out; `skipDir(name, fullPath)`
   * leaves out more, and with `keepTop` a folder directly in `dir` may be named like one of them (a skill called `build`).
   * Links are followed only with `followLinks`, each real folder once. `{ files, truncated }`.
   */
  async function walk(dir, wants, { skipDir = null, followLinks = false, keepTop = false, maxDirs = MAX_DIRS, maxFiles = MAX_FILES } = {}) {
    const files = [];
    if (!(await mayTouch(dir))) return { files, truncated: false };
    const queue = [dir];
    const been = new Set();
    let opened = 0;
    let looked = 0;
    while (queue.length) {
      const current = queue.shift();
      if (followLinks) {
        let real = current;
        try { real = await fs.promises.realpath(current); } catch { continue; }
        if (been.has(real)) continue;
        been.add(real);
      }
      if (opened >= maxDirs) return { files, truncated: true };
      opened += 1;
      let entries = [];
      try { entries = await fs.promises.readdir(current, { withFileTypes: true }); } catch { continue; }
      for (const ent of entries) {
        const p = path.join(current, ent.name);
        let isDir = ent.isDirectory();
        let isFile = ent.isFile();
        if (ent.isSymbolicLink() && followLinks && await mayTouch(p)) {
          try { const st = await fs.promises.stat(p); isDir = st.isDirectory(); isFile = st.isFile(); } catch { continue; }
        }
        if (isDir) {
          const left = isBuildDir(ent.name) && !(keepTop && current === dir && ent.name !== 'node_modules');
          if (!left && !(skipDir && skipDir(ent.name, p))) queue.push(p);
        } else if (isFile) {
          if (++looked > maxFiles) return { files, truncated: true };
          if (wants(ent.name, p)) files.push(p);
        }
      }
    }
    return { files, truncated: false };
  }

  /** The folder at or above `dir` that holds `.git`, or null. */
  async function repoRootOf(dir) {
    for (let at = dir; ; at = path.dirname(at)) {
      const mark = path.join(at, '.git');
      if (!(await mayTouch(mark))) return null;
      try { await fs.promises.stat(mark); return at; } catch { /* one up */ }
      if (path.dirname(at) === at) return null;
    }
  }

  /** What was left out, as sentences for `notes`. */
  function skippedNotes() {
    const n = (count, why) => (count ? [`${count === 1 ? 'One file was' : `${count} files were`} left out: ${why}.`] : []);
    return [...n(skipped.network.size, 'on a network share, or behind a link that could not be followed'), ...n(skipped.size.size, 'over 4 MB'), ...n(skipped.text.size, 'not text')];
  }

  return { read, exists, mayTouch, walk, repoRootOf, skippedNotes };
}

/** `{ fields, body, line }`; `line` is how many lines the block takes. Without one, or with one that does not parse, `fields` is `{}`. */
function splitFrontmatter(text) {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { fields: {}, body: text };
  let fields = null;
  try { fields = yaml.load(m[1]); } catch { fields = null; }
  return { fields: fields && typeof fields === 'object' && !Array.isArray(fields) ? fields : {}, body: text.slice(m[0].length) };
}

function lineCount(text) {
  if (!text) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/** A markdown text line by line: `{ line, n, code }`, `code` for a fenced block and its fences. A fence closes on one at least as long. */
function linesOf(text) {
  let fence = null;
  return text.split(/\r?\n/).map((line, i) => {
    const m = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (m && !fence) { fence = m[1]; return { line, n: i + 1, code: true }; }
    if (m && m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) { fence = null; return { line, n: i + 1, code: true }; }
    return { line, n: i + 1, code: !!fence };
  });
}

/** Every folder from `top` down to `dir`, both included. */
function foldersBetween(top, dir) {
  const out = [dir];
  for (let at = dir; at !== top && path.dirname(at) !== at;) { at = path.dirname(at); out.unshift(at); }
  return out;
}

module.exports = { createReader, splitFrontmatter, lineCount, linesOf, foldersBetween };
