// Whose name a session carries (#961): the one given in the app, or the title its CLI wrote into the transcript. Pure and outside the
// store, so a test reaches the rule without opening a database.
//
// THE LAST ONE TO REACH THE APP WINS. A transcript repeats its title on every read, so a title only counts as given when it is not the one
// that was read last (`session_meta.cliTitle`). A title has no time of its own, so three cases cannot be told apart: a CLI that sets the very
// same title again (the app's name stays), a title given before a rename in the app but read after it (the title wins), and a file that goes
// back to an earlier title (that title wins).
'use strict';

// `cliTitle` of a session that had a name before the column existed: nobody knows whether that name is the CLI's. It is kept, and the
// next title that is read is only noted, also when it is a new one. NULL is different: no title was ever read, so the first one counts.
const UNKNOWN = '';

/**
 * What a read of the transcript does to the stored name. `meta` is the `session_meta` row or null, `title` the title in the transcript.
 * Answers `{ name, cliTitle }` to store, or null when nothing changes.
 */
function nameAfterRead(meta, title) {
  const name = (meta && meta.name) || null;
  const seen = meta && typeof meta.cliTitle === 'string' ? meta.cliTitle : null;
  if (!title) return seen === UNKNOWN ? { name, cliTitle: null } : null;
  if (seen === title && name) return null;
  return { name: seen === UNKNOWN && name ? name : title, cliTitle: title };
}

/** The name after a rename in the app: without one of its own a session goes back to the title its CLI gave it. */
const nameAfterRename = (meta, typed) => typed || (meta && meta.cliTitle) || null;

module.exports = { nameAfterRead, nameAfterRename, UNKNOWN };
