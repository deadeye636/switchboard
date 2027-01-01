# 59 — Code and documentation lookup for agents

Issue #971. Status: **measured and decided** (O3); the documentation tools are built, off by default (#973). Read first: spec 34 (the app's MCP server and its tool groups), spec 38
(the catalog of external servers).

An agent that can ask for a symbol, its callers or one section of a document does not have to read whole files. This spec holds what kinds of
servers can do that, what they cost, and what Switchboard does about it.

**Everything built from this spec is written for this repository.** The measurement compares behaviour from outside: questions in, answers out. No
third-party code, tool description or schema is taken over.

## Measured (2026-12-28, one Windows 11 machine, this repository at 2427ede0)

Repeat it with `scripts/measure-code-lookup.js`; the questions and the expected answers are in the script. An external server is attached through
an adapter that stays outside the repository. "Characters" is the size of one answer, that is what the agent has to read.

- **A**: a compiled program under a permissive licence; a graph of code and documents.
- **B**: a code index, free for non-commercial use only.
- **C**: a documentation index, same terms as B.

### Code

| | A | B | ripgrep |
|---|---|---|---|
| Files that call a symbol (8 symbols, 53 files) | 50, none wrong | 48, 6 wrong | 53, 1 wrong |
| Characters per caller question | 628 | 4562 | 1307 |
| Where a symbol is defined, in the first five | 6 of 8 | 8 of 8 | 8 of 8 |
| Question in plain words, right file in the first five | 4 of 8 | 4 of 8 | 1 of 8 |
| Characters per plain-words question | 703 | 1344 | 31 841 |
| Tool definitions, characters | 21 890 (17 tools) | 4637 (6 tools) | none |
| First index | 12 s | 23 s | none |
| An edit is visible after | 24 s | 30 s | at once |

- A names the calling function, also across the renderer's classic scripts. It misses calls through a namespace object
  (`backendModes.launchLayer(...)` in two renderer files).
- In the "defined" row A lost two symbols because the files that import them came first in its answer. The definition itself was in the first line
  when the name was looked up by hand.
- ripgrep cannot lose in the caller row: the expected answers come from a text match over the code lines, so the row shows what an index misses
  against that and says nothing about ripgrep.

### Documentation (109 Markdown files, 20 questions)

| | A | C | own prototype | ripgrep |
|---|---|---|---|---|
| Right file first | 12 | 11 | 12 | 0 |
| Right file in the first five | 17 | 19 | 18 | 6 |
| Characters per answer | 794 | 4731 | 1072 | 39 509 |
| Tool definitions, characters | see above | 65 292 (64 tools) | not built | none |
| First index | 3 s | 4 s | 0.2 s, in memory | none |

The prototype is about 40 lines: SQLite full text (FTS5) over sections, a section being a heading and the text up to the next one. It was not
tuned on the questions.

All four got a copy in which `.claude/` is spelled `dot-claude/`. In the real checkout A and C skip `.claude/`, and this repository keeps its rule
files there. A first run without that copy found the right file for 7 of 10 questions with A and 4 of 10 with C.

### What this does not show

- The questions were written by the person who ran the measurement, for one JavaScript repository. A difference of one or two hits means nothing.
- The ripgrep numbers for plain-words questions are a first try with every longer word. An agent narrows its search down and needs several turns
  for it. As whole runs the same eight questions are no weakness: see "One sentence instead of an index".

### Whole agent runs (the gate, 2026-12-28)

Eight questions with one checkable answer each, three runs, Claude Code 2.1.358 with Haiku, in a clone of this repository.
`scripts/measure-doc-tools.js` repeats it. The prompt does not mention the tools.

| Mean per run | Read, Grep, Glob | the same plus the three tools |
|---|---|---|
| Right answers | 24 of 24 | 24 of 24 |
| Tokens read | 32 480 (median 26 388) | 24 683 (median 21 054) |
| Tokens written | 712 | 409 |
| Turns | 4.0 | 3.6 |
| Time | 5.2 s | 3.2 s |

The model used the search in every run that had it. It gains on questions where plain search needs several turns (the last three: about 50 000
tokens against 34 000) and nothing where the first search hits; the first question even cost more. **Limits:** 24 runs a side, one model, one
repository, short questions with an exact term in them. A bigger model may search better by itself.

**Repeated with the built tools (#973):** 24 of 24 right on both sides, 30 610 tokens (median 26 931) against 27 001 (21 320), 3.9 against 3.5 turns, $0.0018 against
$0.0015. The saving is 12 % this time and 24 % the first time, so count on ten to twenty-five.

### Whole agent runs on code (2026-12-28)

The same setup with eight questions about the source: three ask for every caller of a function, five for a constant or a function described in
words. Each server ran twice: once unmentioned, once with one sentence in the system prompt that says to use its tools first, as an instruction
file would.

| Mean per run | Right | Tokens read (median) | Turns | Time | Cost |
|---|---|---|---|---|---|
| Read, Grep, Glob | 24 of 24 | 37 242 (31 612) | 4.0 | 6.2 s | $0.0020 |
| with A | 24 of 24 | 63 164 (55 180) | 3.5 | 5.4 s | $0.0024 |
| with A, told to use it | 24 of 24 | 75 218 (66 696) | 4.9 | 6.7 s | $0.0031 |
| with B | 23 of 24 | 43 617 (35 383) | 3.7 | 5.7 s | $0.0021 |
| with B, told to use it | 24 of 24 | 46 862 (40 303) | 4.4 | 6.0 s | $0.0024 |

Unmentioned, the model did not call either server once and still paid for the definitions. Told to, it called them in nearly every run and
almost always checked with Grep afterwards, so the calls came on top. Neither server saved anything here. **Limits:** one model, one repository
with consistent and searchable names, short questions. Call chains over several levels, renames, and languages where a name says little were
not measured; that is where a call graph should help most.

### Finding the place of a bug in a large repository (2026-12-28)

The questions above are easy ones. Here Haiku got sixteen real bug reports of two large public repositories it was not told anything about, one in
Python (about 1500 source files) and one in TypeScript (about 6000), and had to name up to five files the fix changes. The right answer is what the
fix did change, two to six source files. Four runs per report and variant, 192 in all; the servers with the sentence that says to use them.
`scripts/measure-bug-lookup.js` picks the reports by a fixed rule and repeats the run. The sources were pandas at 7188e5ed and
Angular at 3afe9e6f (`--base`), with the servers' file limits raised.

| Mean per run | First file right | Files found | Tokens read | Turns | Time | Cost |
|---|---|---|---|---|---|---|
| Read, Grep, Glob | 67 % | 69 % | 129 574 | 10.2 | 26 s | $0.0076 |
| with A | 67 % | 63 % | 209 746 | 11.9 | 30 s | $0.0086 |
| with B | 67 % | 67 % | 121 260 | 9.6 | 22 s | $0.0065 |

Against plain search, compared per report, with a 95 % range:

- **B** costs 14 % less (3 to 22 % less). Tokens read and files found do not differ measurably.
- **A** finds 6 points fewer files (0.4 to 12) and costs 14 % more (0.4 to 29 % more).

So an index can pay off on harder work, by a small amount, and it depends on the server. Neither made the answers better. B is the one a company has
to pay for; its file limit had to be raised for the TypeScript repository (2000 files by default), and it does not index `.pyx` files. **Limits:**
one small model, two repositories, finding only: nothing was fixed. The time also depends on what else ran on the machine.

### One sentence instead of an index (2026-12-29)

Would it do to tell the agent how to search? Haiku got the sixteen bug reports again, and as whole runs the eight plain-words questions of the first
table, on this repository at f5bfebcb. One variant had Read, Grep and Glob, the other the same and this sentence in the system prompt:

> Before you search the code for something, first list five to ten names the code may use for it: functions, variables, types, files, messages, with
> synonyms. Then search for all of them in one Grep call, as alternatives (`nameA|nameB|nameC`), and go on from the files that match best.

Four runs per task and variant, 192 in all, both variants on the same day and in turn. `scripts/measure-bug-lookup.js run --say=<sentence>` repeats the
bug reports; the plain-words questions are `CONCEPTS` in `scripts/measure-code-lookup.js`, asked with the same closing form.

| Mean per run | First file right | Files found | A right file in the first five | Tokens read | Turns | Cost |
|---|---|---|---|---|---|---|
| Plain-words questions | 88 % | 83 % | 91 % | 51 430 | 5.3 | $0.0031 |
| with the sentence | 91 % | 90 % | 94 % | 41 727 | 4.0 | $0.0029 |
| Bug reports | 73 % | 67 % | 91 % | 138 398 | 10.8 | $0.0079 |
| with the sentence | 69 % | 65 % | 89 % | 117 299 | 8.7 | $0.0073 |

- **The gap an index was meant to close is not there.** A single ripgrep call with every word of the question had a right file in the first five for 1 of
  8. The agent with the same tool gets there in 91 % of its runs, because it searches for names of its own already: in 73 of 96 runs its first
  Grep had alternatives, 3.9 names on average. With the sentence it was every run and 10.0 names.
- **The sentence saves turns, and nothing else for certain.** On the bug reports 19 % fewer (95 % range 8 to 29 %). Tokens read (15 % less, range 32 %
  less to 7 % more) and cost (7 % less, 19 % less to 8 % more) are within chance. No answer got better; the first file was right 5 points less often
  (range 13 less to 0).

**Limits:** one small model, finding only, and the plain-words questions were written by someone who knows this code, so some of their words are in it.

### What others measured

- Claude Code with Haiku 4.5 and maps of the code ([arXiv 2611.07286](https://arxiv.org/abs/2611.07286)): 25 to 39 % fewer tokens when finding the place
  of a fault, 17 to 26 % fewer when repairing at about the same success, more tokens when writing tests.
- The same agent with and without a structural index, Opus 4.7 ([arXiv 2606.22417](https://arxiv.org/abs/2606.22417)): 50.4 against 41.9 % solved; against another
  agent that uses grep well the lead is not significant. The authors measure their own product.
- Tools that shorten output for Claude Code ([arXiv 2607.12161](https://arxiv.org/abs/2607.12161)): 38 % less tool output, 6.8 % higher cost. Tokens saved in one answer are
  not money saved in a run.

Vendors' figures above 90 % compare one lookup with reading whole files and leave the tool definitions out.

## What an external server brings along

Seen on A, the strongest of the three, and worth checking on any other:

- **Size.** Program 352 MB; about 97 MB of index for this repository, and as much again for every worktree (12 s each).
- **Files outside the project.** Index, settings and logs in a cache folder in the home directory.
- **Network.** It listens on a local port for its own web page, on by default. No telemetry according to its documentation.
- **Its own installer** writes MCP entries, skills and hooks into the settings of every CLI it finds. A catalog entry must not lead there.
- **Windows.** It runs with its default folders and refuses to start when its cache folder lies where other accounts can write.
- **Licence.** Permissive terms still ask for the notice when code or the program is passed on. Switchboard passes nothing on (spec 38, D7). B and C
  may not be used in a company without a paid licence.

## Options

| | What it is | For | Against |
|---|---|---|---|
| O1 | an external server in the catalog, for code and documentation | good caller answers; nothing to build but one entry | about 22 000 characters of definitions per session; an index per worktree; does not see `.claude/` |
| O2 | an own tool group for code and documentation | no install; a session gets it through the global switch of #970 | code needs parsers per language and call resolution, and the measured servers still miss calls |
| **O3** | **own tool group for documentation, an external server for code** | the documentation half is small, always current and reaches every backend that takes the app's MCP server | two things to explain; the code half remains an install |
| O4 | leave it | no work | agents keep reading whole files |

## Decided (owner, 2026-12-28)

- **D1** O3. The documentation half is built here, from scratch.
- **D2** First the gate: the same few tasks run by the smallest model of one backend, with and without the documentation tools; tokens, turns and
  correct answers compared. If that shows no gain, the group is not built. **Result: a quarter fewer tokens read, same answers. Passed.**
- **D3** Issue, plan and spec describe kinds of servers and name no product.

What the tool group would contain: group `docs`, off by default, one more switch in "Switchboard tools" (#970). `searchDocs` (query, at most five
sections with file, line and excerpt), `readDocSection` (one section) and `docOutline` (the headings of a file). Read-only, Markdown files of the
session's own project, containment through `src/app/path-containment.js`, network paths refused as in `src/app/network-path.js`.

## As built (#973)

`src/servers/docs-tools.js` (the three tools), `src/app/docs-reader.js` (one per registration; refusals, sharing, teardown) and
`src/workers/docs-worker.js` (list, parse, search; one per project root, index in memory). The bounds are named constants at the top of the
worker, but for the three a user can set (below).

- Every call lists the files anew and compares size and times, so there is no watcher and nothing on disk.
- A file reached through any link below the project root is not read, also when the link stays inside the project.
- In Markdown only `#` headings start a section; an underlined heading does not.
- `.rst` files (#974): a text line with an underline of one punctuation character at least as wide (wide characters count two columns)
  or at least four characters long, as docutils takes a short one with a warning, optionally the same line above; a level per style in order of appearance. Indented lines, so literal blocks and directive and comment
  bodies, quoted literal blocks, transitions, simple and grid tables make none. No check backtracks.
- Folders a project names (#974, `docsFolders`, `src/app/docs-folders.js`) are read by the bounded walk without asking git, so what git
  ignores there is read, repositories inside included; `.git` and the folders of `build-dirs.js` are not entered. The names are checked
  when saved and again at every read: inside the project, no link, no network path, never the project itself. They are read after the
  project's own files, so a bound cuts them first, and the notes count the folders missing, refused and cut. A worktree takes its
  project's list and reads its own checkout. A change applies at the next call.
- Three limits are settings, global and per project (#1005, `src/shared/docs-limits.js`): files (default 5000), total size (32 MiB) and
  sections (40000). Before, they were fixed at 2000, 16 MiB and 20000. Files are taken in alphabetical order, so in a project with 3105
  documentation files, 2479 of them a vendor manual below `.claude/`, the whole `docs/` folder was left out. They travel with every request
  and are cut to their range again in the worker.
- Their upper bounds (10000 files, 64 MiB, 100000 sections) are measured through the real reader in the app's runtime, with 10000 generated
  files of 6.6 KB and ten sections each, every file with a character past Latin-1, in a git repository; one run each, Windows, local disk:

  | Limits | First call | Later calls | Process memory |
  |---|---|---|---|
  | 5000 files, 32 MiB, 40000 sections (default) | 3.0 s | 1.6 s | +133 MB |
  | 10000 files, 64 MiB, 100000 sections (highest) | 4.8 s | 1.6 to 1.7 s | +262 MB |

  A later call looks at all 10000 files, also those past the limit. The project above, 3105 files and 18 MB, took 1.8 s and then 0.6 s.
- The worker keeps the files as bytes, outside the JavaScript heap. Kept as strings, a text with one character past Latin-1 takes two bytes
  per character, and the worker ran out of its 256 MB at the upper bounds.
- Files the system has not opened before can take much longer: up to 60 s for 10000 were seen once, 30 s for 5000; the cause is not
  known. So the worker gives a sign of life every second while it reads files, and the time limit of 15 s counts from the last one. A
  call still ends after three times the limit; the worker of a running session goes on, so a later call finds the index built.
- Folders can be excluded, global and per project (#1005, `docsExclude`): names relative to the project, checked like the named folders but
  only compared with the files listed, never opened. An excluded folder is out of git's list, of every walk (which does not enter it), of the
  repositories inside and of the named folders, so it costs nothing of a bound. The notes count the excluded folders that left something
  out; that is no warning. Asking for a file in one answers why it is not read.
- Measured with 1200 `.rst` files (9.6 MB, in a named folder) beside 300 Markdown files: first call 1.1 to 2.2 s, once 13.7 s on a cold
  start of the app's runtime; later calls 0.3 to 0.5 s; the main thread waits under 20 ms. In a later call the real-path check of each file
  takes the largest part (about 0.2 s for 1200), the git list, the walk and `lstat` together under 0.1 s.
- With git but no usable list (git missing or failing) the tools answer with an error instead of walking the folder, and so they do when a
  `.git` is there that cannot be read.
- Repositories inside the project (submodules, untracked inner repositories, at any depth, and those in a plain folder) are read through
  their own list, so what each ignores stays unread; an inner repository the outer one ignores stays out. Four are listed at once, at
  most 50, under one time limit of 4 s; what is past a bound, fails, or is reached through a link is left out and counted.
- Before git runs in an inner repository its configuration is read as text. A value that is a network path or uses `%(prefix)`, or any
  include (not followed), leaves the repository out, counted; remote addresses are not looked at, a file list contacts none. The project's own repository is not looked at this way, like the status poller.
- Measured with 55 small repositories: first call 1.3 to 1.6 s, later calls about 1 to 1.4 s, six at once 2.2 to 3 s.
- Links in the project folder's own path are resolved first, one step at a time; a link that leads to a network share no project is on is
  refused before anything follows it. They are looked at on every call, so a changed link moves to another index. A folder mounted from a volume without a drive letter is refused the same way.
- What is left out is said: files over a limit, files and folders that could not be read, repositories, sections over the bound per file or
  in total, and a query of which only the first words were searched.
- git runs beside the worker's loop; ending the worker kills it. Requests that wait together share one update, and every answer of
  the worker restarts the time limit of those still waiting, up to three times that limit per call.
- The switch is the launch option `docsTools` (claude, codex, agy, pi and their GUI drivers), with a global switch under Settings →
  Switchboard tools. Off by default, no consent prompt: the tools only read, below the session's own folder. A session a review or task
  started gets none, and neither does a project check.
- The folder is the one the session is started in, so a session in a git worktree reads that checkout. A terminal session started with the
  CLI's own worktree option moves itself after the start; until it is resumed the tools read the folder it was started in.
- The project's settings say what the tools can search: one line on the Project page with the number of documentation files and, per reason,
  those left out, and what the named folders add, shown whether the switch is on or off. `get-docs-status` answers numbers only, for a listed project; the reader is
  released at once, so the worker stays only while a session holds one. There is no reindex button: every call is current.
- The session line of a session without a terminal shows the same at its far right (#996): `Docs 214`, with the settings page's words as
  tooltip, and `Docs 214 !` or `Docs !` in the warning colour when something is left out, cut or could not be read. Only a session whose
  launch really got the tools has it, whatever the option says now. `get-session-docs-status` asks that session's own reader, so a worktree
  answers for its checkout; the view asks once when it is mounted, again at the end of a turn while the answer is a failure, and keeps the
  answer after the session ends. Asking starts the folder's worker, which stays its idle time, also when the agent never uses the tools.

## Open

- [x] **O-1** Which option. O3, D1.
- [ ] **O-2** Before a server for code goes into the catalog: one real install on Windows through `uv` or `pipx`. Does it leave the CLIs' settings
  alone?
- [ ] **O-3** Whether such an entry should switch the server's own web page off.
- [ ] **O-4** A catalog entry has to say what is installed, from where and under which licence (spec 38, D2), so it cannot be neutral like D3. Is
  one wanted at all?
- [x] **O-5** An own code search over functions and classes, without call resolution. Not built (owner, 2026-12-29): the questions it was meant for are
  answered without it, see "One sentence instead of an index". The sentence does not become a default either.
