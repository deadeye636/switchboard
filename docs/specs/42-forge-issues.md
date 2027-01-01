# 42 — A project's GitHub and GitLab issues in Tasks & notes

Issues #816, #830 (the filters) and #1004 (the pages and the total). Status: **built**. The code is `src/app/forge-issues.js`; the views are
`src/renderer/views/tasks-view.js` and `src/renderer/session/session-sidebar.js`, with their shared pure half in
`src/renderer/views/tasks-logic.js`.

## What it does

A project's Tasks & notes view lists the project's issues in a group of their own, marked read-only, open ones unless
the filter says otherwise. The group appears only in the project scope of that view, because a session's view is about
that session. The session sidebar (spec 43) lists them too, under its Tasks & notes group. Main holds one answer per
project and query for 30 seconds, shared by both views and every window. Nothing is written back to the forge and
nothing goes into the tasks table. A list stays in memory and is never stored; the filter is (see "Filters").

## Decided by the owner (2026-11-06)

- **E2:** the `gh` and `glab` CLIs, not REST with a token of our own. There is no token handling here. The cost is that
  the CLI must be installed and logged in.
- **E3:** a group of its own, so that read-only stays recognisable.
- **Off by default.** It starts a CLI that talks to a server, so a user has to ask for it.
- **The binary paths are global only**, because a path belongs to the machine. Active state and provider cascade from
  global to project. The remote is chosen per project.

## How a list is reached

1. The cascade says whether the feature is on. If not, no process starts.
2. `git remote get-url <remote>` names the repository. A remote name that could read as a flag reaches no process.
3. `parseRemoteUrl` takes the host and path and drops any credentials in the URL. A local path is no hosted repository.
4. `forgeProvider` decides, and `auto` decides from the host. A self-hosted name that says neither gets a message
   asking for a choice rather than a guess.
5. The CLI runs with `-R` and **without the project as its working directory**. On Windows the search for a bare `gh`
   looks in the child's cwd before `PATH`, so a repository holding a `gh.exe` would have it run when the view opens.
   This was reproduced under node and Electron, and only with `NoDefaultCurrentDirectoryInExePath` unset, which is why
   a shell started by an agent harness can hide it.

Each way of having no list has its own message: no remote, no provider, a missing CLI, a missing login, a `.cmd` or
`.bat` path, a relative path, a path or project on a foreign network share, no answer in time, output that does not
parse.

## Choices worth keeping

- **Asked when the view or the sidebar's group opens (the group not while the kept list is fresh, #992), on a refresh, and — only for an open, visible session-sidebar
  group — on a timer (#882, below).** The original rule was "never on a timer", because a CLI start and a server request
  per project per interval would be paid whether anyone looks or not. The owner replaced it on 2026-11-17: with a
  manual refresh control beside it, the automatic one can be slow, and it runs only for a list someone can see. The
  Tasks view has no timer.
- **`execFile`, never a shell.** On Windows a `.cmd` shim cannot start without one, so a configured one is refused by
  name. One found on `PATH` is not seen at all, and the message says "not found as an executable".
- **The test control runs the saved path**, and its handler takes only a provider id.
- **The binary paths do not travel in a settings import.** A file must not choose what runs when a view opens, which is
  the reason `externalMcpServers` is dropped too. An export still carries them.
- **The description is plain text.** Issue text is foreign. Rendering it as Markdown would also let an image in an issue
  make the app fetch from another host. A link in an issue is opened only through the card's own button, and only an
  http or https URL gets one.
- **100 issues per page, and the next page only on a click** (#1004, "Pages and the total" below). Until #1004 the first
  100 were all there was, and the count said `100+`. Until #830 the list held open issues only; the state is now a filter.

## Pages and the total (#1004)

- **The count is the forge's.** `100 of 943 closed`: read so far, and every issue of the filter. With a text entered and
  issues nobody has read it says `3 found in 100 of 943 closed`. Where the forge names no total it stays `100 of 100+`.
- **"Show more" reads on.** It shows the rows already read first. When those are used up it asks main for the page after
  them, one CLI start each, and never ahead of the click. The button says `Loading…` and is off meanwhile. A page that
  cannot be read leaves the list, says why, and the click can be repeated. With a text entered nothing is paged, because the
  forge's own search covers the rest (#897).
- **Label and order are part of the query**, or they would hold only for the pages read: "Oldest" used to show the oldest of
  the newest 100. Main's cache and the refresh timer therefore go by them too. While another label or order is read, the
  issues held stand in, filtered and ordered in the window, and the count says `reading…` (`issuePreviewOf`).
- **The label choice has the project's own labels**, the first 100, with those of the issues read.
- **GitHub: `gh api graphql`**, because `gh issue list` has no page and says no total. One call answers the rows, the total,
  the cursor of the next page and the project's labels. The two "me" toggles and the text go through the GraphQL search:
  `filterBy: { createdBy: "@me" }` answers 0 issues without an error, and `assignee: "@me"` is refused. The search hands out
  1000 rows at most; its total is right beyond that, and the list says so at its end.
- **A renamed GitHub repository.** With the old name in the remote GitHub still answers the list, but its search finds nothing
  and says no error. Every answer therefore carries the repository's name of today; a search that went by another one is
  asked once more, and main remembers the name until the app ends.
- **GitLab: `glab api -i projects/:id/issues`**, whose headers carry the total and the next page. Above 10,000 issues GitLab
  leaves the total out, and `issues_statistics` answers it with a second call. The labels are one more call per project,
  kept until a Reload.
- **Main keeps first pages only.** A later page belongs to the window that asked (`options.after` of `forge-issues-list`, the
  `next` of the page before), so an answer never carries more than one page over IPC.
- **A refresh reads the first page and keeps the later ones** (`mergeIssuePages`). The fresh page is the truth for its own
  stretch; what comes after its last issue stays. Where that cannot be right the list starts over at the fresh page: the
  pages and the total disagree, or so much is new that the fresh page does not reach down to where the list held began. A
  Reload always starts over.
- **Pages counted from the top move.** GitLab's pages and those of GitHub's search are numbers, not places: when an issue
  leaves the list, every later one moves up, and the next page would begin behind some nobody has read. The list keeps
  where its pages began (`starts`), sees the move in the total, and reads the page before again (`issuePageAt`). One click
  reads six pages at most. GitHub's own list has a cursor that names a place and needs none of this.
- **Cost, measured** in the demo instance with this repository's 943 closed issues, all pages loaded (2027-01-01). A page took
  1 to 7 s, nearly all of it `gh` and the network, and no page brought a long task in the window. Main's event loop was held
  for at most 21 ms per page, process starts included. In the Tasks view the longest redraw after a keystroke was 43 ms.
  In the sidebar a keystroke took at most 19 ms and a refresh 7 to 16 ms, 40 ms the first time. What keeps it there: a click or
  a refresh draws only the rows that are not on screen as they should be (`sidebarDrawRows`), a row out of view has no
  layout (`content-visibility`), a card's description is drawn when it is opened, and each issue's text is folded for the
  search once. Drawing all 943 sidebar rows from scratch takes 40 to 70 ms; that happens only when the group is opened again
  with that many rows shown.

## Filters (#830)

Decisions are on the issue (three comments of 2026-11-09). What was built:

- **Hybrid.** The state (open, closed, all), the two toggles "Assigned to me" and "Opened by me" and, since #1004, the label
  and the order go to the forge, because a list is read in pages and an issue on a later page never reaches a local
  filter. The free text filters what was read, in the window.
- **The free text is words (#950).** Every word has to occur, in any order, ignoring case, in the number, title, labels,
  author or description (a task: title, project and session name, note, quote). The Tasks view and the sidebar share
  the rule (`issueMatchRank` and `taskMatchRank` in `src/renderer/views/tasks-logic.js`). Until then the whole text was
  one substring, so "sidebar search" did not find "Search in the sidebar".
- **While there are issues nobody has read, the forge searches the text too (#897).** When the free text holds two
  characters or more, the Tasks view and the session sidebar ask main once per text, 400 ms after the last keystroke,
  for the same query plus `search`. GitHub gets it as the last words of the search, after the fixed ones, so an unclosed quote
  cannot swallow those; GitLab as `search` with `in=title,description`. It is always the value of a named field, so a text
  that starts with a dash is no flag; control characters are dropped and the text is capped at 200 characters
  (`normalizeQuery`). The loaded issues are filtered at once as before; what the forge found and was not among them joins
  the list, filtered by the label only, because the forge matched the text by its own rules (GitHub search syntax,
  GitLab's word search). The count then says `· searching GitHub…`, `· N more found on GitHub`, `· nothing more on GitHub` or
  that the search failed, and `(100 of 131 matches read)` when the search found more than its one page. A search is its own
  answer in main's cache, is never followed by the refresh timer and does not restart a followed list's clock. Once every
  issue was read nothing extra runs. Nothing is stored (the rejected alternative was a local store of every issue).
- **An issue of another repository** comes up when the text names one (`repo:owner/name`, GitHub only). It is shown, inserted
  and copied as `owner/name#12`, opens its own page, and has no preview, because that reads by number from this project's
  repository (#1004; until then two rows with one number answered as one).
- **The two toggles.** GitHub's search knows `assignee:@me` and `author:@me`. GitLab takes `scope=assigned_to_me`; one scope
  holds only one of the two, so "Opened by me" goes by `author_username` and first reads the name with `glab api user
  --hostname <host>`, once per binary and host. Without a name the answer says `supports.author: false`, no author is sent,
  and the toggle is not drawn; a toggle stored as on stays visible, pressed, so it can be switched off. The reload
  button reads the name again, which picks up a login or an account switch made in a terminal.
- **One cache, in main.** `listIssues(projectPath, query, { force })` holds one answer per project, query, remote,
  provider and binary path for 30 seconds. A failed answer is held only while it is in flight. The sidebar's own
  renderer-side cache went away.
- **The last good list outlives those 30 seconds** (#992), at most 50 of them, each with the time its read began (`readAt`).
  `forge-issues-kept` hands it to a sidebar and starts no CLI, so a session switch does not bring back an older list than the one just
  seen. Before that each sidebar went by its own last read. A sidebar names the list it shows and gets only a newer one, or
  the word that the remote or the provider was changed since; it then drops its list and reads at once. A search is not kept.
- **What a sidebar draws is checked when it arrives:** an answer for another project or filter than the current one is dropped, and
  an answer whose read began earlier never replaces one that began later.
- **The filter is stored per project, in a row of its own**: `forgeIssueFilter:<owner>`, `<owner>` being
  `settingsOwnerPath`, so a worktree shares its project's filter. It holds state, the two toggles and the label; the
  free text is never stored. It is not in the `project:<path>` blob, because the project settings window replaces that
  blob on Save and would erase a key it does not show, and every write there rebuilds the project list.
  `docs/settings-reference.md` has the shape.
- **A change writes only the changed field**, merged in main (`merge-setting`), so a window holding an older copy
  cannot write it back over another window's change.
- **Both views in one window follow each other** through a window event. Another window reads the row the next time its
  list loads; there is no live push across windows, because the only broadcast there is reruns every window's global
  settings for a click on a filter.
- **The count reads "N of M"** (see "Pages and the total"). A closed issue carries a "Closed" mark whenever the list can hold one.
- **The label choice** offers the project's labels and those of the issues that were read; a stored label neither carries
  stays on offer so it can be taken back.
- **In the sidebar** a text field and a "Filter" button hold the row; the button opens a popover with the state, the
  label and the toggles, and Escape closes it. The project view shows all of them in one row, with a text field of its
  own (the tasks' field filters the tasks only).

## The sidebar's bar, order, preview and forge pages (#874)

- **One bar under the group's headline.** The text field filters the local tasks and the issues alike; the "Filter"
  button and its popover (state, label, the two toggles) are issue-only and appear only while issues are on. With
  issues off the bar holds the text and the order for the tasks.
- **An order** beside the text: newest, oldest, recently updated, least recently updated (the modes of `sortTasks`),
  for both lists. It is stored as `sort` in the same `forgeIssueFilter:<owner>` row, so it is kept per project like the
  filter. The list now asks for each issue's creation time too (`createdAt`, `created_at`).
- **While a text is entered, the closest matches come first (#950)**: number and title, then labels and author, then the
  description (a task: title, then project and session name, then note and quote), each group in the chosen order. A row
  that needed the long text says `in description` or `in note`. What only the forge's own search found stands last
  (`rankedIssueRows`). The Tasks view keeps its own order, and its cards show the text.
- **The field has a ×** while it holds text (#950). × and Escape empty it and keep the caret there; with the field empty,
  Escape closes the filter popover as before.
- **30 rows per list, then "Show more" (#950).** The global setting `sessionSidebarTaskRows` (5 to 200) holds for the
  tasks and the issues, each list on its own; "Show more" adds as many again and moves the caret to the first new
  row. Another text, filter or order starts over, a refresh does not. The other sidebar groups keep their fixed 30. Issues
  are read 100 at a time, and "Show more" reads the next ones when its rows need them (#1004). The Tasks view draws 100
  cards and adds 100 per click.
- **A preview** hover button on an issue row (the click still inserts the issue id). It reads one issue with its
  comments on the click, never ahead of it — `forge-issue-read`, `readIssue(projectPath, number)`: gh `issue view
  --json`, GitLab two `glab api` GETs (the issue and its notes, system notes left out), because `glab issue view
  --output json` documents no comments. The issue is
  drawn as Markdown (`issuePreviewMarkdown`), read-only.
  - **It opens in an overlay (#950)**, `src/renderer/session/issue-preview-dialog.js`: a control dialog that shows at once
    and fills when the read is done, or says why it failed. Escape, a click outside and × close it, and the caret goes
    back to the row. Until then the preview was a tab, which is a lot for a quick look.
  - **"Open as tab"** shows the same text in the session's preview, for reading it beside the terminal, as a text with
    no file behind it (`openTextInPanel`: nothing watched, no path shown, no external open). A read-only preview cannot
    switch to the Live editor, which resolves `file:` images.
  - **Its Markdown is someone else's**, so both go through `foreignMarkdownHtml` (`src/renderer/views/viewer-panel.js`).
    While it is sanitized, every address that is not an http(s) link or a `data:image/` source is dropped
    (`dropForeignAddress`): a protocol-relative `//host/share` image would otherwise be a network path in the app's
    `file:` document. A link opens in the browser in a detached window too (`src/app/external-links.js`); until #950 it
    replaced the app there. `style`, `class` and `id` go too (#950), or a text could wear the app's own look or pass for a
    dialog.
- **The forge's own pages** as two icons with a tooltip in the issues' subhead: the issue list and a new issue. The
  URLs are built in main from the parsed remote (`web` in the list answer; GitHub `/issues`, GitLab `/-/issues`) and
  opened in the browser. A project without a known forge has neither.

## Keeping an open list fresh (#882)

Decided by the owner (2026-11-17, issue comments); what was built:

- **When it runs.** The session sidebar's Tasks & notes group follows only while it is open and not hidden, its sidebar
  in view (not another tab or a grid card), the window not hidden or minimised and issues on. Anything else
  unfollows, so nothing starts for it. **5 minutes** when the window has focus and this is the active session
  (`focused`); **15 minutes** when it is shown but the window is unfocused or another session is active (`visible`).
  The user being away (`presence.js` `isUserAway`) pauses it. On becoming visible or active (tab or session switch,
  window focus, window shown) the sidebar first takes the project's last good list, when that is newer than its own (#992), and
  reads again only when that is older than **2 minutes** too, whichever session read it. A group that opens does the same; when
  its read fails, the kept list stays and nothing says so. A Reload in one sidebar is not announced to another one in view:
  that one takes the list when it becomes active or with the timer.
- **What this does not see:** a change on the forge that nobody has read yet shows with the next read.
- **After a failed read** the interval doubles (5, 10, 20, 30), capped at **30 minutes**; a good read starts over. A
  failed timed read does not touch the list on screen: nothing is pushed, the last good list stays. A manual read shows
  its failure as before, until something newer was read.
- **Refresh controls.** A new button in the issues subhead reads only the issues, forced (it skips main's 30 s cache);
  the sidebar's own Reload still reloads every open group, forced. Both restart the clock: main notes every real read
  of a followed list (`noteRead`), whoever asked.
- **One timer per project and query, in main** (`src/app/forge-issues-follow.js`, built by `forge-issues.js`). Followers
  say their tier; the fastest live one decides the interval. The timer reads once through the ordinary
  cached path (NOT forced: an answer under 30 s old, or a read still in flight, serves it, so a tick and a window's
  own re-read never start two lists, whichever comes first) and sends `forge-issues-updated` { projectPath, query } to
  each window that follows; the window asks the list again without `force`, and main's cache answers. What a tick costs:
  one read of the first page, however many pages a window holds (#1004); on GitLab the cached user name and labels are kept
  (only the Reload buttons look them up again). Two sidebars, in one window or two, share that one start. A
  re-read the window makes on its own (tab or layout change, focus, a different active session; only the session that
  became active) carries `background`: main declines it while the user is away and answers what it holds, or nothing.
  A failed read counts as one failure however it failed. Same follow/unfollow
  shape as the Changes group (spec 47): the subscription belongs to the window and ends on unfollow, on `destroyed`
  and on a main-frame navigation; timers are unref'd and `stop()` runs before `closeDb()`. Channels
  `forge-issues-follow` / `forge-issues-unfollow`, preload `forgeIssuesFollow` / `forgeIssuesUnfollow` /
  `onForgeIssuesUpdated`.
- **Away is checked when the timer is due, not by polling presence.** A due timer that finds the user away starts
  nothing and looks again a minute later (a timer tick, no CLI); it reads at the first look after the return, which
  counts as "older than 2 minutes". A window's follow call on focus also re-arms it at once.
- **No new setting**: the intervals are fixed by the owner.
- **Not done:** the Tasks & notes view in the project scope has no follow and no timer; a second window shows the
  result of main's read the way any window does, through the notice.

## Measured

`gh` 2.103 against this repository: `issue list --json number,title,labels,author,updatedAt,url,body` answers the shape
`FORGES.github.fromRow` reads, with no working directory given. GitHub Enterprise, with or without a port, was not
measured.

`glab` 1.126 against a public project on gitlab.com: `issue list -R <url> --output json` answers the shape
`FORGES.gitlab.fromRow` reads. Its failure text can start with the bare word `ERROR`, so the reason is taken from the
next line. A self-hosted GitLab is measured below (#830).

For #830, against this repository through the app (2026-11-09): `gh --json …,state` answers `OPEN` / `CLOSED`;
`--state closed`, `--state all` and `--author @me` filter as documented. A second ask inside the cache window answered
in about 3 ms against about 0.9 s for a CLI start. The flags of both CLIs were read from their local `--help`.

For #830 on GitLab (2026-11-10): `glab` 1.126 against a project on a self-hosted instance (HTTPS on the default port,
nested group path), in an isolated demo instance, read calls only. Every query the app sent returned the same count as
the same `glab issue list` run by hand: open, `--closed` and `--all` (the last two at the 100 cap, shown as `100+`),
`--assignee=@me`, and `--author=<name>` with the name from `glab api user --hostname <host>`, on its own and with
`--all`. In the Tasks view the label and text filters narrowed the list read to the expected counts, alone and
together; the Closed badge marked exactly the closed rows under "Closed" and "Open and closed" and none under "Open";
state, label and both toggles were back after the view was reopened, the text was not. The session sidebar was not
driven against this project (it would have meant starting a CLI in it); it shares the query and the stored filter with
the Tasks view and was clicked against GitHub at #830.

For #874 against this repository (2026-11-13): the list now asks `--json number,title,labels,author,createdAt,updatedAt,url,body,state`.
`gh issue view <n> -R <repo> --json number,title,state,labels,author,url,body,createdAt,comments` answers each comment
as `{ author: { login }, body, createdAt, … }`; an issue without comments answers `comments: []`. The sidebar bar, the
order, the preview of an issue with its comments and the two forge pages were clicked in an isolated demo instance
whose test project carried this repository as its remote (read calls only).

For #950 (2026-12-23), in an isolated demo instance with this repository as the test project's remote: the search, ×,
Escape, "Show more", the setting applied from the settings window, and the overlay with its three ways to close and "Open
as tab" were clicked. The list was below 100 issues, so the forge's own search was covered by tests only.

For #1004 (2027-01-01), read calls only. GitHub: this repository, every page of its 943 closed issues, in the demo instance.
GitLab: a public project without a login, and a project of 1377 issues on a self-hosted instance with one, both through the
app's own read path. There every page was read, each issue once; the totals agreed with `issues_statistics` for open, closed,
all and both "me" toggles, and for eight labels with what was counted in the pages. A page took about 1.4 s. The single
read answered too (#874).

## Known gaps

- `forge-issues-list` and `forge-issue-read` take a project path from the window and do not check it is a registered
  project. They refuse a foreign network path, and a local one only ever reaches `git -C` and a read.
- The preview reads at most 100 comments (`COMMENT_LIMIT`; GitLab one page of 100 notes, system notes dropped after the
  read) and does not say when an issue has more.
- Since #1004 the GitLab list goes by `--hostname` like the single read, so an instance under a sub-path or a port is not
  measured. The statistics call answers the same total as the list, but a project above 10,000 issues, which needs it, was
  not at hand.
- The same goes for an instance over plain http: the list no longer hands the CLI a URL, so the CLI's own setting for the
  host decides the protocol.
- An issue that was closed on a later page stays on screen after a refresh until a Reload, unless the total gives it away.
- Counted pages in the two ascending orders: an issue that leaves while another one joins at the end keeps the total, so the
  move is not seen and one issue can be missing until a Reload. The same for GitLab above 10,000 issues, whose later
  pages say no total.
- A filter change in one window shows in another window only when that window's list next loads (see "Filters").
- `glab api user --hostname` with a host that carries a port was not measured (the self-hosted host measured at #830
  runs on the default port).
