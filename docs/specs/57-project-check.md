# 57 — Project check

Issue #964. Status: **stage 1 and the small version of stage 2 built**: the measuring half (`src/backends/context-files.js`, the `contextFiles` hook of Claude
and Codex, `src/app/project-check.js`) and its page (`src/renderer/views/project-check-view.js`), and one session that judges and applies ("The run, as built"). The formats and numbers below are in
`docs/backend-formats.md`, "What each CLI loads from files".

## What it is for

A project's instruction files, rules, skills and agents grow, go stale and cost context in every session. Until now the way to look
at that was a long hand-written prompt whose answer cannot be compared with the last one. The project check does it in two halves:
the app measures what needs no model, and one session judges the rest and reports findings the user can pick from.

| ID | Check | Done by | State |
|---|---|---|---|
| C1 | Size: what loads at the start and what on demand, and the limits of each CLI | app | built |
| C2 | Paths, links, npm scripts, imports and hook scripts that lead nowhere | app | built |
| C3 | Passages that stand more than once | app finds, session judges | built |
| C4 | Skills and agents: overlapping, unclear description, work handed to agents that one session does itself ("not seen in use" is planned) | session | built |
| C5 | Contradicting or outdated instructions, and rules a linter or formatter of the project already enforces | session | built |
| C6 | Agents and skills fit the stack and the work | session | built |
| C7 | Docs, plans and issues: two sources of truth, stale state | session | built |
| C8 | Compared with the current state of the art, with source and date | session with web search | planned, off by default |
| C9 | An external project, given by URL | session, on its own | planned |
| C10 | Way of working: a plan, a report, a check round, an issue or a confirmation for every small thing | session | built |

## Decided by the owner

- **D1** Global and project files are both checked. A change to a global file is confirmed on its own.
- **D2** Neutral from the start, Claude and Codex first.
- **D3** Three stages: measuring, judging, then C8 and C9. Each can ship alone.
- **D4** One session per run, which also applies what the user accepted. The next run starts a new session.
- **D5** A CLI's own audit is used where there is one (Claude's `/doctor prompt-audit`), not rebuilt.
- **D6** A missing agent, skill or folder is no finding; a finding names the problem it causes in this project. "Nothing to do" is a
  result. Nothing is applied automatically.
- **O3** The check belongs to the project: opened from the project's row in the sidebar, shown as a view in the main window.
- **O4** Runs on the GUI backends of Claude and Codex first.
- **O5** The backend's read-only mode while judging, lifted when the user applies, plus a comparison of file hashes.
- **O6** Backend, model and effort are chosen before the start, prefilled from the project's settings, then from the last choice.

## Measuring, as built

**Who knows what.** Which files load, when and up to which size is a CLI's grammar, so it is the backend's answer: `contextFiles({
projectPath, model })` on the descriptor, async, or `null` to decline. The answer's shape is in the header of
`src/backends/context-files.js`. The core adds up and looks inside the text. It holds no file name, no limit and no backend id; a limit
reaches the page as a flag with a finished sentence. Pi, Hermes and agy decline for now, and the answer says so by name.

**A flag has one of three levels.** `limit`: over a size at which the CLI cuts or skips. `depends`: over it only with some models, because
no setting names the model. `advice`: over a recommendation in the CLI's guide.

**Three ways to load.** `always` is in the context from the first request. `on-demand` comes in when a matching file is touched. For `listing`
(a skill, a command, an agent) only the name and the description are there from the start; both figures are kept.

**Tokens are characters divided by four**, the rule the session flow uses, and always called an estimate. German text and code run higher.

**C2 prefers silence to a false alarm.** A list with wrong hits is ignored after the second one. So a path counts as a claim only with a folder, an
extension and plain characters; globs, placeholders, host names and naming patterns are not claims, nor is a path inside a code block. A path is
there when it exists beside the file, from the project root, or as the end of any file's path in the project ("`shell/x.js`" for a file further
down), and when the ignore file names it, because a generated file may be absent today. A package's file (`lodash/fp.js`), a scoped name and a
two-part name ending in `.js` whose folder does not exist (`vercel/next.js`, a repository) are no claims either; the price is that a missing
`lib/x.js` goes unreported when `lib` is gone too. An npm script counts as there when any package in the project defines it, and in a sentence
only what is clearly a name is taken for one. An import inside an HTML comment is passed over; what Claude does there is not documented. A global file speaks about every project, so only its links and its paths under the
home folder are checked, and those only in files that load by themselves: a skill may name a file its own run creates.

**A hook whose script is gone** is reported by C2 with the settings file and the line, or without a line when the file writes the command in another way
(an escaped character). Which files hold hooks is the backend's answer: for Claude the
user's and the project's settings, for Codex `hooks.json` and `[hooks]` in `config.toml`, of the user and, once the project or its repository root is trusted, on the way down to
it. Looked at is only what a command surely starts: the script itself, or the file given to a known interpreter, in the first command of the line. So a
command that checks for its script, changes the folder or names a file as an argument is never reported; the price is that a script behind an `&&` or
started through another tool (`npx tsx`, `uv run`, `source`) is not found. A path with an unknown variable or a wildcard is no claim, nor is a bare name. A relative path is judged for a project's own hooks only, because
hooks run from the session's folder. At most 200 hooks of a file are looked at, and the notes say when there are more. Hooks of a plugin, a skill or an
agent are not looked at, nor is the policy file.

**The share of the context window** stands beside a CLI's total. The window is that of its newest session in the project, asked through the
sidebar's own figures (spec 56), so the two never disagree. Where that session's window is not known, or there is none, no share is shown. No threshold is
drawn, because the share alone does not say what is too much.

**C3 compares runs of three words.** Two passages of at least twelve words are the same when 60 % of the shorter one's runs stand in the other.
At least one copy has to load at every start. It is asked per CLI, because two CLIs never load each other's files, and not for the text of skills,
agents and commands. A match shows the first 240 characters of the passage. An exact repeat is found in any number of files, a near one only while its wording stands in at most 40 passages. It finds repeated text,
not a repeated meaning: the same rule in other words, or in two languages, is left to C5.

**A project's text does not lead the app anywhere.** Paths come from files the user may not have written. Before the check touches anything,
it follows the path link by link; one that ends on a network share that is not the project's own is left alone, because touching it can hand the user's
login to that host (`src/app/network-path.js`). Such a file, one over 4 MB and one that is not text are left out, and the notes say how many. An import
outside the project is read, as Claude does. The older listings behind the Settings pages do not have this check; the project check does not use them for
the project's own files.

**Bounds.** It runs in the main process and is capped by named constants. The file reads are asynchronous; the plugin list and the listing of skills
in the user's own folder is not, for Codex. C2 looks for at most 3,000 different references. In a project of more than 8,000 folders or 60,000 files nothing is reported as missing, and the answer says so.
Measured on three real projects with about 100 files for Claude: 0.5 to 0.7 s with the three run at once, the longest block of the event loop 11 to 15 ms once loaded.

## The page and the menu, as built

**The way in** is the "…" button of a project's row (`src/renderer/shell/project-menu.js`). Its menu also took over Project settings, Archive all
sessions and, for a missing folder, Change project path, which were buttons in the row. The price is one more click for those three. A row that
cannot be used is shown switched off with the reason. A worktree's row has no menu: its instructions and settings are the project's.

**The page** is a main-area view like Tasks and Bookmarks, and a pane tab in panes mode. It names no loader, so its tab stays in its window. It shows one CLI
at a time, picked on the card with its total; sizes, references, repeats and files below belong to that CLI. A reference therefore carries the
keys of the CLIs that load its file. What was measured shows as counts first, and each list opens on a click. Every measurement is fresh: nothing is stored, and
the button in the header measures again without losing the place.

**A click on a file** opens it in the editor from the settings, or in the system's default app. The app's own file panel belongs to a session, and there is
none here. The line is shown but not passed on, because the editor command takes only a file.

## The run, as built

**In proportion.** The check serves the work on a project and must not become the work (owner, 2026-12-28). A run therefore writes no plan and no
report, files no issue while it judges or applies, starts no subagents and no check rounds, and asks nothing per step. It hands over at most ten findings, and none is a good result.
It may not propose anything that makes the setup heavier, nor weaken a rule that protects data, secrets, money, production, commits or releases.

**One run is one session.** The page measures, then starts a session on the first backend that answers `checkProfile()` and can be launched
(`checkTargets`, `src/backends/review-targets.js`). The profile names the options that start it read-only, the permission modes it applies and records in, and the
launch options the user may set. Claude (GUI) is the only one so far: plan mode, then `acceptEdits` to apply and `default` to record or to be asked before each point. In plan mode Claude answers on Sonnet at the least (spec 39).

**Work handed to agents.** Rules that send planning, coding and small fixes to an orchestrator or a specialist date from weaker models: one session can do that work, and
every hand-over loses what it knows. The prompt asks for them as one finding, with what only those agents know moved first. An agent stays when it checks independently, works in parallel,
keeps large output out of the context, or guards data, money or production. Before the sentence was in the prompt, a run on a project with fourteen mandatory agents reported what
followed from them and not the rule itself; with it, on a demo project (2026-12-28, `haiku`), the session dropped three of four agents, moved a fact only one of them held, and kept the one that checks amounts.

**The user sets how far it goes**, before the start and remembered with the run: which of the seven areas to look at, and what becomes of possible defects of the project
itself (owner, 2026-12-28). For those there is a switch, "File issues for defects found on the way":

| Switch | What the user sets | What happens |
|---|---|---|
| on (default) | from which level: severe, severe and medium (default), all; in which form: severe ones alone and the rest in one (default), one each, all in one | Those at or above the level are filed once nothing is left to apply. The ones below are listed and can be ticked |
| off | list them (default), or do not report them | Listed ones are filed only when the user ticks them, a severe one alone and the others together. Unreported ones are dropped |

A defect is `severe` (a wrong figure, lost or leaked data, a security hole), `medium` (something does not work and somebody will notice) or `minor`. Filing runs in the mode that asks, so a command still
shows its card. A run from before the switch keeps its old choice until the next start.

**The choice is the measure for the project's own rules.** A project may have a rule that every defect becomes an issue, and its owner may want that. The first prompt recommended the opposite, and a run
on this repository duly proposed to abolish such a rule. The prompt now names the user's choice as settled: a rule that has issues filed is no finding, in whatever number or form; one that forbids filing them is.

Nothing is repaired in passing. Before it files one, the session checks it in the code again and leaves out what is no defect or is intended. The project's own tracker and its rules apply.

**Findings arrive through a tool.** Only this session gets the group `check` (`src/servers/check-tools.js`): `reportFindings` and `reportResult`. It gets no other tool group of the app, whatever the switches say (#970): with browser, SSH or task tools on for every backend, a check would no longer only read. An older check that a newer one replaced is an ordinary session again when it is resumed. A finding
without title, file, problem, proposal, `effort`, `gain` or `helps` is refused in a sentence. What would have to
change outside the project (`byHand`) is shown for the user and kept out of the work. `files` names every other file the change edits; the page shows them, and one outside the project is refused.
The list is taken once: a second one would replace what the user is picking from. Calls are taken in the order they came, and only a wholly empty list gives way to a later one: a session sent the full list and an empty one at once, and the empty one won. A question needs a recommendation. Both carry `readOnlyHint`, and in plan mode Claude calls them without asking.

**Sorted by what it brings.** The session says for each finding how much (`gain`: high, medium, low) and by what (`helps`: prevents mistakes, faster work, less text), and whether the change is small or large
(`effort`). The app sorts and groups by that before it gives out the numbers, so they follow the page: quick and worth it (ticked), worth it but larger (not ticked), can wait (low gain, folded, not ticked).
There is no score: a number would claim a precision the judgement does not have.

**The page** (`src/renderer/views/project-check-run.js`) has one line per finding: the title, the gain, the area, the file and what it saves. The rest opens below it, and a ticked finding with a question starts open.
What lies outside the project stands apart; when every finding does, there is nothing to pick and the page says so. The way to apply stays at the lower edge while the list scrolls.
The page's head says where the check stands. A step is named for what is still to do, what happens now or what is done (Pick, Your pick, Picked), because "Picked" on the step that waits for the user read as stuck.
After applying, the lines carry the results. A run from before there were titles shows the first sentence of its problem.

**The parts keep one order** in every state (owner, 2026-12-28; before that the token figures changed places with the findings): the token figures of each CLI, then the step the user is at (the start form, the findings, or the
result), then what was measured, then the form for another run. The token cards say themselves what the ticked findings would take off, by the session's own estimates, and after applying the app's own figures before
and after. Once there is a run to read they are flatter.

**While the session works the page shows it**: a turning sign beside the sentence and at the step, how long the turn has run, and what the session is doing ("Reading docs/a.md"). The words come from the backend
(`doing` in its `checkProfile`), which reads the entries of the running turn (`activityOf` in `src/app/agent-rpc.js`); a command shows by its description, never by its text. The page asks once a second and only while it is in view.
A session that waits for the user says so instead, and nothing turns. The user answers on the page (owner, 2026-12-28: a question that showed only in the session's own tab was missed): a permission shows as the same card the
session has (`src/renderer/session/approval-card.js`), with the command or the change and the same answers; where the session's turn ended with a question, its words stand there with a field for the answer. A form of questions or a plan
is answered in the session, and the page leads there. The prompts tell the session to read and
search with its file tools, because every command stops the work for an approval. Filing defects is shown like the rest. "Stop" ends the turn: what was changed until then is listed and can be taken back, and defects whose filing was cut off are
offered again but not filed again by themselves, because the app does not know which issue already exists.

**Without a backend that can run it** the page names the one that could (`checkTargetsOff`), says which switch is off or, in the backend's own words, why its CLI cannot be used, and opens the backend settings. It follows a settings change by itself.

**The user decides once.** Findings are ticked on the page and the open questions are answered there, before anything is applied. Three ways to go on:
answer first, then work through (the default); by the recommendations without questions; or ask before each point. A finding about a file outside the project is
shown and cannot be ticked. A point that turns out wrong or unclear is skipped and named at the end.

**An accepted finding answers the question about its own file.** Claude asks for every file under `.claude/`, also in `acceptEdits`, and those are the files this is about. While
findings are applied, an edit of a Markdown file inside the project that an accepted finding changes (its `file` or one of its `files`) is allowed without a card, and so is the report. A file the proposal only mentions is not covered, nor is
a path that leads through a link, because the edit would land in another file. A deletion, a command, a settings file and a hook are still asked about, and so is an edit after which
a skill, command or agent holds a `!` command or another header than before, apart from its name, description and paths (`src/backends/claude-native/plain-edit.js`, which judges the file as it would be). Asked before each point, the session
never gets the mode that takes edits, so every edit shows a card: the user wanted to see each change. Only Claude's own protected-file check is answered (`decision_reason_type: safetyCheck`, measured on 2.1.358): an edit that a rule or a hook of the user's asks
about reaches the user, also when the check applies as well (`hook_asked`).

**The permission ends with applying**, however that ends: done, stopped, not sent, or replaced by a newer check. The session then goes back to the mode that asks before an edit, once, so a mode the user picks later stays.

**A path the session names is not touched before it is checked.** One that ends on a foreign network share, itself or through a link, counts as outside the project (`createReader`, `src/backends/context-files.js`).

**A defect is recorded once.** It is marked before the prompt goes out and freed again when the session did not take it; one the session names a second time is not listed again.

**After applying** the app measures again and shows the text of every session before and after; the session is told when it grew. Nothing is committed.

**What changed can be seen and taken back** (`src/app/check-changes.js`). Right before applying, the app copies the files the accepted findings name and the project's files its agents load. If a copy cannot be written, nothing is
applied. When the session's turn is over, each file is looked at again and its new state is copied too. The page lists every file that differs, shows the change, and takes it back per file or for all; what was taken
back can be put back again. No repository is needed, and a deleted or a new file is covered as well. A new file nobody named beforehand is found through the measuring or the list in `reportResult`, and
known to be new because the folders around the copied files were listed. A file the session changed without having named it before has no copy; it is named as such.

- A file changed again since is asked about first, and the answer counts only for the content it was asked about.
- When the app was closed in the middle, the changes are noted the next time the page is opened. What is there then may be the user's own work, so each of these files is marked and asked about
  before it is taken back, and a new file no finding named is left out of the list.
- Only plain files of up to 4 MB inside the project, none behind a link and none with a second name on the disk, checked again right before a write. An accepted finding about another kind of file is applied
  all the same, and the list says that this file has no copy.
- While the findings are applied, a change of the user's own to one of these files cannot be told from the session's.
- The copies lie in `check-changes/` in the data folder, those of the last applying per project. Older than 30 days they go at the next start or the next applying. A new check replaces the result, and with it the way back; the page says so.

**Keeping the changes closes a round** (owner, 2026-12-28: after applying, the findings nobody had picked could only be reached by a new check). "Keep the changes" says first what it means and then closes what was done: those findings leave
the list and stand in one folded line, and the copies are dropped, so nothing can be taken back there any more. Everything else can be ticked again and applied by the same session: what was not picked, what the session skipped, with
its note, and what was done to a file the user took back. Nothing is ticked by itself in a later round, because the user has decided about these once. A finding in a file that has changed loses its line number, and the token
figures start from what is measured now.

**A run that did not finish says so** (owner, 2026-12-28: the user must not take what is there for a result). When the session ends before its report, the head stands out and says it did not finish and that some of the
picked findings may be done, others half or not at all. The step is called "Not finished", and a notice says it where the page is not open. The app does not guess: each picked finding is marked "Not confirmed" and not ticked, and
stays so through later rounds until the session reports on it. When the changes are kept, the user says which of them are done; beside each one stands which of its files changed. Applied again, the session is told to look first what is there already.

**What is kept** is the last run of a project, as the settings row `projectCheck:<owner>` (`src/app/check-run.js`). There is no history and no comparison of runs.
The user can discard it, after a question that names what is lost: the findings, defects that were not filed and the way to take changes back. The files stay, and what was chosen for the check is kept for the next one.
A session that ends its turn without its report, or whose app was closed, leaves a stopped run; a late report still counts. Asked before each point, the session ends its turn with
a question: the run then waits, and nothing is answered for the user meanwhile.

**Not built from the plan:** the comparison of file hashes while judging (O5). The read-only mode is the CLI's.

Measured on a demo project with seven planted problems (2026-12-28, Claude Code, `--model haiku`): 20 s, all seven found, the protecting rule left alone, the planted
calculation error in the defects list, no file changed. Applying one finding took 22 s without a card. Applying seven in one go asked once, before it deleted a rule file.

On three real projects, read-only on `opus` (2026-12-28): 3 to 4 minutes and 2.40 to 3.30 USD each, ten findings each, about a dozen claims checked by hand and found right apart from two
slightly wrong counts. Because all three filled the limit and mixed one-line changes with large reworks, the prompt now names three to five as the usual number, and `effort` and `byHand` were added.

## What was measured for the judging half

With Claude Code 2.1.357 on `claude-haiku-5-5`, on a demo project of seven files with planted errors (2026-12-28):

- `/doctor prompt-audit .` answers prose. Through an MCP tool the same session reported it as findings with file and line, asked in a second turn or
  up front; every planted error was among them. No project file changed. 56 to 72 s and 0.13 to 0.18 USD. A real project is not measured.
- Two runs file and word the same problem differently. Runs are therefore compared by the id of an earlier finding the session names, never by text.
- An instruction that asks for thinking inside tags ended a run with an API error. A refused run is a failed run, not one without findings.
- When the slash command is not expanded, the model makes up an audit that looks right. Whether the CLI's own one ran has to be checked.

## Known gaps

- Claude's `claudeMdExcludes`, the managed policy file and `--add-dir` are not read. The first is named in the answer's notes.
- The budgets for the whole skill listing (Claude 1 %, Codex 2 % of the window) are not judged; the listing's size is counted.
- What Codex tells the model about its custom agents at the start is not documented, so they count nothing there.
- MCP tools and the CLI's own system prompt are not files and not part of this. The session sidebar's context group (spec 43) shows them for a live session.
