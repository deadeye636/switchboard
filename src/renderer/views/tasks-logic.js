// --- Task/note system: pure logic ---
// Filtering, sorting and status/scope helpers, free of DOM/browser APIs so the
// renderer (tasks-view.js) and node tests share one implementation.
//
// Loaded as a classic <script> in the renderer (exposes globals) AND require()-d
// by node tests (module.exports). Keep this file free of DOM references.

// Status order doubles as the "next status" cycle used by the badge toggle.
const TASK_STATUS_ORDER = ['open', 'in_progress', 'done', 'dropped'];
const TASK_STATUS_LABELS = {
  open: 'Open',
  in_progress: 'In progress',
  done: 'Done',
  dropped: 'Dropped',
};
const TASK_SCOPE_LABELS = {
  project: 'Project',
  session: 'Session',
  message: 'Message',
};

function taskStatusLabel(status) {
  return TASK_STATUS_LABELS[status] || status || 'Open';
}

function taskScopeLabel(scope) {
  return TASK_SCOPE_LABELS[scope] || scope || '';
}

// Cycle to the next status (badge click): open → in_progress → done → dropped → open.
function nextTaskStatus(status) {
  const i = TASK_STATUS_ORDER.indexOf(status);
  return TASK_STATUS_ORDER[(i + 1) % TASK_STATUS_ORDER.length];
}

// The words of a text (`issueMatchRank`) over a forge issue's number, title, author, labels and description (#816), and
// since #830 an exact label. The second argument is the text alone, or `{ text, label }`.
function filterIssues(issues, filter) {
  const f = filter && typeof filter === 'object' ? filter : { text: filter };
  const words = searchWords(f.text);
  const label = typeof f.label === 'string' ? f.label : '';
  if (!words.length && !label) return issues || [];
  return (issues || []).filter((i) => {
    if (label && !(i.labels || []).includes(label)) return false;
    return issueMatchRank(i, words) >= 0;
  });
}

// --- The text search of tasks and issues (#950) ---
// Every word has to occur, in any order and in any field, ignoring case. The rank says how far down the fields the
// words had to be looked for: 0 the title (and an issue's number), 1 also the names around it, 2 only with the long
// text (an issue's description, a task's note or quote), -1 not at all.
const MATCH_IN_TEXT = 2;

function searchWords(text) {
  return typeof text === 'string' ? text.toLowerCase().split(/\s+/).filter(Boolean) : [];
}

function matchRank(words, tiers) {
  let hay = '';
  for (let rank = 0; rank < tiers.length; rank++) {
    hay += '\n' + tiers[rank].filter(Boolean).join('\n').toLowerCase();
    if (words.every((w) => hay.includes(w))) return rank;
  }
  return -1;
}

function issueMatchRank(i, words) {
  return matchRank(words, [['#' + i.number, i.title], [i.author, ...(i.labels || [])], [i.body]]);
}

function taskMatchRank(t, words) {
  return matchRank(words, [[t.title], [t.projectDisplayName, t.sessionName], [t.note, t.quote]]);
}

// The rows with the closest matches first; within one rank the order given stays. Without a text nothing moves.
function rankRows(rows, text, rankOf) {
  const words = searchWords(text);
  if (!words.length) return rows;
  return rows.map((row) => ({ row, rank: rankOf(row, words) })).sort((a, b) => a.rank - b.rank).map((r) => r.row);
}

function rankTasks(tasks, text) { return rankRows(tasks, text, taskMatchRank); }

// The issues to list for a filter, in the sidebar's order: those read, closest match first and by `sort` within a rank,
// then what only the forge's own search found (#897), by `sort` alone, because the forge matched by its own rules.
function rankedIssueRows(loaded, found, filter, sort) {
  const local = filterIssues(loaded, filter);
  const held = new Set(local);
  const extra = found ? issueRowsWithSearch(loaded, found, filter).filter((i) => !held.has(i)) : [];
  return [...rankRows(sortTasks(local, sort), filter && filter.text, issueMatchRank), ...sortTasks(extra, sort)];
}

// What a row says when its title gives no hint of why it matched, or ''.
function issueMatchNote(issue, text) {
  const words = searchWords(text);
  return words.length && issueMatchRank(issue, words) === MATCH_IN_TEXT ? 'in description' : '';
}
function taskMatchNote(task, text) {
  const words = searchWords(text);
  return words.length && taskMatchRank(task, words) === MATCH_IN_TEXT ? 'in note' : '';
}

// --- Issue filters (#830, spec 42) ---
// The stored half of a project's issue filter: what goes to the CLI (state, the two "me" toggles) and the label.
// The free text is never stored. It lives in its own settings row, `forgeIssueFilter:<owner>`, outside the project
// blob: the project settings window replaces that blob on Save and would erase it, and a filter is view state, not
// a setting that cascades. `<owner>` is `settingsOwnerPath`, so a worktree shares its project's filter.
const ISSUE_FILTER_KEY_PREFIX = 'forgeIssueFilter:';
// The window event a view sends after it wrote the filter, so the other view in the SAME window follows. Another
// window reads the row when its list next loads; a settings broadcast would rerun every window's global settings
// for a click on a filter.
const ISSUE_FILTER_EVENT = 'switchboard:issue-filter';
const ISSUE_FILTER_STATES = ['open', 'closed', 'all'];
// The order of the session sidebar's tasks and issues (#874), the modes of `sortTasks`. Stored with the filter.
const ISSUE_SORT_MODES = ['newest', 'oldest', 'updated', 'updated_oldest'];
// Above any provider's own limit (GitLab allows 255). A longer value is dropped, never cut: a cut label would match
// nothing after the next read.
const ISSUE_LABEL_MAX = 1024;

function issueFilterKey(ownerPath) {
  return typeof ownerPath === 'string' && ownerPath ? ISSUE_FILTER_KEY_PREFIX + ownerPath : '';
}

function normalizeIssueFilter(value) {
  const v = value && typeof value === 'object' ? value : {};
  return {
    state: ISSUE_FILTER_STATES.includes(v.state) ? v.state : 'open',
    assignee: v.assignee === true,
    author: v.author === true,
    label: typeof v.label === 'string' && v.label.length <= ISSUE_LABEL_MAX ? v.label : '',
    sort: ISSUE_SORT_MODES.includes(v.sort) ? v.sort : 'newest',
  };
}

// What main is asked for; the label and the text stay in the window.
function issueQueryOf(filter) {
  const f = normalizeIssueFilter(filter);
  return { state: f.state, assignee: f.assignee, author: f.author };
}

// The labels to offer: those of the issues that were read, sorted, once each. A stored label the list no longer
// carries is kept in front, so the choice the list is filtered by is always on screen and can be taken back.
function issueLabels(issues, keep) {
  const set = new Set();
  for (const i of issues || []) for (const l of i.labels || []) if (typeof l === 'string' && l) set.add(l);
  const list = [...set].sort((a, b) => a.localeCompare(b));
  if (typeof keep === 'string' && keep && !set.has(keep)) list.unshift(keep);
  return list;
}

// Reading and changing that row. `api` is `window.api` in the renderer and a fake in a test; `ownerPath` is the
// caller's `settingsOwnerPath(projectPath)`. A read that fails is the default filter, never an error on screen.
async function readIssueFilter(api, ownerPath) {
  const key = issueFilterKey(ownerPath);
  if (!key || !api || typeof api.getSetting !== 'function') return normalizeIssueFilter(null);
  try { return normalizeIssueFilter(await api.getSetting(key)); } catch { return normalizeIssueFilter(null); }
}

// A change of some fields only, merged in main (`merge-setting` reads and writes in one handler), so a window holding
// an older copy of the row cannot write that copy back over another window's change. Answers the row as stored.
function issueFilterPatch(patch) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const clean = normalizeIssueFilter(p);
  const out = {};
  for (const k of ['state', 'assignee', 'author', 'label', 'sort']) if (Object.prototype.hasOwnProperty.call(p, k)) out[k] = clean[k];
  return out;
}
async function patchIssueFilter(api, ownerPath, patch) {
  const key = issueFilterKey(ownerPath);
  const clean = issueFilterPatch(patch);
  if (!key || !api || typeof api.mergeSetting !== 'function') return normalizeIssueFilter(clean);
  await api.mergeSetting(key, clean);
  return readIssueFilter(api, ownerPath);
}

// "N of M": how many match out of how many were read, with a "+" when the read hit the cap and there may be more.
function issueCountLabel(shown, read, limit) {
  const capped = Number.isFinite(limit) && limit > 0 && read >= limit;
  return `${shown} of ${read}${capped ? '+' : ''}`;
}

// The free text the forge should search as well (#897), or ''. Only when the list read reached its cap: below it the
// issues read are all there are, and the local filter has already seen every one. Two characters at least, so one
// keystroke does not start a CLI.
const FORGE_SEARCH_MIN = 2;
function forgeSearchText(answer, text) {
  const t = typeof text === 'string' ? text.trim() : '';
  if (t.length < FORGE_SEARCH_MIN || !answer || answer.ok !== true || !Array.isArray(answer.issues)) return '';
  const capped = Number.isFinite(answer.limit) && answer.limit > 0 && answer.issues.length >= answer.limit;
  return capped ? t : '';
}

// The issues to show: those read, filtered here by text and label, then what the forge's own search found that is not
// among them, by label only (the forge matched the text by its own rules). Each issue once,
// told apart by its web address: a GitHub search may carry a qualifier such as `repo:` and bring another repository's #12,
// which must not stand in for this one's.
function issueRowsWithSearch(loaded, found, filter) {
  const f = filter && typeof filter === 'object' ? filter : { text: filter };
  const keyOf = (i) => i.url || `#${i.number}`;
  const rows = filterIssues(loaded, f);
  const seen = new Set(rows.map(keyOf));
  for (const i of filterIssues(found || [], { label: f.label })) {
    if (seen.has(keyOf(i))) continue;
    seen.add(keyOf(i));
    rows.push(i);
  }
  return rows;
}

// What the count says about a forge search beside the issues read: under way, how many it added, or that it failed.
// `search` is `{ loading }` or the list's answer; `provider` names the forge ("GitHub").
function issueSearchNote(search, added, provider) {
  if (!search) return '';
  const where = provider || 'the forge';
  if (search.loading) return ` · searching ${where}…`;
  if (search.ok !== true) return ` · the search on ${where} failed`;
  return added ? ` · ${added} more found on ${where}` : ` · nothing more on ${where}`;
}

// Filter by status ('all' or a specific status) and by the words of a text over title, note, quote, project and
// session names (`taskMatchRank`, the rule the issues follow too).
function filterTasks(tasks, opts) {
  const o = opts || {};
  const status = o.status && o.status !== 'all' ? o.status : null;
  const words = searchWords(o.text);
  return (tasks || []).filter((t) => {
    if (status && t.status !== status) return false;
    return taskMatchRank(t, words) >= 0;
  });
}

// Sort a copy of the list. Modes:
//   'newest' (default) / 'oldest'         — by createdAt
//   'updated' / 'updated_oldest'          — by updatedAt
//   'status'                              — open first (TASK_STATUS_ORDER), newest within a status
function sortTasks(tasks, mode) {
  const list = (tasks || []).slice();
  const created = (a, b) => (a.createdAt || 0) - (b.createdAt || 0);
  const updated = (a, b) => (a.updatedAt || 0) - (b.updatedAt || 0);
  if (mode === 'oldest') {
    list.sort(created);
  } else if (mode === 'updated') {
    list.sort((a, b) => updated(b, a));
  } else if (mode === 'updated_oldest') {
    list.sort(updated);
  } else if (mode === 'status') {
    list.sort((a, b) => {
      const d = TASK_STATUS_ORDER.indexOf(a.status) - TASK_STATUS_ORDER.indexOf(b.status);
      return d !== 0 ? d : (b.createdAt || 0) - (a.createdAt || 0);
    });
  } else {
    list.sort((a, b) => created(b, a));
  }
  return list;
}

// One issue as the Markdown the session's preview draws (#874): title, state, author, labels, the link, the
// description and the comments in order. The texts are the forge's own Markdown and go in as they are; the fields
// around them are plain words.
function issuePreviewMarkdown(issue, provider) {
  const i = issue && typeof issue === 'object' ? issue : {};
  const when = (t) => (Number.isFinite(t) ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '');
  const oneLine = (v) => String(v || '').replace(/\s+/g, ' ').trim();
  const head = [i.state === 'closed' ? 'Closed' : 'Open'];
  if (i.author) head.push(`opened by ${oneLine(i.author)}`);
  if (when(i.createdAt)) head.push(when(i.createdAt));
  const lines = [`# #${i.number} ${oneLine(i.title)}`, '', head.join(' · ')];
  const labels = (Array.isArray(i.labels) ? i.labels : []).filter((l) => typeof l === 'string' && l);
  if (labels.length) lines.push('', `Labels: ${labels.map((l) => `\`${oneLine(l).replace(/`/g, '')}\``).join(' ')}`);
  if (i.url) lines.push('', `[Open on ${oneLine(provider) || 'the web'}](${i.url})`);
  lines.push('', '---', '', String(i.body || '').trim() || '_No description._');
  const comments = Array.isArray(i.comments) ? i.comments : [];
  lines.push('', '---', '', `## Comments (${comments.length})`);
  for (const c of comments) {
    const meta = [c && c.author ? `**${oneLine(c.author)}**` : '**someone**', when(c && c.createdAt)].filter(Boolean).join(' · ');
    lines.push('', meta, '', String((c && c.body) || '').trim() || '_Empty._');
  }
  return lines.join('\n') + '\n';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    issuePreviewMarkdown,
    ISSUE_SORT_MODES,
    TASK_STATUS_ORDER,
    TASK_STATUS_LABELS,
    TASK_SCOPE_LABELS,
    taskStatusLabel,
    taskScopeLabel,
    nextTaskStatus,
    filterTasks,
    filterIssues,
    rankTasks,
    rankedIssueRows,
    issueMatchNote,
    taskMatchNote,
    ISSUE_FILTER_KEY_PREFIX,
    ISSUE_FILTER_EVENT,
    issueFilterKey,
    normalizeIssueFilter,
    issueQueryOf,
    issueLabels,
    issueCountLabel,
    forgeSearchText,
    issueRowsWithSearch,
    issueSearchNote,
    readIssueFilter,
    issueFilterPatch,
    patchIssueFilter,
    sortTasks,
  };
}
