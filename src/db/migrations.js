// The migrations — ONE ordered array, in ONE file, append-only (#217 step 3).
//
// READ THIS BEFORE TOUCHING THE ARRAY.
//
// `migrations.length` IS the schema version. It is read from the user's database, the entries from that
// index onward are run, and the new length is written back. So the array's LENGTH and the ORDER of its
// entries are data, not code layout:
//
//   - Append to the END. Never insert, never reorder, never delete an entry -- each would silently
//     re-number every migration after it, and an existing database would then skip or re-run steps
//     according to a version that no longer means what it meant when it was written.
//   - Never split this array across files, and never build it from pieces. One array, one place. A
//     concatenation is a re-numbering waiting for someone to change an import order.
//   - A retired migration becomes a no-op `() => {}` in place (see v1). It does not get removed.
//
// Getting this wrong is not a failing test: it is a corrupted database on someone's machine, discovered
// the next time the installed app starts.
//
// Migrations run AFTER schema.js has created the tables, and they must tolerate running against a
// database that already has the change -- hence the try/catch around each ALTER. They also run on a FRESH
// database, where schema.js has just created the final shape: a migration that assumes an old shape must
// still not throw.
//
// THE THREE REQUIRES BELOW ARE USED BY THE MIGRATIONS, NOT BY THE RUNNER. The #167 register seed reads
// Claude's store off disk to decide which projects to register. They were free identifiers in old db.js's
// single file scope, and extracting this file severed them — with no error anywhere, because a migration's
// own try/catch eats the ReferenceError and the runner then stamps the new version regardless. The seed
// registered NOTHING and could never run again: silent, permanent data loss on upgrade. Do not remove them
// because "nothing at the top level uses them" — grep the array.
'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');

let searchFtsRecreated = false;
const migrations = [
  // v1: (superseded by v2)
  () => {},
  // v2: Clear session cache to re-index with corrected worktree paths
  (db) => {
    try { db.exec('DELETE FROM session_cache'); } catch {}
    try { db.exec('DELETE FROM cache_meta'); } catch {}
    try { db.exec('DELETE FROM search_map'); } catch {}
    try { db.exec('DROP TABLE IF EXISTS search_fts'); } catch {}
    searchFtsRecreated = true;
  },
  // v3: Add aiTitle column for AI-generated session titles. Clear cache so a
  // re-index repopulates the column. Also clear session_meta.name entries that
  // were clobbered by AI titles in v0.0.29 (when ai-title was written into the
  // user-name column). We cannot tell with certainty which names came from an
  // AI title vs a manual rename, but the safe heuristic is: drop names whose
  // value matches the JSONL aiTitle on next index. That post-index cleanup is
  // not done here — instead we accept that any pre-fix AI-title pollution
  // remains until the user renames manually, and only future indexes are clean.
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN aiTitle TEXT'); } catch {}
    try { db.exec('DELETE FROM session_cache'); } catch {}
    try { db.exec('DELETE FROM cache_meta'); } catch {}
  },
  // v4: Add session health metrics derived from JSONL usage/timestamp data.
  (db) => {
    const columns = [
      'ALTER TABLE session_cache ADD COLUMN userMessageCount INTEGER DEFAULT 0',
      'ALTER TABLE session_cache ADD COLUMN inputTokens INTEGER DEFAULT 0',
      'ALTER TABLE session_cache ADD COLUMN outputTokens INTEGER DEFAULT 0',
      'ALTER TABLE session_cache ADD COLUMN cacheCreationTokens INTEGER DEFAULT 0',
      'ALTER TABLE session_cache ADD COLUMN cacheReadTokens INTEGER DEFAULT 0',
      'ALTER TABLE session_cache ADD COLUMN largestUserPromptWords INTEGER DEFAULT 0',
      'ALTER TABLE session_cache ADD COLUMN startedAt TEXT',
      'ALTER TABLE session_cache ADD COLUMN lastEntryAt TEXT',
      'ALTER TABLE session_cache ADD COLUMN activeMinutes INTEGER DEFAULT 0',
    ];
    for (const sql of columns) {
      try { db.exec(sql); } catch {}
    }
    try { db.exec('DELETE FROM session_cache'); } catch {}
    try { db.exec('DELETE FROM cache_meta'); } catch {}
    try { db.exec('DELETE FROM search_map'); } catch {}
    try { db.exec('DELETE FROM search_fts'); } catch {}
  },
  // v6: Convert search_fts from a plain fts5 table (which stores a full copy of
  // title+body, inflating the DB ~14x) to an external-content fts5 table backed
  // by search_content (which stores a single, truncated copy). This drops the DB
  // from ~190 MB to ~35-40 MB for a typical 13 MB raw-text corpus.
  //
  // snippet() continues to work unchanged: fts5 reads the columns from
  // search_content on demand instead of its own shadow tables. The body stored
  // in search_content is truncated to FTS_BODY_MAX_CHARS (32 KB) so the content
  // table itself stays small.
  //
  // searchFtsRecreated = true tells main.js to trigger a full repopulate via
  // populateCacheViaWorker(), which will re-insert all rows with the new schema.
  //
  // VACUUM: the DROP TABLE calls above free ~152 MB of pages (the old plain
  // search_fts shadow tables) but SQLite only adds them to the freelist — the
  // file stays at its old size. Without VACUUM the user sees "stopped growing"
  // rather than "actually shrank". A one-time VACUUM here reclaims that space
  // immediately: empirically 225 MB → 37.9 MB in ~0.5 s on a 236 MB real DB.
  // VACUUM cannot run inside a SQLite transaction. The migrations loop (in
  // runMigrations, below) is NOT wrapped in a transaction, so calling db.exec('VACUUM') here
  // is legal and runs atomically against the now-empty freelist pages.
  (db) => {
    try { db.exec('DROP TABLE IF EXISTS search_fts'); } catch {}
    try { db.exec('DROP TABLE IF EXISTS search_content'); } catch {}
    try { db.exec('DELETE FROM search_map'); } catch {}
    try { db.exec('VACUUM'); } catch {}
    searchFtsRecreated = true;
  },
  // v7: Add subagent columns (appended after HaydnG's metrics+FTS migrations).
  // Subagent transcripts live under
  // <folder>/<parentSessionId>/subagents/agent-<agentId>.jsonl alongside a
  // .meta.json sidecar holding { agentType, description }. We surface them as
  // first-class rows in session_cache, keyed by sessionId = "sub:<parent>:<agentId>".
  // Clear cache so subagent rows get picked up on first re-index.
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN parentSessionId TEXT'); } catch {}
    try { db.exec('ALTER TABLE session_cache ADD COLUMN agentId TEXT'); } catch {}
    try { db.exec('ALTER TABLE session_cache ADD COLUMN subagentType TEXT'); } catch {}
    try { db.exec('ALTER TABLE session_cache ADD COLUMN description TEXT'); } catch {}
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_session_cache_parent ON session_cache(parentSessionId)'); } catch {}
    try { db.exec('DELETE FROM session_cache'); } catch {}
    try { db.exec('DELETE FROM cache_meta'); } catch {}
  },
  // v8: per-(session,date,model) metrics for the stats screen (tokens, tool calls,
  // messages bucketed by message timestamp). Appended after HaydnG's subagent
  // migration. Populated on next cold-start rebuild (the scan worker re-reads
  // every JSONL), so no separate backfill is needed.
  (db) => {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS session_metrics (
        sessionId TEXT NOT NULL,
        date TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        messageCount INTEGER DEFAULT 0,
        toolCallCount INTEGER DEFAULT 0,
        inputTokens INTEGER DEFAULT 0,
        outputTokens INTEGER DEFAULT 0,
        cacheReadTokens INTEGER DEFAULT 0,
        cacheCreationTokens INTEGER DEFAULT 0,
        PRIMARY KEY (sessionId, date, model)
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_session_metrics_date ON session_metrics(date)');
    } catch {}
  },
  // #138: tags become entities. Until now a tag was only a by-product of an
  // assignment — its name and colour lived on the project_tags / session_tags row,
  // so it could not exist unassigned, could not be renamed, and its colour had to
  // be written across every row that happened to use it.
  //
  // `kind` is part of the key: project tags and session tags are separate
  // vocabularies, so the same name may exist in both with different colours.
  //
  // Seeded from whatever is already assigned; the first colour seen for a name
  // wins, which is exactly the rule the sidebar chips used to apply at read time.
  // The assignment tables keep their `color` column for now — stage 2 stops reading
  // it, and dropping it is left to a later migration so a rollback stays possible.
  (db) => {
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS tag_defs (
        kind     TEXT NOT NULL,
        name     TEXT NOT NULL,
        color    TEXT,
        hidden   INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, name)
      )`);
      db.exec(`
        INSERT OR IGNORE INTO tag_defs (kind, name, color)
        SELECT 'project', tag, MIN(color) FROM project_tags WHERE tag IS NOT NULL GROUP BY tag
      `);
      db.exec(`
        INSERT OR IGNORE INTO tag_defs (kind, name, color)
        SELECT 'session', tag, MIN(color) FROM session_tags WHERE tag IS NOT NULL GROUP BY tag
      `);
    } catch {}
  },
  // #138 follow-up: colour and state now live on tag_defs, so the per-assignment
  // `color` column on project_tags / session_tags is dead weight. Drop it. Runs
  // after the seed migration above, which is the last thing that reads it.
  (db) => {
    try { db.exec('ALTER TABLE project_tags DROP COLUMN color'); } catch {}
    try { db.exec('ALTER TABLE session_tags DROP COLUMN color'); } catch {}
  },
  // v10 (multi-LLM): which backend produced this session. This column is the AUTHORITATIVE
  // backend provenance (00-architecture §5.7) — the scanner sets it by merging the launch-time
  // overlay (session-backends.json) into the row, because an Axis-A profile shares Claude's store
  // and cannot be told apart from a plain Claude session by its files alone. Existing rows are
  // Claude by definition, hence the DEFAULT; no cache clear is needed (the backfill is exact).
  (db) => {
    try { db.exec("ALTER TABLE session_cache ADD COLUMN backendId TEXT DEFAULT 'claude'"); } catch {}
    try { db.exec("UPDATE session_cache SET backendId = 'claude' WHERE backendId IS NULL"); } catch {}
  },
  // v11 (multi-LLM T-4.2): the absolute session file behind a row. Claude rows can RECONSTRUCT their
  // path from folder + sessionId (read-session-file.js resolveJsonlPath), because the folder name IS
  // the encoded project path and the file name IS the session id. A Codex rollout lives in a
  // date-bucketed tree under its own root (sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl) — there is
  // nothing to reconstruct it from. So the scanner stores the path for every non-Claude row and readers
  // prefer it whenever present. Stays NULL for Claude rows (reconstruction keeps working unchanged).
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN filePath TEXT'); } catch {}
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_session_cache_backend ON session_cache(backendId)'); } catch {}
  },
  // v12 (multi-LLM Phase 5 — Hermes, the first NON-FILE backend):
  //
  //  - changeMarker: a file-store row is re-read when its mtime changes. A DB-store session has no
  //    file, and Hermes' schema has no `updated_at`, so its backend synthesises a marker (ended_at +
  //    last message + message count). It cannot ride in `modified`, which is the timestamp the UI
  //    actually shows. Stays NULL for file-backed rows.
  //
  //  - cost: Hermes is the only backend that reports USD. `estimatedCostUsd` is its PRIMARY figure;
  //    `actualCostUsd` is often null and `costStatus` may say 'n/a' — so the two are stored separately
  //    and the UI must label an estimate AS an estimate, never as billing truth.
  //
  //  - lineageParentId: Hermes sessions have a parent (`parent_session_id`). This deliberately does NOT
  //    reuse `parentSessionId`, which this app already uses for Claude SUBAGENT transcripts — putting a
  //    Hermes parent there would make its child sessions render as subagents of it.
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN changeMarker TEXT'); } catch {}
    try { db.exec('ALTER TABLE session_cache ADD COLUMN estimatedCostUsd REAL'); } catch {}
    try { db.exec('ALTER TABLE session_cache ADD COLUMN actualCostUsd REAL'); } catch {}
    try { db.exec('ALTER TABLE session_cache ADD COLUMN costStatus TEXT'); } catch {}
    try { db.exec('ALTER TABLE session_cache ADD COLUMN lineageParentId TEXT'); } catch {}
  },

  // v13 (#148): a handoff records the backend it came from.
  //
  // A handoff is a packet of context, not a Claude artifact — it can be produced by any backend and
  // resumed into any backend. Resuming one starts a NEW session (it is not a continuation), so unlike
  // resuming an existing session it may legitimately change binary: the user picks. Remembering where
  // it came from is what lets that picker default to the obvious answer.
  // NULL = a handoff saved before this existed, i.e. Claude's.
  (db) => {
    try { db.exec('ALTER TABLE project_handoffs ADD COLUMN backendId TEXT'); } catch {}
  },

  // v14 (#159 + #152) — the Stats rework. Three changes that only work together:
  //
  //  - `hour` joins the metrics key, so the day is no longer the finest bucket we have (an activity
  //    grid needs the hour, and a session that spans midnight can finally be split at the right edge).
  //    It changes the PRIMARY KEY, which SQLite cannot ALTER — hence a fresh table.
  //
  //  - cost per bucket. Cost used to live only on the session row, so any cost-over-time chart had to
  //    book a whole session on a single day. Hermes is the only backend that reports USD, and even it
  //    cannot attribute cost per message (its message rows carry no tokens) — it books on the bucket of
  //    its last activity, and the UI says so. `estimated` and `actual` stay SEPARATE and NULLABLE:
  //    "reported nothing" is not "cost 0", and an estimate must never be presentable as a bill.
  //
  //  - `parserVersion` on the session row (#152). This is what makes the other two arrive at all. The
  //    scan skips a session whose change marker is unchanged — and a parser change does not move a file's
  //    mtime, so a schema like this one would land in an empty table and stay there. v8 assumed a
  //    cold-start rebuild would backfill it; there is no cold start once the cache is populated, which is
  //    why the charts have been Claude-only-and-stale for every existing user until they found the manual
  //    Rebuild button. Now: the row records the parser that wrote it, the gate compares it to the parser
  //    that would read it, and a bumped parser re-reads its sessions by itself.
  //
  // DROP rather than migrate the old rows: every parser is bumped in this same change, so every row is
  // about to be rewritten with an hour and a cost anyway. Keeping them would mean carrying rows with a
  // sentinel hour that no chart could honestly place.
  (db) => {
    try {
      db.exec('DROP TABLE IF EXISTS session_metrics');
      db.exec(`CREATE TABLE session_metrics (
        sessionId TEXT NOT NULL,
        date TEXT NOT NULL,
        hour INTEGER NOT NULL DEFAULT -1,
        model TEXT NOT NULL DEFAULT '',
        messageCount INTEGER DEFAULT 0,
        toolCallCount INTEGER DEFAULT 0,
        inputTokens INTEGER DEFAULT 0,
        outputTokens INTEGER DEFAULT 0,
        cacheReadTokens INTEGER DEFAULT 0,
        cacheCreationTokens INTEGER DEFAULT 0,
        estimatedCostUsd REAL,
        actualCostUsd REAL,
        PRIMARY KEY (sessionId, date, hour, model)
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_session_metrics_date ON session_metrics(date)');
      db.exec('ALTER TABLE session_cache ADD COLUMN parserVersion INTEGER');
    } catch {}
  },
  // Seed the project REGISTER from the list that was implicit until now (#167).
  //
  // ONE RULE: the sidebar must show exactly what it showed the day before. The old list was not one list
  // but two, and which one you got depended on the mode:
  //
  //   auto mode   -> everything derivable from the store, minus hiddenProjects
  //   manual mode -> `addedProjects`, and nothing else (it was a SUBTRACTIVE filter over the derivation)
  //
  // So the seed depends on the mode too. Seeding a manual-mode install from the derivation would flood
  // its sidebar with every project it had spent months not showing.
  //
  //   hidden = hiddenProjects, EXCEPT the ones that are only hidden because they went stale — those
  //            already carry autoHidden, and conflating the two is the bug this feature fixes.
  //
  // `registeredAt` is left NULL for a seeded project. It is the recency an EMPTY project sorts by, and
  // stamping it with the migration time would send every session-less project — every empty store folder,
  // every stale cache_meta mapping — to the top of the sidebar as if it were brand new. A project that is
  // put on the list from here on gets a real one; these were already there.
  //
  // No tombstones: nothing has been removed yet under the new meaning of the word.
  (db) => {
    try {
      const seed = db.prepare(
        'INSERT INTO project_meta (projectPath, registered) VALUES (?, 1)'
        + ' ON CONFLICT(projectPath) DO UPDATE SET registered = 1'
      );

      let global = {};
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key = 'global'").get();
        if (row && row.value) global = JSON.parse(row.value) || {};
      } catch { global = {}; }

      const paths = new Set();
      if (global.projectAutoAdd === false && Array.isArray(global.addedProjects)) {
        // Manual mode: the allowlist WAS the list.
        for (const p of global.addedProjects) paths.add(p);
      } else {
        // Auto mode: everything the sidebar could derive — sessions in the cache, plus the store folders
        // that resolve to a path (cache_meta is exactly that mapping). A folder that has since been
        // deleted leaves its cache_meta row behind, and seeding it would resurrect the project as a
        // `missing` row that was not in yesterday's sidebar; so only folders that are still there.
        for (const r of db.prepare('SELECT DISTINCT projectPath FROM session_cache WHERE projectPath IS NOT NULL').all()) {
          paths.add(r.projectPath);
        }
        // Claude's store — the same path main.js derives, spelled out here because db.js is loaded before
        // it and must not depend on it.
        const store = path.join(os.homedir(), '.claude', 'projects');
        for (const r of db.prepare('SELECT folder, projectPath FROM cache_meta WHERE projectPath IS NOT NULL').all()) {
          try {
            if (fs.existsSync(path.join(store, r.folder))) paths.add(r.projectPath);
          } catch { /* unreadable store: leave it out rather than invent a project */ }
        }
        // ...and anything explicitly added by hand, whichever mode it was added in.
        for (const p of global.addedProjects || []) paths.add(p);
      }

      for (const p of paths) seed.run(p);

      // The manual hides. An auto-hidden project stays merely auto-hidden: it is on the list and comes
      // back by itself on activity, which a manual hide must never do.
      const autoHidden = new Set(
        db.prepare('SELECT projectPath FROM project_meta WHERE autoHidden = 1').all().map(r => r.projectPath)
      );
      const hide = db.prepare(
        'INSERT INTO project_meta (projectPath, hidden, registered) VALUES (?, 1, 1)'
        + ' ON CONFLICT(projectPath) DO UPDATE SET hidden = 1'
      );
      for (const p of global.hiddenProjects || []) {
        if (autoHidden.has(p)) continue;
        hide.run(p);
      }
    } catch {}
  },

  // Session lineage kind (#193). `lineageParentId` already carries a session's parent; this records HOW
  // that link was established so the sidebar never presents a guess as fact: 'fork'/'parent' are hard (the
  // backend recorded them), 'clear'/'terminal' are soft (Switchboard inferred them from a re-key — a hook
  // claim for the first, a PTY that ran the session before for the second) and are rendered as a guess.
  // NULL = no lineage. Populated by the scan; the parsers bump their versions in
  // the same change so existing rows re-derive it (a parser change moves no file's mtime).
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN lineageKind TEXT'); } catch {}
  },

  // Index session_cache(projectPath) (#224). `folder`, `slug`, `parentSessionId` and `backendId` all had
  // one; `projectPath` was the one that was missed, so getCachedByProjectPath full-scanned the table --
  // once per project, on every registry build, auto-hide, rename and delete. The numbers behind the trade
  // are in schema.js next to the matching CREATE INDEX.
  (db) => {
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_session_cache_projectPath ON session_cache(projectPath)'); } catch {}
  },

  // Drop `settingsOpenMode` from the global settings blob (#365). Settings used to open either as an
  // overlay inside the main window or as a window of their own; only the window is left, so the key
  // names a choice that no longer exists. Nothing reads it any more, which is exactly why it should
  // not sit there: the next reader of that blob would have to work out whether it still means
  // something, and the honest answer has to be in the data rather than in a comment.
  //
  // Rewrites the row only when the key is actually present — an untouched blob must not be re-encoded
  // for nothing, and a database that never had the setting is left byte-identical.
  (db) => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'global'").get();
      if (!row || !row.value) return;
      const global = JSON.parse(row.value);
      if (!global || typeof global !== 'object' || !('settingsOpenMode' in global)) return;
      delete global.settingsOpenMode;
      db.prepare("UPDATE settings SET value = ? WHERE key = 'global'").run(JSON.stringify(global));
    } catch { /* an unreadable blob is not worth failing a migration over */ }
  },

  // Drop `tabPosition` from the global settings blob (#368). It put the tab strip of the display mode
  // retired in #357 at the top or the bottom; the strip is gone (#367) and the one CSS rule it drove
  // went with it, so the setting was still offered, still saved, and changed nothing on screen.
  //
  // It was kept at the time because a per-pane version would reuse exactly this key. That version is
  // not being built — a setting that silently does nothing is worse than either answer, and the key
  // can be reintroduced with a meaning if it ever is.
  //
  // Same shape as the one above: rewrite only when the key is actually present, so a database that
  // never had it is left byte-identical.
  (db) => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'global'").get();
      if (!row || !row.value) return;
      const global = JSON.parse(row.value);
      if (!global || typeof global !== 'object' || !('tabPosition' in global)) return;
      delete global.tabPosition;
      db.prepare("UPDATE settings SET value = ? WHERE key = 'global'").run(JSON.stringify(global));
    } catch { /* an unreadable blob is not worth failing a migration over */ }
  },

  // Drop `tabOrder` from the global settings blob (#385). It held the order the retired tabs mode drew
  // its strip in; the strip is gone (#367) and every reader went with it, while panes keeps its own
  // arrangement in its layout tree. Third of the same family, after `settingsOpenMode` (#365) and
  // `tabPosition` (#368), and for the same reason: a key nobody reads makes the next reader of this
  // blob work out whether it still means something.
  //
  // Same shape as the two above — rewrite only when the key is there.
  (db) => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'global'").get();
      if (!row || !row.value) return;
      const global = JSON.parse(row.value);
      if (!global || typeof global !== 'object' || !('tabOrder' in global)) return;
      delete global.tabOrder;
      db.prepare("UPDATE settings SET value = ? WHERE key = 'global'").run(JSON.stringify(global));
    } catch { /* an unreadable blob is not worth failing a migration over */ }
  },
  // The session timeline (#396). schema.js creates it for a fresh database; this is the same shape for
  // one that already exists. Nothing is backfilled — the record it replaces lived in renderer memory and
  // is gone by the time this runs.
  (db) => {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS session_timeline (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sessionId TEXT NOT NULL,
          kind TEXT NOT NULL,
          label TEXT NOT NULL,
          detail TEXT,
          at INTEGER NOT NULL
        )
      `);
    } catch {}
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_session_timeline_session_at ON session_timeline(sessionId, at)'); } catch {}
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_session_timeline_at ON session_timeline(at)'); } catch {}
  },
  // Move a stored `sidebarCollapseDefault: 'remember'` to the new `auto` mode, and seed the threshold it
  // now reads (#278).
  //
  // The sidebar has always collapsed a project whose newest session is older than `sessionMaxAgeDays`,
  // whatever the startup mode said — the mode only ever forced everything open or shut. #278 puts that
  // heuristic behind `auto` and gives it a threshold of its own, so `remember` can finally mean what it
  // says. Which leaves the users who chose `remember`: without this they keep the word and lose the
  // behaviour, and an old project that always started folded would start open. That reads as a bug, so
  // they are moved to the mode that still does what they had.
  //
  // The threshold is seeded from THEIR `sessionMaxAgeDays`, not from the new default: a user at 14 days
  // would otherwise upgrade into a 3-day fold, which is the silent change this migration exists to
  // prevent. A stored `0` copies as `0` and collapses nothing, matching the old `> 0` gate.
  //
  // Installs that never stored the mode are not touched here and do not need to be — the renderer's
  // fallback moves from `remember` to `auto` in the same change, and old-default equals new mode.
  (db) => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'global'").get();
      if (!row || !row.value) return;
      const global = JSON.parse(row.value);
      if (!global || typeof global !== 'object' || global.sidebarCollapseDefault !== 'remember') return;
      global.sidebarCollapseDefault = 'auto';
      if (!('sidebarCollapseAgeDays' in global) && Number.isFinite(global.sessionMaxAgeDays) && global.sessionMaxAgeDays >= 0) {
        global.sidebarCollapseAgeDays = global.sessionMaxAgeDays;
      }
      db.prepare("UPDATE settings SET value = ? WHERE key = 'global'").run(JSON.stringify(global));
    } catch { /* an unreadable blob is not worth failing a migration over */ }
  },

  // Where a session was imported FROM (#552). `hermes sessions import` copies a Claude Code or Codex CLI
  // transcript into Hermes' own store, and Switchboard reads those two stores directly as well — so the
  // same work can legitimately appear twice, once under each backend. This column is what lets the row
  // say so; without it the second copy is a duplicate with no explanation.
  //
  // The value is a LABEL a person reads ('Claude Code'), produced inside the backend's own folder. Not a
  // backend id: nothing outside `src/backends/hermes/` should have to know how Hermes spells its import
  // sources. NULL = not imported, which is every session of every other kind.
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN importedFrom TEXT'); } catch {}
  },

  // How full a session's context window is (#620). The token columns above are SUMS, and every turn
  // re-sends the whole cached context, so a sum grows by the window's contents on each turn and says
  // nothing about the fill. These hold the LAST turn instead: the input it sent, the model it ran on, the
  // provider where one backend spans several, the last `/model <spec>` a Claude session typed (the only
  // place `[1m]` appears in its transcript), and the window a CLI reports itself (Codex does).
  //
  // Nothing is backfilled here. The three readers that write these columns bump their parser versions in
  // the same change, and the scan re-reads every session whose recorded version differs.
  (db) => {
    const columns = [
      'ALTER TABLE session_cache ADD COLUMN lastInputTokens INTEGER DEFAULT 0',
      'ALTER TABLE session_cache ADD COLUMN lastModel TEXT',
      'ALTER TABLE session_cache ADD COLUMN lastModelSpec TEXT',
      'ALTER TABLE session_cache ADD COLUMN lastProvider TEXT',
      'ALTER TABLE session_cache ADD COLUMN contextWindowReported INTEGER',
    ];
    for (const sql of columns) {
      try { db.exec(sql); } catch {}
    }
  },

  // How a session was last DRIVEN (#568). Two backends run Pi — one in a terminal, one over its RPC mode —
  // and they share one store, so a row keeps the backend that owns the transcript and records the transport
  // here. `backends.openerFor(row)` turns it into the backend that opens the row. NULL is every session a
  // terminal ran, which is every session before this column existed. Pi's parser bumps its version in the
  // same change, so its rows re-read themselves; nothing is backfilled here.
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN transport TEXT'); } catch {}
  },

  // The user's own order of the saved variables (#676). One order across every scope, 1..n. The backfill
  // numbers the existing rows exactly as the list statements sorted them until now — LOWER(name), then the
  // newest edit first — so nobody's list moves on the update. A row with a NULL sortOrder is sorted after
  // the numbered ones by the list statements; nothing writes one, but a row restored from elsewhere could.
  (db) => {
    try { db.exec('ALTER TABLE saved_variables ADD COLUMN sortOrder INTEGER'); } catch {}
    try {
      db.exec(`
        UPDATE saved_variables SET sortOrder = (
          SELECT r.rn FROM (
            SELECT id, ROW_NUMBER() OVER (ORDER BY LOWER(name), updatedAt DESC) AS rn FROM saved_variables
          ) r WHERE r.id = saved_variables.id
        )
      `);
    } catch {}
  },

  // Which backend the user chose to OPEN a session with (#670): the owner ("Terminal") or a driver of the
  // owner ("GUI"), as a backend id. A USER's decision, so it sits in session_meta beside the name and the
  // star, not in session_cache, which the scanner rewrites. NULL is every session nobody chose for, and
  // those keep today's routing (`backends.openerFor`). Nothing is backfilled.
  (db) => {
    try { db.exec('ALTER TABLE session_meta ADD COLUMN opener TEXT'); } catch {}
  },

  // Whether a compaction came after the last turn's usage record (#698), so `lastInputTokens` is the fill from
  // before it. 1 or 0. A reader that cannot tell writes 0, which is today's reading. Nothing is backfilled:
  // Claude's reader bumps its parser version in the same change, and the scan re-reads its sessions.
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN compactedSinceLastTurn INTEGER DEFAULT 0'); } catch {}
  },

  // Directories that were seen to be a git worktree outside the layout `src/shared/worktree-path.js` spells
  // (#757), and the repository each one's `.git` file named. Remembered because the evidence goes with the
  // folder: once the checkout is deleted, nothing on disk says it was a worktree, and it would be offered
  // as a project to add. A fact the app observed, not a user's decision, so not in project_meta. Nothing
  // is backfilled: a path is probed the first time a sweep sees it.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS worktree_repo (
        worktreePath TEXT PRIMARY KEY,
        repoPath TEXT NOT NULL,
        seenAt INTEGER NOT NULL
      )
    `);
  },

  // A session the APP started for another one (#507 slice 2b, spec 39): `spawnedBy` is the caller's session id,
  // `spawnKind` what it was started for ('review'). An app decision, like `opener`, so it sits in session_meta and
  // not in session_cache, which the scanner rewrites; and neither `parentSessionId` (Claude's subagents) nor
  // `lineageParentId` (continuation), which mean other things. Nothing is backfilled.
  (db) => {
    try { db.exec('ALTER TABLE session_meta ADD COLUMN spawnedBy TEXT'); } catch {}
    try { db.exec('ALTER TABLE session_meta ADD COLUMN spawnKind TEXT'); } catch {}
  },

  // Worktrees the APP created for a task (#805, spec 41 E5): where, of which repository, on which branch and from
  // which commit, and for which task. A row here is what makes a checkout app-owned — the only kind the app ever
  // removes. A decision the app made, so apart from worktree_repo, which holds what a sweep observed. Nothing to
  // backfill: no such worktree exists before this.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_worktree (
        worktreePath TEXT PRIMARY KEY,
        repoPath TEXT NOT NULL,
        branch TEXT NOT NULL,
        baseCommit TEXT NOT NULL,
        taskId TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      )
    `);
  },
  // The turns the app itself sent to an idle session (#827, spec 45), so a conversation read back after a restart can tell
  // them from the user's own. `entry_key` where the backend has a key at send time, `entry_text` where it has none.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS maintenance_turn (
        session_id TEXT NOT NULL,
        entry_key TEXT,
        entry_text TEXT,
        kind TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_maintenance_turn_session ON maintenance_turn (session_id);
    `);
  },
  // Session changes (#870, spec 47 section 3). Five appended entries: three DERIVED tables the scan replaces whole per
  // session, one USER-STATE table, one USER-STATE column. Derived rows go with a folder wipe (backend-scoped) and the source-gone delete; user state is
  // never touched by a folder wipe or a source-gone delete (`src/db/changes-store.js`, `.claude/rules/db.md`).
  //
  // session_change_file: one row per session and file, the scan's per-file aggregate (derived).
  //   edits = successful edits counted, firstPosition / lastPosition = the ordering key of the first / last edit (a byte
  //   offset or a message id, comparable only inside ONE session id, spec 47 D6), lastAt = time of the last edit (ms).
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_change_file (
        sessionId TEXT NOT NULL,
        path TEXT NOT NULL,
        edits INTEGER NOT NULL,
        firstPosition INTEGER,
        lastPosition INTEGER,
        lastAt INTEGER,
        PRIMARY KEY (sessionId, path)
      );
      CREATE INDEX IF NOT EXISTS idx_session_change_file_path ON session_change_file (path);
    `);
  },
  // session_change_event: the session's commits and pushes (derived), insertion order = transcript order.
  //   kind = 'commit' | 'push'; position / at as above. Commit: sha, subject, branch, amend. Push: ok (it succeeded), moved
  //   (a ref moved, also for a partial push), upToDate ("Everything up-to-date"), force, summary (one line).
  //   snapshot = JSON [[path, count], ...], the per-file edit counts at a push's position (D4, capped), NULL when the
  //   parser gave none; snapshotTruncated = the list lost files to the cap.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_change_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sessionId TEXT NOT NULL,
        kind TEXT NOT NULL,
        position INTEGER,
        at INTEGER,
        sha TEXT,
        subject TEXT,
        branch TEXT,
        amend INTEGER NOT NULL DEFAULT 0,
        ok INTEGER NOT NULL DEFAULT 0,
        moved INTEGER NOT NULL DEFAULT 0,
        upToDate INTEGER NOT NULL DEFAULT 0,
        force INTEGER NOT NULL DEFAULT 0,
        summary TEXT,
        snapshot TEXT,
        snapshotTruncated INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_session_change_event_session ON session_change_event (sessionId);
    `);
  },
  // session_change_meta: the one session-level fact the aggregate rows cannot carry (derived): truncated = the parser cut
  // files, commits or pushes at a cap, so the group says so. A row exists for every session the scan reported `changes` for.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_change_meta (
        sessionId TEXT PRIMARY KEY,
        truncated INTEGER NOT NULL DEFAULT 0
      )
    `);
  },
  // session_change_entry: the timeline of a lineage (USER STATE, D1). One chain per lineage: its start (the baseline,
  // E1), every Clear in the app, every `/clear` typed in the CLI. Push entries are NOT stored here: a push is already an
  // event row with its snapshot, and a mirror would be a second copy that goes stale on a rescan.
  //   lineageId = the lineage's root session id; sessionId = the one session the entry belongs to (a position is
  //   comparable only inside it, D6); kind = 'start' | 'clear' | 'cli-clear'; position / at as above; sha = HEAD at that
  //   moment; fromSha / toSha = the commit range a Clear reviewed (V2); fromPosition = the position the review began at;
  //   files = JSON [[path, count], ...] edit counts at that position (D4, the base of "since last review"), filesTruncated
  //   = capped; repoRoot = the repository the shas belong to; how = how a `start` baseline was found.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_change_entry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        lineageId TEXT NOT NULL,
        sessionId TEXT NOT NULL,
        kind TEXT NOT NULL,
        position INTEGER,
        at INTEGER,
        sha TEXT,
        fromSha TEXT,
        toSha TEXT,
        fromPosition INTEGER,
        files TEXT,
        filesTruncated INTEGER NOT NULL DEFAULT 0,
        repoRoot TEXT,
        how TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_change_entry_lineage ON session_change_entry (lineageId);
      CREATE INDEX IF NOT EXISTS idx_session_change_entry_session ON session_change_entry (sessionId);
    `);
  },
  // The range and view picked for a session's Changes group (V4), a JSON object `{ range, view, pickFrom, pickTo }`: a
  // USER's choice, so it sits in session_meta beside the name and the star (like `opener`), not in a new table. NULL = the
  // default ("Since last review", "All"); nothing is backfilled.
  (db) => {
    try { db.exec('ALTER TABLE session_meta ADD COLUMN changesView TEXT'); } catch {}
  },
  // The idle-maintenance override picked for a session (spec 45, O2 revised), a JSON object of `idleMaintenance*` keys: a
  // USER's choice, so it sits in session_meta like `changesView`. A resumed session takes it back; NULL = follow the
  // settings. Nothing is backfilled.
  (db) => {
    try { db.exec('ALTER TABLE session_meta ADD COLUMN idleOverride TEXT'); } catch {}
  },
  // The context window the CLI itself reported for a session (#931), a JSON object `{ model, windowTokens, at }`. It comes from a
  // hook and is in no transcript, so a scan cannot bring it back: it sits in session_meta, not in session_cache. NULL = never
  // reported. Nothing is backfilled.
  (db) => {
    try { db.exec('ALTER TABLE session_meta ADD COLUMN reportedWindow TEXT'); } catch {}
  },
  // The title a session's CLI gave it, as last read from the transcript (#961), beside the `name` it is weighed against
  // (`session-name.js`). NULL = none was read yet. '' = the session had a name before this column, and nobody knows whose it is: it is kept.
  (db) => {
    try { db.exec('ALTER TABLE session_meta ADD COLUMN cliTitle TEXT'); } catch {}
    try { db.exec("UPDATE session_meta SET cliTitle = '' WHERE name IS NOT NULL AND cliTitle IS NULL"); } catch {}
  },
  // When the usage record behind `lastInputTokens` was written (#963), an ISO time: how old the fill is. The session's last entry is
  // often much younger. NULL = the reader could not tell. Nothing is backfilled: the three readers that write it bump their parser
  // versions in the same change.
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN lastInputAt TEXT'); } catch {}
  },
  // The transcript's size when the row was read (#969), beside `modified`: two writes can carry the same time, and then only the size
  // tells that the file has grown. NULL = not known (a row from before this column, a store without files), and the time alone decides.
  // Nothing is backfilled and no parser is bumped: reading every session again would only fill in what the next change does anyway.
  (db) => {
    try { db.exec('ALTER TABLE session_cache ADD COLUMN fileSize INTEGER'); } catch {}
  },
  // The total size of a folder's transcripts when it was stamped (#984), beside `indexMtimeMs` and for the reason above: the folder gate
  // comes before the comparison per file. NULL = not known, and the time alone decides.
  (db) => {
    try { db.exec('ALTER TABLE cache_meta ADD COLUMN indexSize INTEGER'); } catch {}
  },
];

/**
 * Bring `db` up to the current schema version, running only the migrations it has not seen.
 *
 * @param {import('better-sqlite3').Database} db
 * @returns {{ searchFtsRecreated: boolean, from: number, to: number }} `searchFtsRecreated` tells main.js
 *   a migration dropped search_fts, so the caller must trigger a full repopulate. It is a snapshot of what
 *   THIS run did -- db.js captures it at load and re-exports the value, which is what callers have always
 *   received.
 */
function runMigrations(db) {
  // Report what THIS call did, not what a previous one did. Production calls this exactly once, at db.js's
  // load, so the reset changes nothing observable there — but the moment the function became exported it
  // also became callable twice, and a second call on an up-to-date database would otherwise still report
  // the first run's `true` and send main.js off to repopulate the whole search index for nothing.
  searchFtsRecreated = false;

  const currentDbVersion = (() => {
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'db_version'").get();
      return row ? JSON.parse(row.value) : 0;
    } catch { return 0; }
  })();

  for (let i = currentDbVersion; i < migrations.length; i++) {
    migrations[i](db);
  }
  // Only write when something ran: an unchanged version must not touch the row.
  if (migrations.length > currentDbVersion) {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('db_version', ?)").run(JSON.stringify(migrations.length));
  }

  return { searchFtsRecreated, from: currentDbVersion, to: migrations.length };
}

module.exports = {
  migrations,
  runMigrations,
  // The schema version IS the array's length. Derived here, never written down as a literal -- a hardcoded
  // number is a second source of truth that can disagree with the array.
  SCHEMA_VERSION: migrations.length,
};
