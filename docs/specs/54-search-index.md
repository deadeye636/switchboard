# 54 — The search index

Issue #951, built on the repairs of #959; the excerpt and the jump in the sidebar are #960. Status: **built**.

The search of the sidebar and the `searchSessions` tool (spec 35) find a session by what was said in it. The index holds every session
as a whole, one entry per turn. Until #951 it held one entry per session with its beginning: Claude's parser kept the first 500
characters of a message until about 8,000 were collected, agy kept the title and the first prompt, Hermes stopped after 500 rows and the
index cut everything at 32,768 characters. On one real store 245 of 331 main sessions were longer than 8,000 characters,
and on an earlier real index 225 of 286 Claude sessions were at the limit.

The operating rules are in `.claude/rules/db.md` ("The search index", "A scan's writes") and `.claude/rules/backends-sessions.md` ("The session's
text per turn"). This file says why it is built like that, what it costs and what it does not do.

## What is indexed

- **What the user and the agent wrote**, in the main sessions and in the subagents' transcripts. `searchSessions` leaves subagents out.
- **Claude's compaction summaries.** They stand in the transcript as a line of the user's, and they repeat what was said before. Hermes' are
  indexed the same way. Pi keeps its summaries as entries of their own, which are not indexed.
- **What a slash command of Claude's printed** (`<local-command-stdout>`), with the turn that is open.
- **Not tool input and output:** commands, file contents and error output that nobody repeats in prose cannot be found (owner's
  decision). What a `!` command printed counts as tool output, the command itself does not; it is stored without the CLI's tags around it. Tool input alone would bring the index to about 420 MB and make a live update cost up to 1.3 s. Pi used to index tool output,
  thinking and compaction summaries; these hits are gone.
- **Plans** stay as they were, in the older tables, up to 32,768 characters each.

## A turn

A turn opens at a message the user wrote that has text, and holds everything up to the next one. Turns count from 1. Turn 0 is text before
the first such message and exists only if there is any. In a subagent's transcript the parent's prompt opens the turn. A line in the user's
role that the user did not write (a compaction summary, a command's output, the line an interruption leaves) joins the turn that is open.

`opensTurn` in `src/session/turn-view.js` is the one place that decides, and one function per backend reads its format (`messageOf` in
`<backend>/turn-digest.js`), for the index and for `readSession`. For Claude the same rule counts a row's `userMessageCount`
(`isUsersPrompt`), which `listSessions` shows as `turns`, with one difference: a prompt that is only a picture is counted there and, having no
text, opens no turn. Since #951 it no longer counts the line of an interruption and what a `!` command
printed, so this number went down by those (12 of 296 sessions on the measured store).

## The tables

| Table | Holds |
|---|---|
| `search_session` | one row per session: its folder, `source` (the transcript it was read from), `through` (how far), `turns` (the number of the last one), `truncated` (the first turn that was cut) |
| `search_turn` | one row per part of a turn: number, part, position in the transcript, time, where the user's half ends, tool names. `turn = -1` is the title |
| `search_turn_text` | the text of that row |
| `search_turn_fts` | the trigram index over it (FTS5, external content, `detail=full`) |

- **A part holds 32,768 characters** and overlaps the next by 47, one less than the longest query. So a growing turn rewrites its last part
  only, and a phrase across a border is found.
- **A row is replaced under a new id, never rewritten.** That lets a large write leave the index work for later.
- **A turn over 1,048,576 characters** is cut and marked. None was found on a real store.

Rejected: `detail=column` or `none` (0.5 to 0.6 s for a common word instead of about 15 ms) and the `unicode61` tokenizer (finds no parts of
words, which the search does today). One set of tables for plans and sessions was rejected because an older version of the app would read turns as sessions.

## The query

One `MATCH`, grouped to one result per session: its best row gives the order, its best turn the hit. `searchSessions` answers that
turn's number, and `readSession` hands out the turns around it from `search_turn_text` (spec 35, "Turn numbers"); the sidebar shows it and opens the transcript there (next section). `searchSessions` bounds the query to
the sessions it may see. The sidebar asks for up to 200 sessions (it was 50); subagents count towards that. Main and the search worker run
the same function, `createSearch` in `src/db/search-query-util.js`.

Measured on 2,665 sessions with 6,985 turns, a laptop at 38 to 47 % load, warm cache. Milliseconds, median and slowest word:

| | rare word | medium | common | part of a word | 48 characters |
|---|---|---|---|---|---|
| all sessions, best 50 | 2.1 / 7.1 | 5.9 / 9.1 | 14.2 / 24.1 | 5.9 / 11.0 | 5.5 / 13.5 |
| all sessions, best 200 | 1.9 / 4.3 | 10.6 / 16.6 | 19.0 / 28.0 | 11.0 / 22.4 | 4.0 / 11.9 |
| largest project (197 sessions), best 20 | 2.4 / 5.4 | 4.7 / 6.4 | 10.8 / 18.2 | 4.7 / 9.9 | 5.4 / 10.7 |

With a cold disk cache a search took 29 to 89 ms at the median and 154 at most.

## A hit in the sidebar (#960)

While a search is active, a session it found has one more line on its row, at most two lines of text high: "Turn 12" and the excerpt, with the query marked.
A click opens the transcript at that place. The other cases:

| Hit | The line | Opens |
|---|---|---|
| in a turn | `Turn 12` and the excerpt | the transcript at the hit |
| in the text before the first prompt | `Beginning` and the excerpt | the transcript at the hit |
| in the title only | `Found in the title` | nothing of its own, the row opens the session as always |
| the transcript is gone | `Transcript is gone` and the excerpt | the same |
| the store has nothing the viewer can show | `No transcript to open` and the excerpt | the same |

A subagent's session is a row of its own in a search, as it was. Its parent shows only if the parent is found too. Its line opens the subagent's transcript.

**Which transcripts can be opened** is asked once per search, for its hits (`markUnreadable` in `src/app/search-place.js`): the index marks a carried-over
session, the backend names the file, and a file that is said not to exist is gone. The search waits for these file checks for 300 ms at most. A store
that leaves one unanswered is not asked again until it is back, and a network share no project is on is never touched. Where nobody knows, the line opens,
and the viewer says what is wrong.

**Finding the place.** The index holds turns and the viewer draws the entries of the backend's normaliser, and neither knows the other's numbers. So
main answers what both have (`placeOf`): when the turn opened, the first 200 characters of its prompt, up to 120 characters on each side of the hit,
and the same facts of the next turn. The viewer hands out role, text and time of what it drew, and `pickTurnEntry` (`src/renderer/lib/search-hit.js`) looks for the prompt in it
by its time alone. The viewer does not always draw every turn, and a short prompt like "go on" stands in many of them, so the text of a prompt whose time is not
there says nothing. From the prompt on it looks for the passage, up to the next turn's prompt or, if that one was not drawn, the next line in the user's role. Turn 0 has no
prompt: it is what was drawn in front of turn 1, and not found if turn 1 was not drawn. If the whole passage is in no entry it tries shorter ones, because a passage can
reach across two messages. Without the passage it goes to the prompt. Without the prompt it stays where the viewer opens, and a short message says that the place was not found.
agy stores no times, so there main also counts how many earlier prompts begin the same way, and the prompt is found by its text and that number.

The place is asked at the click. If the turn no longer holds the text (a rewritten session), the search is asked again for this one session.

**In the transcript** the viewer's own search takes over: its field holds the query, and the hit inside the found entry is the active one, so next and previous
go on from there. If the drawn text does not hold the query (it was found in Markdown signs, say), the entry itself is shown.

Rejected: the number of the entry stored in the index (it moves with every change of a normaliser, and each parser would have to know the viewer's
list), and a search for the query alone (a common word stands in many turns, so the first match is often the wrong one).

## How a session gets in

A parser puts a report on every row: replace the turns from number `from` on with these. `base` is the `through` it builds on. A full report
has `from: 0, base: 0` and always applies. A growing session sends its open turn and the new ones (about 0.5 kB), so nothing is read twice.

**The search is written before the cache row**, because the cache row is what makes the next scan skip the file.

### In steps

A folder can hold thousands of sessions. In one write the largest one of the measured store took 0.7 to 0.9 s, with the app standing still.
So a scan is written in steps of at most 100,000 characters, one per turn of the event loop (`src/index/steps.js`), a long session's report in
pieces (`splitReport`), and the workers send large results in several messages (`src/workers/reply-parts.js`).

A folder is marked as read after its last step. Whatever a quit or a crash cuts off is therefore read again by the next launch. A session
that was stored in part has an empty `through`, which no report builds on, and the check at launch finds it.

A write of more than 73,728 characters or more than eight rows leaves the index work to the filler (`src/app/search-repair.js`), which runs half
a second later in slices with a pause. Until then a search says that it may be incomplete: the sidebar in a line under the field, `searchSessions` in
its note. It does not refuse, because what is missing is the newest text of a few sessions, and an agent can act on the rest.

### A report that does not fit

Two workers read transcripts, and a reply can be lost. The next report of that session then does not build on what is stored. The row is
written without a parser version, its folder's mark is taken back, and the file is read in full at once, also in the middle of a live session. A
store without a path for single files (Codex, Pi, agy, Hermes) is swept again. After three full reads in a row that still do not fit the
session is left until the next launch.

A session whose text could not be read at all (a locked store) is asked for three times per launch as well. What was indexed stays findable.

### Two copies of one transcript

A copied transcript answers to the same session id. **The one that grew last owns the session**, its text and its row in the list; the
other one is dropped, whatever the order they are read in. If both keep growing, the session changes hands at most every five minutes, because each
change costs a full read. The losing copy's folder is then looked at again by every sweep, so its text is not forgotten.

A session is deleted with a transcript only if that transcript owns it. So deleting the other copy changes nothing, and a moved transcript is not a
deleted one, whichever of the two events comes first. When the owner is deleted, the folder of the other copy is looked at again and that copy
takes over.

### What keeps a folder from looking read

A folder's mark says "read up to this time", and how large its transcripts were together: two writes can carry the same time, and then only the
size tells that one has grown (#984). A live append writes the newest time of the whole folder there, also when the text of a neighbour
is still missing. So a folder is **handed over** to the next sweep, and no append may mark it, while

- the cold scan is at it or has read it: its rows are of the moment of reading, and a session may have grown since,
- something in it could not be written, or the answer about a file was lost or empty (for one file three times in a row at most),
- a session in it has to be read again, or a copy has to wait.

It is released by a sweep that was asked for after that, looked at it and wrote it. Such a sweep does not trust the mark either: it compares every
transcript in the folder with its row. At each launch every folder with sessions is handed over, so what an earlier run lost behind a mark is found by the first
sweep. That costs a file check per transcript, and only changed files are read.

A report older than the stored row is refused. The scan and the live path read in two workers, so the older of two full reports can arrive last. Where
two readings have the same file time, the one that read less is the older, unless the file really is that short.

A folder that is handed over asks for a sweep itself, at most one every 30 seconds (`queueLater` in `src/app/index-sweep.js`), so a quiet app does not
leave it waiting. A sweep that was lost because the index worker crashed is asked for again the same way.

## Deleting and renaming

A deleted session is out of every result at once. A sweep deletes the text before the row in the list: the row is what the next one finds an unfinished
delete by. Where the user deletes, the row goes in any case, and text that is left without one is taken out at the next launch. The text of a long one leaves the index in slices. A rename rewrites one row, the title. A scan of a
folder compares the text and rewrites only what differs, so "Rebuild session cache" is also the repair for a wrong entry. At each launch
sessions without their turns are read again if there is a transcript to read, and turns of sessions that are not in the list any more are removed.

## Sessions whose transcript is gone

A session can stay in the list after its transcript was deleted outside the app. There is nothing to read its turns from. So its title and what
the older index held of it, the beginning, are carried over (owner's decision). The text is turn 0, `through` is `carried` and `source` is empty.
The backend says what of the old text to keep (`keepOldSearchText`): what a `!` command printed is taken out for Claude and Codex. For Pi and
Hermes only the title is kept, because their old text held tool output that nothing marks.

- **Only a session the new index has never heard of** gets such an entry, so real turns are never overwritten, also not after a downgrade and another update.
- **The check at each launch does the same** with the title alone, for databases that were updated before and for transcripts that go later. It never
  asks for a file that is not there.
- **Gone** means that the folder or the file is said not to exist. A folder that cannot be asked is not gone. If the file is back (a drive was not connected),
  the check has it read in full, and the report replaces the entry.

Renaming, deleting and "clean up missing" work on these entries as on any other.

## The first launch after the update

1. Sessions whose transcript is gone are carried over (the section above). If that cannot be written, the older index stays until the next launch.
   The state is written as "not filled" (`searchTurnsFilled`, `docs/settings-reference.md`). Then the sessions of the older index are removed in one
   transaction. Plans keep their text and are indexed again within seconds.
2. All five parsers got a new version, so every transcript is read once. The session list is shown at once and does not wait.
3. Meanwhile the sidebar's search shows what is there and says that the index is being built. `searchSessions` answers that it is being built.
4. The state becomes "filled" when the scan and a full pass over every store after it are written, no row waits for the filler, and no session
   is owed a full read.

There is no migration entry. After a downgrade the older version finds its tables empty, reads everything again and works; the next
upgrade finds its rows and starts over. A migration would run only once.

User data (names, stars, archive, tags, tasks, bookmarks, the review timeline, settings) is not touched.

### Measured

On a copy of a real database (286 MB, 2,725 sessions, 734 plans) and the real transcripts (4.9 GB), under Electron's Node, laptop with 20 threads.
The app itself was running beside it and the machine was at 56 to 86 %, so times are rather too high. The table is one run at 64 %.

| | |
|---|---|
| Until the session list is shown | not delayed: the list came in 0.2 s, as before |
| Taking the old sessions out | 0.2 s, once, in one piece |
| Scan of the Claude store / the other stores behind it / the rest of the index work | 64 s / 6 s / 9 s |
| Until "filled" | 79 s; 68 to 107 s in five other runs, 172 and 191 s in two at 84 to 86 % load |
| The version before this one, reading the same stores in full | 237 s at 76 % load, with one block of 17.5 s |
| Size, merged and vacuumed | 135 MB (from 286) |

What held the main thread, in milliseconds:

| | how often | median | 95 % | longest | over 50 | over 100 |
|---|---|---|---|---|---|---|
| A step of the cold scan's writes | 296 | 5 | 57 | 274 | 20 | 1 |
| A step of the other stores' writes | 28 | 3 | 30 | 90 | 1 | 0 |
| Every pass of the event loop over 5 ms, index work and starting included | 914 | 10 | 78 | 716 | 77 | 19 |

The longest pass is the start of the scan, which is not new. In the other runs at most four steps took over 100 ms, the longest 78 to 408 ms, and
1,014 ms once at 84 % load. Where such a step was looked at, its database calls came to a fraction of that: the rest was waiting for the machine. A step that also did its index work took 90 to 140 ms, which is why
many rows at once leave it to the filler.

Ending the process in the scan, between two pieces of one session and in the filler, and starting it again, led to the same end state each
time: both indexes sound, nothing out of step, filled. What the user owns had the same rows and the same hash before and after. The version before
this one opened the finished copy, read everything again and searched; updating that copy once more ended the same way. For 34 of 34
Claude sessions, 114 of 114 subagents, 7 Codex, 8 Pi and 39 agy sessions a phrase from the last turns was found. The one Hermes store was
switched off there. The turns in the index and in `readSession` agreed for all 901 transcripts compared, and the number of turns
with the list's for all 349 main sessions.

Measured again after the changes that came out of the check (folders handed over, sessions without a transcript carried over), at 54 % load:
filled after 76 s, 137 MB, starting took 0.36 s, the longest step of the scan 152 ms. All 70 sessions whose transcript is gone were found by title and by text, with
the same text as before. A second start read 5 sessions again and a third 2, on a machine where sessions were running.

`node scripts/measure-search-index.js upgrade` repeats this on a copy (`docs/settings-reference.md`).

## Check and repair (#959)

An index of this kind (FTS5 with external content) is damaged when its tables fall apart, for example because the process ended between two
writes. Every write is therefore one transaction, and a row leaves the index only if it is in it. Damage from before is found and removed:

- **At each launch**, about 90 seconds after the start and before the upkeep of the database: a check of a few milliseconds compares the tables,
  takes out what belongs to nothing and indexes what is missing. If the index holds rows whose text is gone, it is rebuilt from the stored
  text. A session that lost the text of a turn is taken out and read again from its transcript.
- **About ten seconds after the start**, when a quit has cut such work short.
- **Once per launch after a search failed** because of damage (`SQLITE_CORRUPT_VTAB`): the index is rebuilt from the stored text, without reading a
  transcript.

It runs on the main thread in slices of about 11 ms of index work with a pause (now and then longer, see "Known gaps"). Meanwhile the search answers what it has and says that matches may be missing.
A search that fails is reported as failed, never as "nothing found": the sidebar shows the list unfiltered and says so. The operating rules are in
`.claude/rules/db.md`, the code is `src/db/search-index-repair.js` and `src/app/search-repair.js`.

## Known gaps

- **The jump goes to the first place in the turn that holds the query.** In a turn of more than 32,768 characters the excerpt can show a later one.
- **A turn the viewer does not draw is reported as not found:** in Hermes one that was compacted away or is older than the newest 2,000 messages, in Pi
  one of a branch that was left while the index is a moment behind.
- **Of a session whose transcript was gone before the update only the beginning is found**, of a Pi or Hermes session only the title. A session of a deleted template
  without a transcript is not found at all, because nobody can say where its transcript would be.
- **Sessions of a backend that is off** when the index is built are found again once it is switched on.
- **A single turn is written in one piece.** One of several hundred thousand characters holds the main thread for longer than a step should.
- **FTS5 merges its segments now and then inside an ordinary insert.** A slice of the filler then takes up to about 0.2 s. A smaller slice does not help.
- **Two copies, and the owner is deleted:** the session is out of the list until the next sweep, which has the other copy take over.
- **Two copies, and the owner is replaced by an older version of itself** (a backup is restored): the other copy is now the newer one, and that is noticed at
  the next launch only.
- **What a command printed is cut out of carried-over text by its tags.** A message that only mentions `<bash-stdout>` loses up to 500 characters from there, and
  Codex output that itself holds the closing tag keeps the rest.
- **A file rewritten to exactly the same length** whose full report was lost is not noticed.
- **agy** walks every step of a conversation on each change, as before.
- **Turn numbers move** after a branch change in Pi, a rewind in Hermes or a rewritten file.
- **A file rewritten so that the same line stands at the same byte with another number of turns in front of it** gives the old number in `readSession` until it is read again.
