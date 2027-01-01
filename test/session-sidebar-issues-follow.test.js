'use strict';
// #882: the session sidebar's issues list follows main's refresh timer only while the Tasks & notes group is open and
// shown, says how closely it is watched, reads again when it becomes visible after a while, and has a control that
// reads only the issues.
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { setupSessionSidebar, closeSessionSidebarWindows } = require('./helpers/session-sidebar-dom');

const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };
after(closeSessionSidebarWindows);
// For what comes after a pause of the page (#981). The limit only ends a test whose event never comes.
const until = async (cond) => {
  for (const end = Date.now() + 20000; !cond();) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
  await settle();
};

const QUERY = { state: 'open', assignee: false, author: false, label: '', sort: 'newest' };
const OLD = 3 * 60 * 1000;

async function open(extra = {}) {
  const h = setupSessionSidebar({ openGroups: ['tasks'], issues: {}, ...extra });
  await settle();
  return h;
}
const ops = (h) => h.calls.issueFollows.map((f) => (f.op === 'follow' ? `follow:${f.tier}` : 'unfollow'));
const taskReads = (h) => h.calls.reads.filter((g) => g === 'tasks').length;

test('an open, shown group follows with its project, query and tier, and reads the list once', async () => {
  const h = await open();
  assert.deepEqual(h.calls.issueFollows, [{ op: 'follow', id: 'issues-1', projectPath: '/p', query: QUERY, tier: 'focused' }]);
  assert.equal(h.calls.issueLists.length, 1);
  assert.ok(h.calls.issuesListener, 'subscribed to the notices');
});

test('issues switched off follow nothing', async () => {
  const h = await open({ issues: { enabled: false } });
  assert.deepEqual(h.calls.issueFollows, []);
  assert.equal(h.calls.issuesListener, null);
});

test('the tier follows the window focus and the active session', async () => {
  const h = await open();
  h.setFocus(false);
  h.setFocus(false);
  assert.deepEqual(ops(h), ['follow:focused', 'follow:visible'], 'an unchanged tier sends nothing');
  h.setFocus(true);
  assert.deepEqual(ops(h), ['follow:focused', 'follow:visible', 'follow:focused']);
  h.run('activeSessionId = "other"; sessionSidebarActiveChanged();');
  assert.equal(ops(h).pop(), 'follow:visible', 'another session is active');
  h.run('activeSessionId = "s1"; sessionSidebarActiveChanged();');
  assert.equal(ops(h).pop(), 'follow:focused');
});

test('becoming active reads again only when the last read is older than 2 minutes', async () => {
  const h = await open();
  const base = h.calls.issueLists.length;
  h.setFocus(false);
  h.setFocus(true);
  await settle();
  assert.equal(h.calls.issueLists.length, base, 'a fresh list is not read again');
  h.entry.sidebarIssuesReadAt = Date.now() - OLD;
  h.setFocus(false);
  h.setFocus(true);
  await settle();
  assert.equal(h.calls.issueLists.length, base + 1);
  assert.equal(h.calls.issueLists.at(-1).force, false, 'main\'s cache may answer');
  assert.equal(taskReads(h), 1, 'the tasks are not read again');
});

test('only the sidebar of the session that became active re-reads, and as a background read', async () => {
  const h = await open();
  h.entry.sidebarIssuesReadAt = Date.now() - OLD;
  h.run('activeSessionId = "other"; sessionSidebarActiveChanged();');
  await settle();
  const base = h.calls.issueLists.length;
  assert.equal(base, 1, 'another session became active: this sidebar did not');
  h.run('activeSessionId = "s1"; sessionSidebarActiveChanged();');
  await settle();
  assert.equal(h.calls.issueLists.length, base + 1);
  assert.deepEqual([h.calls.issueLists.at(-1).force, h.calls.issueLists.at(-1).background], [false, true]);
});

test('a read main declines (user away) leaves the list and the read time alone', async () => {
  let decline = false;
  const h = await open({ issues: { list: () => (decline ? null : undefined) } });
  const old = Date.now() - OLD;
  h.entry.sidebarIssuesReadAt = old;
  decline = true;
  h.setFocus(false);
  h.setFocus(true);
  await settle();
  assert.equal(h.calls.issueLists.at(-1).background, true);
  assert.equal(h.entry.sidebarIssuesReadAt, old);
  assert.match(h.root().querySelector('.ssb-issue-list').textContent, /First/);
});

test('an old answer main hands over while the user is away is drawn but is not a read', async () => {
  let mode = 'ok';
  const answer = (title) => ({ enabled: true, ok: true, provider: 'GitHub', issues: [{ number: 2, title, labels: [], author: 'a', state: 'open' }], limit: 100, query: QUERY, supports: {}, web: {} });
  const h = await open({ issues: { list: () => (mode === 'held' ? { ...answer('Old one'), held: true } : answer('First')) } });
  const old = Date.now() - OLD;
  h.entry.sidebarIssuesReadAt = old;
  mode = 'held';
  h.setFocus(false);
  h.setFocus(true);
  await settle();
  assert.match(h.root().querySelector('.ssb-issue-list').textContent, /Old one/);
  assert.equal(h.entry.sidebarIssuesReadAt, old, 'so the next becoming-active still re-reads');
  const before = h.calls.issueLists.length;
  h.setFocus(false);
  h.setFocus(true);
  await settle();
  assert.equal(h.calls.issueLists.length, before + 1);
});

test('a background read that fails keeps the last good list and the read time', async () => {
  let fail = false;
  const h = await open({ issues: { list: () => (fail ? { enabled: true, ok: false, message: 'gh did not answer in time.' } : undefined) } });
  const old = Date.now() - OLD;
  h.entry.sidebarIssuesReadAt = old;
  fail = true;
  h.setFocus(false);
  h.setFocus(true);
  await settle();
  assert.equal(h.calls.issueLists.at(-1).background, true);
  assert.match(h.root().querySelector('.ssb-issue-list').textContent, /First/);
  assert.doesNotMatch(h.root().querySelector('.ssb-issue-list').textContent, /did not answer/);
  assert.equal(h.entry.sidebarIssuesReadAt, old);
  fail = false;
  h.root().querySelector('[data-ssb="issues-refresh"]').click();
  await settle();
  assert.ok(h.entry.sidebarIssuesReadAt > old, 'a user\'s read does count');
});

test('a notice, the refresh control and the group load are the user\'s reads, not background ones', async () => {
  const h = await open();
  h.calls.issuesListener({ projectPath: '/p', query: QUERY });
  h.root().querySelector('[data-ssb="issues-refresh"]').click();
  await settle();
  assert.deepEqual(h.calls.issueLists.map((l) => l.background), [false, false, false]);
});

// #992: what another session of the project has read.
const listed = (title, readAt) => ({ enabled: true, ok: true, provider: 'GitHub', issues: [{ number: 2, title, labels: [], author: 'a', state: 'open' }], limit: 100, query: QUERY, supports: {}, web: {}, readAt, source: 'origin' });
const listText = (h) => h.root().querySelector('.ssb-issue-list').textContent;
const refocus = async (h) => { h.setFocus(false); h.setFocus(true); await settle(); };

test('becoming active shows the newer list another session has read, and starts nothing', async () => {
  let kept = null;
  const mine = Date.now() - 60 * 1000;
  let asked = null;
  const h = await open({ issues: { list: () => listed('Mine', mine), kept: (p, q, shown) => { asked = asked || shown; return kept; } } });
  assert.match(listText(h), /Mine/);
  const base = h.calls.issueLists.length;
  kept = listed('Read elsewhere', mine + 30 * 1000);
  await refocus(h);
  assert.match(listText(h), /Read elsewhere/);
  assert.equal(h.entry.sidebarIssuesReadAt, kept.readAt);
  assert.deepEqual(asked, { readAt: mine, source: 'origin' }, 'only what is newer is handed over');
  kept = listed('Older', mine - 1000);
  await refocus(h);
  assert.match(listText(h), /Read elsewhere/, 'an older one never replaces it');
  assert.equal(h.calls.issueLists.length, base);
});

test('a kept list of 2 minutes or more is shown while it is read again, once', async () => {
  let answer = null;
  let kept = null;
  const h = await open({ issues: { list: () => answer || listed('Mine', Date.now() - 2 * OLD), kept: () => kept } });
  const base = h.calls.issueLists.length;
  kept = listed('Read elsewhere', Date.now() - OLD);
  let give;
  answer = new Promise((resolve) => { give = resolve; });
  h.setFocus(false);
  h.setFocus(true);
  h.run('sessionSidebarActiveChanged()');
  await settle();
  assert.match(listText(h), /Read elsewhere/);
  assert.equal(h.calls.issueLists.length, base + 1);
  give(listed('New', Date.now()));
  await settle();
  assert.match(listText(h), /New/);
});

test('a filter that changed while the kept list was asked for does not get it', async () => {
  let give;
  let asked = 0;
  const h = await open({ issues: { list: () => listed('Mine', Date.now() - 60 * 1000), kept: () => (asked++ ? new Promise((resolve) => { give = resolve; }) : null) } });
  await refocus(h);
  h.entry.sidebarIssueFilter = { ...h.entry.sidebarIssueFilter, state: 'closed' };
  give(listed('For the open ones', Date.now()));
  await settle();
  assert.match(listText(h), /Mine/);
});

test('a read under way when the filter changes does not replace the new filter\'s list', async () => {
  let give;
  const h = await open({ issues: {
    list: (p, q, options) => (options && options.force ? new Promise((resolve) => { give = resolve; }) : listed('Open ones', Date.now() - 60 * 1000)),
    kept: (p, q) => (q.state === 'closed' ? listed('Closed ones', Date.now() - 60 * 1000) : null),
  } });
  h.root().querySelector('[data-ssb="issues-refresh"]').click();
  await h.run('sidebarChangeIssueFilter(__entry, { state: "closed" })');
  await settle();
  assert.match(listText(h), /Closed ones/);
  give(listed('Open ones, late', Date.now()));
  await settle();
  assert.match(listText(h), /Closed ones/);
});

test('a load that began before a Reload and ends after it does not replace its list', async () => {
  const gives = [];
  const h = setupSessionSidebar({ openGroups: ['tasks'], issues: { list: () => new Promise((resolve) => { gives.push(resolve); }) } });
  await settle();
  h.root().querySelector('[data-ssb="issues-refresh"]').click();
  await settle();
  assert.equal(gives.length, 2);
  gives[1](listed('Reloaded', 2000));
  await settle();
  gives[0](listed('Began first', 1000));
  await settle();
  assert.match(listText(h), /Reloaded/);
  assert.equal(h.entry.sidebarIssuesReadAt, 2000);
});

test('nor does one that fails after it', async () => {
  const gives = [];
  const h = setupSessionSidebar({ openGroups: ['tasks'], issues: { list: () => new Promise((resolve) => { gives.push(resolve); }) } });
  await settle();
  h.root().querySelector('[data-ssb="issues-refresh"]').click();
  await settle();
  gives[1](listed('Reloaded', 2000));
  await settle();
  gives[0]({ enabled: true, ok: false, message: 'gh did not answer in time.' });
  await settle();
  assert.match(listText(h), /Reloaded/);
});

test('nothing is asked for while the group\'s own load is under way', async () => {
  let asked = 0;
  const h = setupSessionSidebar({ openGroups: ['tasks'], issues: { kept: () => { asked++; return new Promise(() => {}); } } });
  await settle();
  await refocus(h);
  assert.deepEqual([asked, h.calls.issueLists.length], [1, 0]);
});

test('the message of a Reload that failed stays until something newer was read', async () => {
  let fail = false;
  let kept = null;
  const h = await open({ issues: { list: () => (fail ? { enabled: true, ok: false, message: 'gh is not logged in here.' } : listed('Mine', Date.now() - 1000)), kept: (p, q, shown) => (shown && shown.readAt >= kept?.readAt ? null : kept) } });
  kept = listed('Mine', Date.now() - 1000);
  fail = true;
  h.root().querySelector('[data-ssb="issues-refresh"]').click();
  await settle();
  await refocus(h);
  assert.match(listText(h), /not logged in/);
  kept = listed('Read elsewhere', Date.now() + 1);
  await refocus(h);
  assert.match(listText(h), /Read elsewhere/);
});

test('a changed remote reads again at once, however fresh the list on screen is', async () => {
  let kept = null;
  let answer = listed('Mine', Date.now());
  const h = await open({ issues: { list: () => answer, kept: (p, q, shown) => (shown && shown.source ? kept : null) } });
  const base = h.calls.issueLists.length;
  kept = { moved: true };
  answer = null; // the user is away: main declines
  await refocus(h);
  assert.equal(h.calls.issueLists.length, base + 1);
  assert.equal(h.calls.issueLists.at(-1).background, true);
  assert.match(listText(h), /was changed/);
  answer = { enabled: true, ok: false, message: 'glab is not logged in here.' };
  await refocus(h);
  assert.equal(h.calls.issueLists.length, base + 2);
  assert.match(listText(h), /not logged in/, 'never the other repository\'s list');
  await refocus(h);
  assert.equal(h.calls.issueLists.length, base + 2, 'and the 2 minutes hold again');
});

test('an older list handed over while the user is away is not drawn over a later failure', async () => {
  let answer = listed('Mine', Date.now() - 2 * OLD);
  const h = await open({ issues: { list: () => answer } });
  answer = { enabled: true, ok: false, message: 'gh is not logged in here.' };
  h.root().querySelector('[data-ssb="issues-refresh"]').click();
  await settle();
  h.entry.sidebarIssuesReadAt = Date.now() - OLD;
  answer = { ...listed('Mine', Date.now() - 2 * OLD), held: true };
  await refocus(h);
  assert.match(listText(h), /not logged in/);
});

test('a group that opens takes a fresh kept list and reads nothing; an old one stays when the read fails', async () => {
  let h = await open({ issues: { kept: () => listed('Read elsewhere', Date.now() - 60 * 1000) } });
  assert.match(listText(h), /Read elsewhere/);
  assert.equal(h.calls.issueLists.length, 0);
  h.root().querySelector('[data-ssb="refresh"]').click();
  await settle();
  assert.equal(h.calls.issueLists.length, 1, 'Reload reads');
  assert.match(listText(h), /First/);

  const old = Date.now() - OLD;
  h = await open({ issues: { list: () => ({ enabled: true, ok: false, message: 'gh did not answer in time.' }), kept: () => listed('Read elsewhere', old) } });
  assert.equal(h.calls.issueLists.length, 1);
  assert.match(listText(h), /Read elsewhere/);
  assert.equal(h.entry.sidebarIssuesReadAt, old, 'so the next look reads again');
});

test('closing the group, hiding it and closing the sidebar each unfollow', async () => {
  let h = await open();
  h.slot('tasks').querySelector('.ssb-group').open = false;
  await settle();
  assert.equal(ops(h).pop(), 'unfollow', 'group closed');

  h = await open();
  h.run('sessionSidebarSetHidden(["tasks"])');
  assert.equal(ops(h).pop(), 'unfollow', 'group hidden');
  assert.equal(h.calls.issuesListener, null, 'and the subscription is given back');

  h = await open();
  h.run('sessionSidebarToggle("s1")');
  assert.equal(ops(h).pop(), 'unfollow', 'sidebar closed');
});

test('a tab out of view unfollows and, back in view with an old list, follows and reads again', async () => {
  const h = await open();
  h.element.classList.remove('visible');
  await settle();
  assert.equal(ops(h).pop(), 'unfollow');
  const base = h.calls.issueLists.length;
  h.entry.sidebarIssuesReadAt = Date.now() - OLD;
  h.element.classList.add('visible');
  await settle();
  assert.equal(ops(h).pop(), 'follow:focused');
  assert.equal(h.calls.issueLists.length, base + 1);
});

test('a hidden window (minimised) unfollows and a shown one follows again', async () => {
  const h = await open();
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, get: () => true });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  assert.equal(ops(h).pop(), 'unfollow');
  Object.defineProperty(h.w.document, 'hidden', { configurable: true, get: () => false });
  h.w.document.dispatchEvent(new h.w.Event('visibilitychange'));
  assert.equal(ops(h).pop(), 'follow:focused');
});

test('a destroyed tab unfollows: the teardown calls it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'terminal', 'terminal-manager.js'), 'utf8');
  assert.match(src, /sidebarUnfollowIssues\(entry\)/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), /sessionSidebarActiveChanged\(\)/);
});

test('a notice for the followed project and query asks for the issues alone, from main\'s cache', async () => {
  const h = await open();
  const base = h.calls.issueLists.length;
  const tasks = taskReads(h);
  h.calls.issuesListener({ projectPath: '/other', query: QUERY });
  h.calls.issuesListener({ projectPath: '/p', query: { state: 'closed', assignee: false, author: false } });
  await settle();
  assert.equal(h.calls.issueLists.length, base, 'another project or query is not ours');
  h.calls.issuesListener({ projectPath: '/p', query: QUERY });
  await settle();
  assert.equal(h.calls.issueLists.length, base + 1);
  assert.equal(h.calls.issueLists.at(-1).force, false);
  assert.equal(taskReads(h), tasks);
});

test('the refresh control is a styled head button and reads only the issues, forced', async () => {
  const h = await open();
  const btn = h.root().querySelector('[data-ssb="issues-refresh"]');
  assert.ok(btn && btn.classList.contains('ssb-head-btn'), 'the existing button style');
  assert.equal(btn.getAttribute('aria-label'), 'Reload the issues');
  const base = h.calls.issueLists.length;
  const tasks = taskReads(h);
  btn.click();
  await settle();
  assert.equal(h.calls.issueLists.length, base + 1);
  assert.equal(h.calls.issueLists.at(-1).force, true);
  assert.equal(taskReads(h), tasks, 'no task read');
  assert.ok(h.root().querySelector('[data-ssb="issues-refresh"]'), 'the control is still there after the redraw');
  assert.match(h.root().querySelector('.ssb-issue-list').textContent, /First/);
});

test('the sidebar Reload reads the issues forced, as before', async () => {
  const h = await open();
  h.root().querySelector('[data-ssb="refresh"]').click();
  await settle();
  assert.equal(h.calls.issueLists.at(-1).force, true);
});

test('a filter change that moves the query follows under the new query', async () => {
  const h = await open();
  await h.run('sidebarChangeIssueFilter(__entry, { state: "closed" })');
  await settle();
  const last = h.calls.issueFollows.filter((f) => f.op === 'follow').at(-1);
  assert.equal(last.query.state, 'closed');
});

// #897: past the cap, the text is searched by the forge too, once per text, and the finds join the list.
function capped(projectPath, query) {
  const base = { enabled: true, ok: true, provider: 'GitHub', limit: 100, total: 943, next: 'page2', query, supports: { state: true, assignee: true, author: true } };
  if (query && query.search) return { ...base, total: 1, next: null, issues: [{ number: 500, title: 'A crash far back', labels: [], author: 'a', state: 'open' }] };
  return { ...base, issues: Array.from({ length: 100 }, (_, i) => ({ number: i + 1, title: `Issue ${i + 1}`, labels: [], author: 'a', state: 'open' })) };
}
const typeIssueText = (h, text) => {
  const input = h.root().querySelector('.ssb-issue-search');
  input.value = text;
  input.dispatchEvent(new h.w.Event('input', { bubbles: true }));
};

test('a capped list asks the forge to search the text after a pause, and shows what it found', async () => {
  const h = await open({ issues: { list: capped } });
  const base = h.calls.issueLists.length;
  typeIssueText(h, 'cr');
  const typed = Date.now();
  typeIssueText(h, 'crash');
  assert.equal(h.calls.issueLists.length, base, 'nothing while typing'); // looked at before any timer can run
  await until(() => h.calls.issueLists.length > base);
  assert.ok(Date.now() - typed >= 350, 'the pause of 400 ms, less what a timer may be early');
  const searches = h.calls.issueLists.slice(base);
  assert.deepEqual(searches.map((c) => c.query.search), ['crash'], 'one search, for the last text');
  assert.equal(searches[0].query.state, 'open', 'with the list\'s own query');
  assert.ok(h.root().querySelector('.ssb-issue-list').textContent.includes('A crash far back'));
  assert.match(h.root().querySelector('.ssb-issue-count').textContent, /1 more found on GitHub/);

  // A refresh of the same list (main's timer told the window) keeps the search: it is not followed.
  const before = h.calls.issueLists.length;
  h.calls.issuesListener({ projectPath: '/p', query: QUERY });
  await new Promise((r) => setTimeout(r, 500));
  await settle();
  const after = h.calls.issueLists.slice(before);
  assert.ok(after.length >= 1 && after.every((c) => !c.query.search), 'the list is read again, the search is not');
  assert.match(h.root().querySelector('.ssb-issue-count').textContent, /1 more found on GitHub/, 'and its finds stay');
});

test('a list below the cap is searched here only', async () => {
  const h = await open();
  const base = h.calls.issueLists.length;
  typeIssueText(h, 'first');
  await new Promise((r) => setTimeout(r, 500));
  await settle();
  assert.equal(h.calls.issueLists.length, base);
});
