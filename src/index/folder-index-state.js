const fs = require('fs');
const path = require('path');

// Walk one level of `dir`, folding the mtime of every `.jsonl` at this level and,
// recursively, in any subdirectory into `acc.max`. Subagent transcripts live one or two
// levels below the project folder (<folder>/<uuid>/subagents/*.jsonl, or directly under
// <folder>/<uuid>/ in the legacy layout), and appending to one of them updates the nested
// file's mtime but NOT the project folder's own mtime — so a subagent-only burst would be
// invisible to a top-level-only scan and the reconcile change-gate would never trip for it
// (#199 step 2). The tree is shallow and controlled by the CLI's layout, so a full recurse
// over the .jsonl files is bounded and stat-only.
//
// A directory or file that could not be read does not stop the walk, but it is REMEMBERED in `acc.complete`
// (#879): the maximum then may be lower than the truth, and a caller that treats the number as "current"
// must be able to tell.
function maxJsonlMtime(dir, acc) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    acc.complete = false;
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile()) {
      if (!entry.name.endsWith('.jsonl')) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs > acc.max) acc.max = stat.mtimeMs;
        acc.size += stat.size;
        acc.transcripts++;
      } catch { acc.complete = false; }
    } else if (entry.isDirectory()) {
      maxJsonlMtime(full, acc);
    }
  }
}

// { mtimeMs, size, complete, transcripts }: the folder's index mtime, the total size of its transcripts, whether every directory and transcript
// under it could be read, and how many transcripts were (for the log). `complete: false` means the number may be too low (a failed stat on a nested `.jsonl`, an
// unreadable subdirectory, or the folder itself gone): do not call the folder "current" on it. The size is null then:
// what is missing in it would look like a change.
function getFolderIndexState(folderPath) {
  const acc = { max: 0, size: 0, complete: true, transcripts: 0 };
  try {
    acc.max = fs.statSync(folderPath).mtimeMs;
  } catch {
    return { mtimeMs: 0, size: null, complete: false, transcripts: 0 };
  }

  // Session files are appended in place, which updates the file mtime but often leaves the
  // containing directory mtime unchanged. Take MAX(dir mtime, every .jsonl mtime), including
  // the subagent transcripts nested below the folder (#199 step 2).
  maxJsonlMtime(folderPath, acc);

  return { mtimeMs: acc.max, size: acc.complete ? acc.size : null, complete: acc.complete, transcripts: acc.transcripts };
}

/**
 * Is the folder still what its stamp was taken from? Nothing in it is newer, and its transcripts have the same total size: two writes
 * can carry one time (#969), and then only the size tells that a file has grown (#984). A stamp without a size is from before the
 * column, or of a walk that was not complete; the time decides alone then.
 *
 * `stamp` is the row of `cache_meta`, `{ indexMtimeMs, indexSize }`. Whether the walk was complete is the caller's question.
 */
function matchesStamp(stamp, state) {
  if (state.mtimeMs > (stamp.indexMtimeMs || 0)) return false;
  return stamp.indexSize == null || state.size == null || stamp.indexSize === state.size;
}

// The stamp's one consumer pair: the reconcile gate (index-worker.js) compares it, and whoever READS a
// folder writes it. The cold scan no longer compares it for a folder with rows (#881): it hands such a folder
// to the reconcile and writes no stamp for a folder it skipped, so a stamp always means "the files were read
// as of this". It still compares it for a stamped REMOVED or PATHLESS folder (#879), which hold no rows.
function getFolderIndexMtimeMs(folderPath) {
  return getFolderIndexState(folderPath).mtimeMs;
}

module.exports = { getFolderIndexMtimeMs, getFolderIndexState, matchesStamp };
