'use strict';
// The reader behind the session-discovery tools (#507 Phase 1, spec 35).
//
// For ONE project — the caller session's — it answers five questions: which sessions the project has
// (across backends), which of them mention a text (#923), a bounded view of one session's recent turns or of the turns around one (#951), which handoff packets the project
// keeps, and one slice of a packet. It reads only what the app already indexes, spawns nothing, writes
// nothing and has no IPC handler: the bridge handler calls it through `entry.discovery` (spec 35, D8).
//
// Electron-free and db-free. It is a factory over plain dependencies, so a test builds it with fakes and
// main.js hands it the real readers (`createDiscoveryReader` in the spawn ctx). Nothing here is module state.
//
// Scope (D2, D11): every answer is derived from a listing that is re-built on each call and bounded to the
// caller's project. A session or a handoff is named by an id and answered only when the fresh listing holds
// it, so an id of another project and an id that does not exist give the same sentence — no existence oracle.
// A result is `{ ok: true, ... }` or `{ ok: false, error }`; the bridge turns the second into `isError`.

const path = require('path');
const { samePath, pathKey } = require('./path-containment');
// The one refusal sentence; a project named without a usable access object gets the same one.
const { REFUSAL: NO_ACCESS } = require('./project-access');
const { findIn } = require('../db/search-query-util');
const { buildTurnView, buildTurnWindow, windowAround, DEFAULTS: TURN_DEFAULTS, MAXIMA: TURN_MAXIMA } = require('../session/turn-view');

const NO_SUCH_SESSION = 'No such session in this project.';
const NO_SUCH_HANDOFF = 'No such handoff in this project.';
const UNAVAILABLE = 'Session discovery is not available right now.';
const SEARCH_BUILDING = 'The search index is being built. Try again in a few minutes.';
const NO_PROJECT = 'This session has no project, so there is nothing to list.';

// Added while the text of a large write is still on its way into the index (#951).
const SEARCH_PARTIAL = 'The index is being updated right now, so recent text may be missing; ask again in a minute.';
// Said on every search answer: what the index leaves out, and how to read around a hit (specs 35 and 54).
const SEARCH_NOTE = 'Whole sessions are searched, but only what the user and the agent wrote, plus some text added by the CLI. Commands the agent ran, file contents and tool output are not searched, so no hit does not mean a text never came up. Of some old sessions whose transcript is gone, only the title or the beginning (turn 0) can be found. To read around a hit, call readSession with its id as sessionId and its turn as aroundTurn (leave aroundTurn out when turn is null).';

// What `through` says of a session in the index (`src/db/search-turn-store.js`): its text is stored in part only, or its transcript is gone.
const INCOMPLETE = '';
const CARRIED = 'carried';
const GONE = 'The transcript of this session is gone.';
const NOT_COMPLETE = 'The search index does not hold this session completely. Leave aroundTurn out to read its end.';
const NO_NUMBERS = 'The turns have no number here (n is null), because it is not known how many turns come before them.';

const LIMITS = Object.freeze({
  sessions: { def: 25, max: 100 },
  hits: { def: 20, max: 50 },
  handoffs: { def: 20, max: 50 },
  handoffChars: { def: 16000, max: 32000 },
});
const TITLE_CAP = 120;
const FIRST_PROMPT_CAP = 200;
// A turn is a user message and the assistant messages that follow it; the digest is asked for a few more
// messages than turns, and the builder cuts to the turn cap.
const MESSAGES_PER_TURN = 8;
const MAX_MESSAGES = 400;
const DIGEST_TIMEOUT_MS = 15000;

function clamp(value, def, max, min = 1) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** At most `cap` code points, with an ellipsis when something was cut. */
function cap(text, limit) {
  const chars = Array.from(String(text == null ? '' : text).replace(/\s+/g, ' ').trim());
  return chars.length <= limit ? chars.join('') : chars.slice(0, limit - 1).join('') + '…';
}

function iso(value) {
  if (value == null || value === '') return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function capabilityState(descriptor, id) {
  const c = descriptor && descriptor.capabilities && descriptor.capabilities[id];
  return typeof c === 'string' ? c : (c && c.state) || null;
}

/**
 * @param {object} deps
 *   projectPath        the caller's project; every answer is bounded to it
 *   callerSessionId    the calling session, marked `self` in the list
 *   getCachedSessions  () => session_cache rows (all projects; this module filters)
 *   searchSessions     (ids, query, limit) => Promise<{ id, turn, matchIn, snippet }[] | null> — the search index, asked only
 *                      about the ids handed in, best first; null when the search failed
 *   isSearchBuilding   optional () => boolean — the index is being filled for the first time, so an answer would be incomplete (#951)
 *   isSearchPartial    optional () => boolean — some text is not in the index at the moment; the answer's note says so
 *   turnIndex          { getTurnSession, getTurn, hasTurn, findTurnAt } — the turns in the search index, asked only about a session
 *                      of the listing (#951)
 *   getSessionMeta     () => Map<sessionId, { name, archived }> — what the user decided
 *   activeSessions     Map<sessionId, { exited }> — the live-process map
 *   backends           the registry (`get(id)`) — the only source of a backend's label and transcript reader
 *   handoffs           { getHandoffs(projectPath), isAllowedHandoffPath(file, projectPath) }
 *   isForeignNetworkFile  (path) => boolean — a network path is refused before any stat
 *   access             optional `projectAccess.forCaller(...)` ({ listProjects, check }); without it a call naming a
 *                      `project` is refused (#918). Its check runs before any data of another project is read
 *   log                electron-log
 */
function createDiscoveryReader(deps = {}) {
  const { projectPath, log } = deps;
  // A string, or a getter for a caller whose id moves after the launch (a re-key); read per call.
  const ownCallerId = () => (typeof deps.callerSessionId === 'function' ? deps.callerSessionId() : (deps.callerSessionId || null));
  const warn = (message, err) => {
    try { if (log && log.warn) log.warn(`[discovery] ${message}${err ? `: ${err && err.message ? err.message : err}` : ''}`); } catch {}
  };
  const unavailable = (what) => {
    try { if (log && log.error) log.error(`[discovery] ${what}`); } catch {}
    return { ok: false, error: UNAVAILABLE };
  };
  // One reader per project: the caller's own (`projectPath`, the old code unchanged) or, for a call with a
  // `project`, the checked target (#918). `selfId` marks the caller's own session in a row; none for a target.
  function readerFor(projectPath, callerId) {
    const hasProject = typeof projectPath === 'string' && projectPath.trim() !== '';

    function labelOf(backendId) {
      try {
        const d = deps.backends && deps.backends.get(backendId);
        return (d && d.label) || backendId;
      } catch { return backendId; }
    }

    function isLive(sessionId) {
      const s = deps.activeSessions && deps.activeSessions.get && deps.activeSessions.get(sessionId);
      return !!s && !s.exited;
    }

    function titleOf(row, m) {
      return (m && m.name) || row.aiTitle || row.summary || row.firstPrompt || '';
    }

    function rowOf(row, meta) {
      const m = meta && meta.get ? meta.get(row.sessionId) : null;
      const backendId = row.backendId || null;
      return {
        id: row.sessionId,
        backend: { id: backendId, label: labelOf(backendId) },
        title: cap(titleOf(row, m), TITLE_CAP),
        firstPrompt: cap(row.firstPrompt || '', FIRST_PROMPT_CAP),
        state: isLive(row.sessionId) ? 'running' : 'stopped',
        lastActivity: iso(row.lastEntryAt || row.modified),
        startedAt: iso(row.startedAt || row.created),
        turns: row.userMessageCount || 0,
        messages: row.messageCount || 0,
        self: callerId ? row.sessionId === callerId() : false,
      };
    }

    /** The project's sessions, newest activity first — subagent and archived rows left out. Re-derived per call. */
    function derive() {
      if (typeof deps.getCachedSessions !== 'function' || typeof deps.getSessionMeta !== 'function') return null;
      const rows = deps.getCachedSessions() || [];
      const meta = deps.getSessionMeta() || new Map();
      const key = pathKey(projectPath);
      if (!key) return [];
      const out = [];
      for (const row of rows) {
        if (!row || !row.sessionId || !row.projectPath) continue;
        if (row.parentSessionId || row.agentId) continue;
        const m = meta.get ? meta.get(row.sessionId) : null;
        if (m && m.archived) continue;
        if (pathKey(row.projectPath) !== key) continue;
        out.push({ row, view: rowOf(row, meta), title: titleOf(row, m) });
      }
      out.sort((a, b) => String(b.view.lastActivity || '').localeCompare(String(a.view.lastActivity || '')));
      return out;
    }

    /**
     * The derived sessions the optional filters leave (#923): `backend` (id or label), `since` / `until` (ISO, against the
     * last activity, both ends included) and `title` (part of the full title, any case). A backend no session of the
     * project has is a sentence naming the ones it has, because an empty list would read as "nothing happened there".
     */
    function filtered(all, args) {
      let rows = all;
      if (args.backend) {
        const wanted = args.backend.trim().toLowerCase();
        rows = rows.filter(({ view: { backend } }) => [backend.id, backend.label].some((v) => String(v || '').toLowerCase() === wanted));
        if (!rows.length && all.length) {
          const known = [...new Set(all.map((e) => e.view.backend.id).filter(Boolean))].sort().join(', ');
          return { error: `No session of this project ran on that backend. Backends here: ${known}.` };
        }
      }
      const time = (e) => (e.view.lastActivity ? Date.parse(e.view.lastActivity) : NaN);
      if (args.since) rows = rows.filter((e) => time(e) >= Date.parse(args.since));
      if (args.until) rows = rows.filter((e) => time(e) <= Date.parse(args.until));
      if (args.title) {
        const part = args.title.trim().toLowerCase();
        rows = rows.filter((e) => e.title.toLowerCase().includes(part));
      }
      return { rows };
    }

    async function searchSessions(args = {}) {
      if (!hasProject) return { ok: false, error: NO_PROJECT };
      try {
        const derived = derive();
        if (!derived || typeof deps.searchSessions !== 'function') return unavailable('searchSessions: a reader is missing');
        const { rows: matching, error } = filtered(derived, args);
        if (error) return { ok: false, error };
        if (typeof deps.isSearchBuilding === 'function' && deps.isSearchBuilding()) return { ok: false, error: SEARCH_BUILDING };
        // The caller's own session is left out: it holds the question, so it would match nearly every search. Asked by id
        // and not by `self`, which a call that names its own project does not carry (spec 51).
        const own = ownCallerId();
        const rows = matching.filter((e) => e.row.sessionId !== own);
        const limit = clamp(args.limit, LIMITS.hits.def, LIMITS.hits.max);
        // Asked before the search, so a pass that ends in between is still said.
        const partial = typeof deps.isSearchPartial === 'function' && deps.isSearchPartial();
        // One more than asked for, so the answer can say whether hits were left out.
        const hits = rows.length ? await deps.searchSessions(rows.map((e) => e.row.sessionId), args.query, limit + 1) : [];
        if (!Array.isArray(hits)) return unavailable('searchSessions: the search failed');
        const byId = new Map(rows.map((e) => [e.row.sessionId, e.view]));
        const found = hits.filter((h) => byId.has(h.id));
        return {
          ok: true,
          searched: rows.length,
          more: found.length > limit,
          sessions: found.slice(0, limit).map((h) => {
            const { id, title, backend, lastActivity } = byId.get(h.id);
            return { id, title, backend, lastActivity, matchIn: h.matchIn, turn: h.turn, snippet: h.snippet };
          }),
          note: partial ? `${SEARCH_NOTE} ${SEARCH_PARTIAL}` : SEARCH_NOTE,
        };
      } catch (err) {
        warn('searchSessions failed', err);
        return { ok: false, error: UNAVAILABLE };
      }
    }

    function listSessions(args = {}) {
      if (!hasProject) return { ok: false, error: NO_PROJECT };
      try {
        const derived = derive();
        if (!derived) return unavailable('listSessions: the session reader is missing');
        const { rows: all, error } = filtered(derived, args);
        if (error) return { ok: false, error };
        const limit = clamp(args.limit, LIMITS.sessions.def, LIMITS.sessions.max);
        return { ok: true, total: all.length, sessions: all.slice(0, limit).map((e) => e.view) };
      } catch (err) {
        warn('listSessions failed', err);
        return { ok: false, error: UNAVAILABLE };
      }
    }

    /** What the index holds of a session, or null when that is nothing or only a part. */
    function held(id) {
      const stored = deps.turnIndex ? deps.turnIndex.getTurnSession(id) : null;
      return stored && stored.through !== INCOMPLETE ? stored : null;
    }

    /** Whether `aroundTurn` can read a session now: `{ stored }`, else `{ error }`. Asked by the read itself and by every sentence that sends there. */
    function readable(id) {
      if (typeof deps.isSearchBuilding === 'function' && deps.isSearchBuilding()) return { error: SEARCH_BUILDING };
      const stored = held(id);
      return stored ? { stored } : { error: NOT_COMPLETE };
    }

    const whatIsLeft = (id) => `${GONE} ${deps.turnIndex.hasTurn(id, 0) ? 'Only its beginning was kept: read it with aroundTurn 0.' : 'Only its title was kept.'}`;

    const readsThere = (last) => `The search index has this session up to turn ${last}: aroundTurn ${last} reads there.`;

    /** The end of a session that could not be read, and what the index can still give of it (#951). */
    function unread(id, session, reason) {
      const { stored } = readable(id);
      if (stored && stored.through === CARRIED) return { ok: true, session, available: false, reason: whatIsLeft(id) };
      return { ok: true, session, available: false, reason: stored && stored.turns > 0 ? `${reason} ${readsThere(stored.turns)}` : reason };
    }

    /** The turns around one, from the index (#951): the number is the one a search hit names, and the transcript is not opened. */
    function readAround(id, session, { aroundTurn: n, find, turns, roles, maxCharsPerTurn }) {
      const index = deps.turnIndex;
      if (!index) return unavailable('readSession: the turn index is missing');
      const { stored, error } = readable(id);
      if (error) return { ok: false, error };
      const first = index.hasTurn(id, 0) ? 0 : 1;
      const last = stored.turns;
      const gone = stored.through === CARRIED;
      if (n < first || n > last) {
        if (gone) return { ok: false, error: whatIsLeft(id) };
        if (last < first) return { ok: false, error: 'The search index has no turns of this session. Leave aroundTurn out to read its end.' };
        return { ok: false, error: `The search index has no turn ${n} of this session. It has ${first === last ? `only turn ${first}` : `turns ${first} to ${last}`}.` };
      }
      const { from, to } = windowAround(n, turns, { first, last });
      const whole = [];
      for (let i = from; i <= to; i++) whole.push(index.getTurn(id, i));
      const named = whole[n - from];
      const passage = (side) => { const at = find ? findIn(named[side], find) : null; return at && { side, ...at }; };
      const inUser = passage('user');
      const inAgent = inUser ? null : passage('assistant');
      const view = buildTurnWindow(whole, { around: n, focus: inUser || inAgent, roles, maxCharsPerTurn, partial: from > first || to < last });
      const notes = [];
      if (gone) notes.push(`${GONE} Only its beginning was kept, as turn 0. There is nothing else to read.`);
      else if (view.partial) notes.push(`The session has turns ${first} to ${last}. Use another aroundTurn to read the others.`);
      if (find && !inUser && !inAgent) notes.push(`The text of find is not in turn ${n}. Turn numbers can change when a session is rewritten, so search again.`);
      if (inAgent && roles === 'user') notes.push(`The text of find is in what the agent wrote in turn ${n}, which roles "user" leaves out.`);
      if (stored.truncated !== null && stored.truncated <= to) notes.push(`Turn ${stored.truncated} is very long and stored without its end; a later one may be too.`);
      return { ok: true, session, available: true, ...view, ...(notes.length ? { note: notes.join(' ') } : {}) };
    }

    /** How many turns open in front of a digest's first message, or null (#951). Never a guess: a digest that does not say so has no number. */
    function turnsBefore(id, { opened, since, partial }) {
      if (!Number.isInteger(opened)) return partial === true || opened === null ? null : 0;
      if (!since) return opened;
      const n = held(id) ? deps.turnIndex.findTurnAt(id, since.position, since.at) : null;
      return n === null ? null : n - 1 + opened;
    }

    async function readSession(args = {}) {
      if (!hasProject) return { ok: false, error: NO_PROJECT };
      try {
        const all = derive();
        if (!all) return unavailable('readSession: the session reader is missing');
        const id = typeof args.sessionId === 'string' ? args.sessionId : '';
        // The listing is the allow-list: a session of another project and one that does not exist are both
        // simply absent from it, and answer the same sentence.
        const hit = id ? all.find((e) => e.row.sessionId === id) : null;
        if (!hit) return { ok: false, error: NO_SUCH_SESSION };
        // The row's project is the caller's by the key compare above; the real-path compare is the guard.
        if (!samePath(hit.row.projectPath, projectPath)) return { ok: false, error: NO_SUCH_SESSION };

        if (Number.isInteger(args.aroundTurn)) return readAround(id, hit.view, args);

        const descriptor = deps.backends && deps.backends.get(hit.row.backendId);
        const state = capabilityState(descriptor, 'turnDigest');
        if (!descriptor || typeof descriptor.readTurnDigest !== 'function' || state === 'no') {
          return { ok: true, session: hit.view, available: false, reason: 'No transcript view is available for this backend.' };
        }
        const turns = clamp(args.turns, TURN_DEFAULTS.turns, TURN_MAXIMA.turns);
        const maxMessages = Math.min(MAX_MESSAGES, turns * MESSAGES_PER_TURN);
        let digest = null;
        try {
          digest = await descriptor.readTurnDigest(hit.row, { maxMessages, signal: AbortSignal.timeout(DIGEST_TIMEOUT_MS) });
        } catch (err) {
          warn(`readTurnDigest failed for a ${hit.row.backendId} session`, err);
          return unread(id, hit.view, 'The transcript could not be read.');
        }
        if (!digest || !Array.isArray(digest.messages)) {
          return unread(id, hit.view, 'No transcript view is available for this session.');
        }
        const view = buildTurnView(digest.messages, {
          turns: args.turns,
          roles: args.roles,
          maxCharsPerTurn: args.maxCharsPerTurn,
          partial: digest.partial === true,
          before: turnsBefore(id, digest),
        });
        const result = {
          ok: true, session: hit.view, available: true,
          turns: view.turns, returned: view.returned, omitted: view.omitted, partial: view.partial,
        };
        const notes = [];
        if (view.partial || view.omitted > 0) notes.push('Older history exists that this call did not return.');
        const oldest = view.turns[0];
        const numbered = !!oldest && oldest.n !== null;
        if (oldest && !numbered) notes.push(NO_NUMBERS);
        // The read began inside this turn.
        const headless = numbered && oldest.n > 0 && !oldest.user;
        if (headless || (view.partial && !numbered)) {
          const last = (readable(id).stored || { turns: 0 }).turns;
          if (headless) notes.push(`The beginning of turn ${oldest.n} was not read${oldest.n <= last ? `; aroundTurn ${oldest.n} returns it` : ''}.`);
          else if (last > 0) notes.push(readsThere(last));
        }
        if (notes.length) result.note = notes.join(' ');
        return result;
      } catch (err) {
        warn('readSession failed', err);
        return { ok: false, error: UNAVAILABLE };
      }
    }

    /** The id of a packet: its path relative to the project root, with forward slashes. */
    function handoffId(filePath) {
      return path.relative(path.resolve(projectPath), filePath).split(path.sep).join('/');
    }

    function derivedHandoffs() {
      const h = deps.handoffs;
      if (!h || typeof h.getHandoffs !== 'function' || typeof h.isAllowedHandoffPath !== 'function') return null;
      return (h.getHandoffs(projectPath) || []).map((row) => ({ row, id: handoffId(row.filePath) }));
    }

    function listHandoffs(args = {}) {
      if (!hasProject) return { ok: false, error: NO_PROJECT };
      try {
        const all = derivedHandoffs();
        if (!all) return unavailable('listHandoffs: the handoff reader is missing');
        const limit = clamp(args.limit, LIMITS.handoffs.def, LIMITS.handoffs.max);
        return {
          ok: true,
          total: all.length,
          handoffs: all.slice(0, limit).map(({ row, id }) => ({
            id,
            title: row.title,
            modified: row.modified,
            createdAt: row.createdAt || null,
            backend: row.backendId || null,
            bytes: Buffer.byteLength(row.content || '', 'utf8'),
          })),
        };
      } catch (err) {
        warn('listHandoffs failed', err);
        return { ok: false, error: UNAVAILABLE };
      }
    }

    // An id that is not a plain relative `.md` path under the project root is refused before anything is
    // resolved: no `..`, no absolute or drive path, no backslash, no network prefix.
    function plainRelativeId(id) {
      if (typeof id !== 'string' || id === '' || id.length > 1024) return false;
      if (id.includes('\\') || id.includes('\0') || id.startsWith('/') || /^[A-Za-z]:/.test(id)) return false;
      if (id.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) return false;
      return id.toLowerCase().endsWith('.md');
    }

    function readHandoff(args = {}) {
      if (!hasProject) return { ok: false, error: NO_PROJECT };
      try {
        const id = args.id;
        if (!plainRelativeId(id)) return { ok: false, error: NO_SUCH_HANDOFF };
        const resolved = path.resolve(projectPath, id);
        // A network path is refused before any stat (#780); then it must be an allowed handoff path of THIS
        // project and be in the fresh listing.
        if (typeof deps.isForeignNetworkFile === 'function' && deps.isForeignNetworkFile(resolved)) {
          return { ok: false, error: NO_SUCH_HANDOFF };
        }
        const h = deps.handoffs;
        if (!h || typeof h.isAllowedHandoffPath !== 'function' || typeof h.getHandoffs !== 'function') {
          return unavailable('readHandoff: the handoff reader is missing');
        }
        if (!h.isAllowedHandoffPath(resolved, projectPath)) return { ok: false, error: NO_SUCH_HANDOFF };
        const hit = derivedHandoffs().find((e) => e.id === id);
        if (!hit) return { ok: false, error: NO_SUCH_HANDOFF };

        const chars = Array.from(hit.row.content || '');
        const offset = Math.min(chars.length, Math.max(0, Math.floor(Number(args.offset)) || 0));
        const maxChars = clamp(args.maxChars, LIMITS.handoffChars.def, LIMITS.handoffChars.max);
        const slice = chars.slice(offset, offset + maxChars);
        return {
          ok: true,
          id,
          title: hit.row.title,
          offset,
          returned: slice.length,
          total: chars.length,
          more: offset + slice.length < chars.length,
          text: slice.join(''),
        };
      } catch (err) {
        warn('readHandoff failed', err);
        return { ok: false, error: UNAVAILABLE };
      }
    }

    return { listSessions, searchSessions, readSession, listHandoffs, readHandoff };
  }

  const own = readerFor(projectPath, ownCallerId);

  // A call naming a `project` (spec 51): nothing is read before `access.check('read', ref)` passed. Without an
  // `access` any non-empty project is refused (fail closed). The refusal sentence is the one the check answers.
  const named = (args) => (args && typeof args.project === 'string' && args.project.trim() !== '' ? args.project : null);
  async function forTarget(ref, method, args) {
    if (!deps.access || typeof deps.access.check !== 'function') return { ok: false, error: NO_ACCESS };
    let res;
    try { res = await deps.access.check('read', ref); } catch (err) { warn(`${method}: the access check failed`, { message: err && err.name }); return { ok: false, error: NO_ACCESS }; }
    if (!res || res.ok !== true || typeof res.path !== 'string') return { ok: false, error: res && typeof res.text === 'string' && res.text ? res.text : NO_ACCESS };
    return readerFor(res.path, null)[method](args);
  }
  const route = (method) => (args = {}) => (named(args) === null ? own[method](args) : forTarget(named(args), method, args));

  /** The caller's own project first, then every project granting it read or start: `{ id, name, self, access }`. No path. */
  async function listProjects() {
    try {
      if (!deps.access || typeof deps.access.listProjects !== 'function') {
        // Cross-project access is off (spec 51 O7): the caller's own project, no id, and nothing else.
        const base = typeof projectPath === 'string' ? path.basename(projectPath.replace(/[\\/]+$/, '')) : '';
        if (!base) return { ok: false, error: UNAVAILABLE };
        return { ok: true, projects: [{ name: base, self: true, access: ['read', 'start'] }] };
      }
      const rows = await deps.access.listProjects();
      if (!Array.isArray(rows)) return { ok: false, error: UNAVAILABLE };
      return {
        ok: true,
        projects: rows.map((r) => {
          const row = { name: r.name, self: r.own === true, access: [...(r.read ? ['read'] : []), ...(r.start ? ['start'] : [])] };
          return typeof r.handle === 'string' && r.handle ? { id: r.handle, ...row } : row;
        }),
      };
    } catch (err) {
      warn('listProjects failed', err);
      return { ok: false, error: UNAVAILABLE };
    }
  }

  return {
    listSessions: route('listSessions'),
    searchSessions: route('searchSessions'),
    readSession: route('readSession'),
    listHandoffs: route('listHandoffs'),
    readHandoff: route('readHandoff'),
    listProjects,
  };
}

module.exports = { createDiscoveryReader, NO_SUCH_SESSION, NO_SUCH_HANDOFF, UNAVAILABLE, SEARCH_NOTE, LIMITS };
