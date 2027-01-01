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

// An issue's three texts in lower case, kept with the issue: with many pages loaded (#1004) every keystroke would
// otherwise fold every description again. An issue object is never changed after it was read.
const issueTexts = new WeakMap();
function foldedIssue(i) {
  let texts = issueTexts.get(i);
  if (!texts) {
    const fold = (parts) => '\n' + parts.filter(Boolean).join('\n').toLowerCase();
    const near = fold(['#' + i.number, i.title]);
    texts = [near, near + fold([i.author, ...(i.labels || [])]), fold([i.body])];
    issueTexts.set(i, texts);
  }
  return texts;
}
function issueMatchRank(i, words) {
  const texts = foldedIssue(i);
  if (words.every((w) => texts[0].includes(w))) return 0;
  if (words.every((w) => texts[1].includes(w))) return 1;
  return words.every((w) => texts[1].includes(w) || texts[2].includes(w)) ? MATCH_IN_TEXT : -1;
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
// The stored half of a project's issue filter, all of which goes to the forge (the label and the order since #1004).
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

// What main is asked for; the text stays in the window. The label and the order are part of it (#1004): a list is read in
// pages, and only the forge can filter and order the issues of a page nobody has read.
function issueQueryOf(filter) {
  const f = normalizeIssueFilter(filter);
  return { state: f.state, assignee: f.assignee, author: f.author, label: f.label, sort: f.sort };
}
function issueQueryMoved(a, b) {
  return JSON.stringify(issueQueryOf(a)) !== JSON.stringify(issueQueryOf(b));
}

// The labels to offer: the project's own (`known`, the answer's `labels`) and those of the issues that were read, sorted,
// once each. A stored label neither carries is kept in front, so the choice the list is filtered by is always on
// screen and can be taken back.
function issueLabels(issues, keep, known) {
  const set = new Set(known || []);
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

// --- The pages of a list (#1004, spec 42) ---
// Main answers one page: `issues`, `total` (every issue of the query, null when the forge does not say) and `next` (where
// the next page starts, null at the end). A window puts the pages it asked for together here.

// There are issues of the query nobody has read: more pages, or more than the forge hands out at all (`reach`).
const issuesUnread = (answer) => answer.next != null || !!answer.reach;

// "N of M": M is every issue of the query on the forge. With a text and issues nobody has read, N was found in those read.
function issueCountLabel(shown, answer, text) {
  const read = answer.issues.length;
  const total = Number.isFinite(answer.total) ? String(Math.max(answer.total, read)) : `${read}${answer.next != null ? '+' : ''}`;
  return `${shown}${issuesUnread(answer) && searchWords(text).length ? ` found in ${read}` : ''} of ${total}`;
}

// Told apart by the web address, because a search may bring another repository's #12 (see `issueRowsWithSearch`).
const issueKeyOf = (i) => i.url || `#${i.number}`;
const sameIssueList = (a, b) => a.source === b.source && a.repo === b.repo && JSON.stringify(issueQueryOf(a.query)) === JSON.stringify(issueQueryOf(b.query));

// Where the pages read began: `starts`, the first one named 'first' (main's FIRST_PAGE), and `next` after them. Where the
// forge counts its pages from the top (`counted`: GitLab, and GitHub's search) an issue that left the list pulls every
// later one up, and the next page would begin behind some nobody has read. `shift` is how far the issues after the pages
// read have moved; the answer is the page that holds the first of them, which may be one that was read before.
function issuePageAt(held, shift) {
  const starts = [...(held.starts || ['first']), held.next];
  const read = starts.length - 1;
  const at = Math.max(0, Math.min(read, Math.floor(read + shift / (held.limit || 100))));
  return { next: starts[at], starts: starts.slice(0, at) };
}

// `held` with one more page at its end, each issue once; `held` itself when the page does not follow on it any more
// (`after` is where the page was asked to start). A counted page that has moved is not added: the list then names the
// page before as its next. After some steps back that brought nothing the page is added as it is, so a forge whose pages
// name different totals cannot hold the list up.
const ISSUE_STEPS_BACK = 5;
function appendIssuePage(held, page, after) {
  if (!held || !held.ok || held.next !== after || !sameIssueList(held, page)) return held;
  // A later page may say no total (GitLab above 10,000 issues): then there is nothing to compare.
  const back = held.back || 0;
  if (held.counted && Number.isFinite(page.total) && page.total < held.total && back < ISSUE_STEPS_BACK) {
    return { ...held, ...issuePageAt(held, page.total - held.total), total: page.total, paged: true, back: back + 1 };
  }
  // Least recently updated first: an issue that was touched after it was read comes again on a later page, which is its place now.
  let issues = held.issues;
  if (issueQueryOf(held.query).sort === 'updated_oldest') {
    const again = new Map(page.issues.map((i) => [issueKeyOf(i), i.updatedAt]));
    issues = issues.filter((i) => !(again.get(issueKeyOf(i)) > i.updatedAt));
  }
  const seen = new Set(issues.map(issueKeyOf));
  const added = page.issues.filter((i) => !seen.has(issueKeyOf(i)));
  // A page at a time, so the first keystroke does not have to do it for all of them.
  added.forEach(foldedIssue);
  return {
    ...held,
    issues: issues.concat(added),
    back: added.length ? 0 : back,
    total: page.total ?? held.total,
    next: page.next,
    starts: [...(held.starts || ['first']), after],
    paged: true,
  };
}

// A first page read again, in front of the later pages a window holds, so a refresh does not fold the list. The fresh page
// is the truth for its own stretch: an issue held there that it does not carry has left the list. What comes after it is
// kept. Where that cannot be right the fresh page stands alone, and "Show more" reads on from it: the pages and the total
// disagree, or so much is new on top that the fresh page does not reach down to where the list held began.
function mergeIssuePages(held, fresh) {
  if (!held || !held.ok || !held.paged || !held.issues.length || !fresh.issues.length || fresh.next == null || !sameIssueList(held, fresh)) return fresh;
  const { sort } = issueQueryOf(fresh.query);
  const field = sort === 'updated' || sort === 'updated_oldest' ? 'updatedAt' : 'createdAt';
  const up = sort === 'oldest' || sort === 'updated_oldest';
  const edge = fresh.issues[fresh.issues.length - 1][field];
  if (!up && edge > held.issues[0][field]) return fresh;
  const now = new Set(fresh.issues.map(issueKeyOf));
  const before = new Set(held.issues.map(issueKeyOf));
  const rest = held.issues.filter((i) => !now.has(issueKeyOf(i)));
  const tail = rest.filter((i) => (up ? i[field] >= edge : i[field] <= edge));
  const issues = fresh.issues.concat(tail);
  if (Number.isFinite(fresh.total) && (issues.length > fresh.total || (held.next == null && !fresh.reach && issues.length < fresh.total))) return fresh;
  let place = { next: held.next, starts: held.starts };
  if (fresh.counted && held.next != null) {
    const came = fresh.issues.filter((i) => !before.has(issueKeyOf(i))).length;
    const gone = rest.length - tail.length;
    const left = Number.isFinite(held.total) && Number.isFinite(fresh.total) ? Math.max(gone, held.total + came - fresh.total) : gone;
    place = issuePageAt(held, came - left);
  }
  return { ...fresh, issues, ...place, paged: true };
}

// The list on screen while another label or order of it is read: the same issues, filtered and ordered here. Null when
// the issues held cannot say (another state or toggle, or a list that was narrowed to another label).
function issuePreviewOf(answer, filter) {
  if (!answer || !answer.ok || !answer.query) return null;
  const had = issueQueryOf(answer.query);
  const want = issueQueryOf(filter);
  if (had.state !== want.state || had.assignee !== want.assignee || had.author !== want.author) return null;
  if (had.label && had.label !== want.label) return null;
  return { ...answer, preview: true };
}

// Pages one click reads at most. It takes one or two; a list that keeps moving must not keep a click reading.
const ISSUE_PAGES_PER_CLICK = 6;

// The free text the forge should search as well (#897), or ''. Only while there are issues nobody has read: without them
// the local filter has already seen every one. Two characters at least, so one keystroke does not start a CLI.
const FORGE_SEARCH_MIN = 2;
function forgeSearchText(answer, text) {
  const t = typeof text === 'string' ? text.trim() : '';
  if (t.length < FORGE_SEARCH_MIN || !answer || answer.ok !== true || answer.preview || !Array.isArray(answer.issues)) return '';
  return issuesUnread(answer) ? t : '';
}

// The issues to show: those read, filtered here by text and label, then what the forge's own search found that is not
// among them, by label only (the forge matched the text by its own rules). Each issue once,
// told apart by its web address: a GitHub search may carry a qualifier such as `repo:` and bring another repository's #12,
// which must not stand in for this one's.
function issueRowsWithSearch(loaded, found, filter) {
  const f = filter && typeof filter === 'object' ? filter : { text: filter };
  // A copy: without a text or a label `filterIssues` answers the list itself.
  const rows = filterIssues(loaded, f).slice();
  const seen = new Set(rows.map(issueKeyOf));
  for (const i of filterIssues(found || [], { label: f.label })) {
    if (seen.has(issueKeyOf(i))) continue;
    seen.add(issueKeyOf(i));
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
  // One page of the search is read; when it found more than that, say so.
  const part = search.next != null && Number.isFinite(search.total) ? ` (${search.issues.length} of ${search.total} matches read)` : '';
  return (added ? ` · ${added} more found on ${where}` : ` · nothing more on ${where}`) + part;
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
    issueQueryMoved,
    ISSUE_PAGES_PER_CLICK,
    appendIssuePage,
    mergeIssuePages,
    issuePreviewOf,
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
