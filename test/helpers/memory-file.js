'use strict';
// One file that exists in memory only, for a test that reads the same transcript at thousands of lengths.
//
// The change-event suites cut a transcript at every byte and read it incrementally each time. With a real file that was two
// writes per byte: 8 to 11 s alone, and past the runner's 120 s limit for a file on a busy machine. The parsers read through
// `fs`, so the calls they make are answered here for ONE path and passed on for every other. The code under test is the same.
//
// The path must not exist on disk: a call this helper does not know then fails with ENOENT instead of reading something else.
const fs = require('node:fs');

/** Runs `fn(set)` while `file` reads as whatever `set(bytes)` was given last. Synchronous, and always restores `fs`. */
function withMemoryFile(file, fn) {
  if (fs.existsSync(file)) throw new Error('withMemoryFile: the path exists on disk');
  const real = { statSync: fs.statSync, openSync: fs.openSync, fstatSync: fs.fstatSync, readSync: fs.readSync, closeSync: fs.closeSync, readFileSync: fs.readFileSync };
  let bytes = Buffer.alloc(0);
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const open = new Set();
  let nextFd = -1000;   // no real descriptor is negative
  const stat = () => {
    const at = new Date(clock);
    return { size: bytes.length, mtime: at, mtimeMs: clock, ctime: at, ctimeMs: clock, birthtime: at, birthtimeMs: clock, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
  };
  const held = (fd) => { if (!open.has(fd)) throw Object.assign(new Error('EBADF: bad file descriptor'), { code: 'EBADF' }); };
  fs.statSync = (p, ...rest) => (p === file ? stat() : real.statSync(p, ...rest));
  fs.openSync = (p, ...rest) => {
    if (p !== file) return real.openSync(p, ...rest);
    open.add(--nextFd);
    return nextFd;
  };
  fs.fstatSync = (fd, ...rest) => { if (fd >= 0) return real.fstatSync(fd, ...rest); held(fd); return stat(); };
  fs.readSync = (fd, target, offset, length, position) => {
    if (fd >= 0) return real.readSync(fd, target, offset, length, position);
    held(fd);
    return bytes.copy(target, offset, position, Math.min(bytes.length, position + length));
  };
  fs.closeSync = (fd) => { if (fd >= 0) return real.closeSync(fd); held(fd); open.delete(fd); return undefined; };
  fs.readFileSync = (p, options) => {
    if (p !== file) return real.readFileSync(p, options);
    const encoding = typeof options === 'string' ? options : options && options.encoding;
    return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
  };
  try {
    const answer = fn((next) => { bytes = Buffer.from(next); clock += 1000; });
    if (open.size) throw new Error('withMemoryFile: a descriptor was left open');
    return answer;
  } finally { Object.assign(fs, real); }
}

module.exports = { withMemoryFile };
