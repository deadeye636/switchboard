'use strict';

/**
 * Is this file still what `row` was read from? Its time and its size, because two writes can carry the same time: one within the same
 * millisecond (the row keeps no more than that), or any two on a file system with coarse times (exFAT, a network share). With the time
 * alone the second write stays out of the index until the file changes again (#969).
 *
 * `stat` is taken before the file is read, so a file that grows meanwhile looks changed the next time, never unchanged. A row without a
 * size is from before the column; then the time decides alone.
 */
function sameFile(row, stat) {
  if (row.modified !== stat.mtime.toISOString()) return false;
  return row.fileSize == null || row.fileSize === stat.size;
}

module.exports = { sameFile };
