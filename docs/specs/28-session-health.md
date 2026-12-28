# 28 — Session health from the context fill

> Read `docs/specs/README.md` first.

**Status:** Built · **Issue:** #620, #621, #622, #706, #957 · **Independent:** No — the readers of three backends, one migration,
a descriptor hook on every backend, the sidebar payload and the renderer's health rule.

## The problem

The health badge (Healthy → Growing → Marathon Risk → Handoff Recommended) was computed from fixed
thresholds: user turns, transcript entries, active time, cache-read tokens and the largest single prompt.
Two crossed meant Handoff Recommended. The rule was the same for every backend and every model.

None of those numbers says how full the context window is. The cache-read total was the worst of them: every
turn re-sends the whole cached context, so the sum grows by the window's contents on each turn. On a 1M
model it passed its 20M threshold long before the window was anywhere near full. A Claude session with 76 %
of its window free was flagged Handoff Recommended, and that report is what #620 was filed about.

## The rule

- **Handoff Recommended comes from the fill alone:** the input tokens of the session's last turn, divided by
  the context window of the model that turn ran on, at or above a global threshold (default 80 %). No
  minimum number of turns. Where the CLI's compaction point is known, the threshold counts toward that point
  (#957, below).
- **The old thresholds stay.** On their own they raise Marathon Risk at most; Growing is unchanged.
- **A session whose backend cannot measure the fill shows no health badge at all**, neither Marathon Risk
  nor Growing. Without the fill, any badge would be the guess #620 complained about.
- **"No badge" is the healthy state with no reasons** (O4), not a fourth state: every consumer (the sidebar
  chip and row class, the grid card, the handoff dialog) already drew nothing for healthy.
- **The fill can be shown as text** in the session row, before the active time ("62 % context · 4h active").
  It is on by default and switchable globally.
- **There is no per-model override of the window.** Every window the app uses is either reported by a CLI,
  read from a CLI's own catalog, or was measured.

`getSessionHealth(session, { handoffPercent })` in `src/renderer/session/session-health.js` is the rule.
Callers pass the threshold through `sessionHealthOptions()` in `app.js`; the module reads no setting of its
own because `settings.html` loads it too.

## Why the LAST turn, and never a sum

A fill is a property of one request: what was sent the last time the model was asked. The readers therefore
keep the last usage record with a **non-zero** input, not a total. The zero is a measured trap: Codex reports
`input_tokens: 0` on the first `token_count` after a compaction and the real figure follows, and Pi wrote a
zero record on an aborted turn. Taking either would read a full window as an empty one.

After a compaction the next turn's input drops, measured on Claude (966 912 → 77 995) and on Pi (about
260k → 30k). That settles the fill from the next API call on. **It does not settle the gap between the
compaction and that call (#698):** until then the last usage record is the one from before, so the reader
shows the pre-compaction fill.

What Claude's transcript records at a compaction, measured on 2.1.283 (`/compact` over the pipe, Haiku, 200k)
and read back from five automatic compactions on 2.1.251–2.1.280: one `system` line with
`subtype: "compact_boundary"`, followed by the summary (`isCompactSummary`) and re-injected attachments, with
no assistant `usage` line. Its `compactMetadata` carries `trigger` (`manual`, `auto`, and once `refusal`),
`preTokens` and `postTokens`. Both triggers write the same shape, and a sidechain compacts the same way.

`postTokens` is **not** the fill after the compaction. It counts only the kept conversation, not the system
prompt, the tools and the re-injected context:

| Trigger | `preTokens` | `postTokens` | Runtime right after | Next API call's usage |
|---|---|---|---|---|
| manual (2.1.283, Haiku) | 68 016 | 6 519 | 47 335 (`get_context_usage`) | 50 669 |
| auto (2.1.260, Opus) | 967 317 | 13 811 | not asked | 77 995 |
| auto (2.1.270, Opus) | 967 097 | 12 603 | not asked | 85 839 |
| auto (2.1.270, Opus) | 968 227 | 23 909 | not asked | 103 652 |
| auto (2.1.280, Opus) | 966 213 | 15 894 | not asked | 89 807 |

On the main thread `preTokens` matched the last usage record before the boundary within 1 %; on the one
sidechain it did not (164 925 against 132 540). The difference between
`postTokens` and the next call ran from 44k to 80k, so the fill after a compaction cannot be read from the
boundary line alone.

**So the fill is marked, not replaced (#698, route A).** Claude's reader sets `compactedSinceLastTurn` when a
main-thread `compact_boundary` follows the last usage record, and the next usage record clears it (parser v12,
stored in `session_cache.compactedSinceLastTurn`). `contextFillFor` then adds `compacted: true` to the fill.
The sidebar keeps the figure and says what it is: "34 % context before compaction", with a tooltip on the
detail line saying it updates with the next reply. A marked fill raises no Handoff Recommended, because the
compaction has just freed the window; the other thresholds still judge. Estimating the fill from `postTokens`
plus a baseline (route B) was rejected for the spread above. Taking the runtime's figure for a claude-native
session (route C) may follow. Codex and Pi write the same mark since #703, below.

What Codex's rollout records at a compaction, measured on cli 0.166.0 (`codex exec`, gpt-5.6-luna, an
automatic compaction forced with `-c model_auto_compact_token_limit=25000`; #826, #703): a top-level line
`type: "compacted"`, after the last `token_count` of the old window and before a new `world_state` and
`turn_context`. Its payload carries `window_number` (1 after the first compaction), `window_id`,
`previous_window_id`, `first_window_id`, `compaction_response_id`, `replacement_history`,
`retained_context` and `latest_token_usage_record`. That record's `usage` is the summarising call (27 343
input here), not the fill, the same rule as Pi's `compaction.usage`. The next `token_count` reports
`input_tokens: 0`, and only the one after it carries the new window's figure (18 318 before, 20 588 after).
So the transcript has the same gap as Claude's: between the `compacted` line and the next non-zero
`token_count`, the last usage record is the pre-compaction one.

Pi has the same gap by construction: a `compaction` entry carries only the summarising call's `usage`, which
the reader skips, and the next assistant message is the first new reading (measured about 260k → 30k, above).

**Both readers mark it the way Claude's does (#703).** Codex's parser (v9) sets `compactedSinceLastTurn` on the
top-level `compacted` line and clears it on the next `token_count` with a non-zero input; the zero report in
between leaves it set. Pi's parser (v8) sets it on a `compaction` entry on the visible branch, after that
entry's retained tail (those messages are from before the compaction), and clears it on the next assistant
message with a non-zero input; a branch summary is not a compaction. Either way the mark is set only when a
reading exists before the compaction. The sidebar reads the row, so no app-side change was needed: the
stored column and `contextFillFor` are backend-neutral. Pi's half was settled from the format above rather
than a new turn.

| Backend | Numerator | Where it is read |
|---|---|---|
| Claude | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` of the last assistant turn; `<synthetic>` messages are skipped | `src/backends/claude/session-reader.js` |
| Codex | `info.last_token_usage.input_tokens` (it already includes the cached part) | `src/backends/codex/parser.js` |
| Pi | `input + cacheRead + cacheWrite` of the last assistant message on the visible branch; a compaction entry's own usage is the summarising call and does not count | `src/backends/pi/parser.js` |
| Hermes | not available: the store keeps token totals per session, and `messages.token_count` was empty in every measured row | — |
| agy | not available: per-generation metadata is an unschema'd protobuf blob | — |

The values are stored in `session_cache` (`lastInputTokens`, `lastModel`, `lastModelSpec`, `lastProvider`,
`contextWindowReported`). The upsert does not coalesce them, because the transcript can legitimately take a
value back to NULL: a `/model` picker clears `lastModelSpec`, and so does a later turn that expires it (#622).

## Which window: the `contextWindow` hook

Every descriptor answers `contextWindow(row, { env, launchOptions })` with `{ windowTokens, source }` or
null, and the capability matrix carries a `contextFill` row. `src/index/projects-view.js` asks the hook per
row and stamps `contextFill: { usedTokens, windowTokens, percent }` onto the sidebar payload. The renderer
reads that field and nothing else.

- **Codex** reports the window itself with every `token_count`. The one reported with the same request as
  the fill is stored and returned. The CLI's number wins over any catalog: it read 258 400 for a family a
  catalog lists at 272 000.
- **Pi** looks the provider and model up in its own catalog (`models-store.json`, and the user's `models.json`,
  which wins). Pi's compactions on a 272 000 model triggered at 256–279k, which is consistent with it.
- **Hermes** and **agy** decline.
- **Claude** is the hard case, below.

`percent` is not capped. After a `/model` switch to a smaller window the fill can pass 100 %, which is also
what the CLI's own status line shows until it compacts.

### Claude: the transcript names the model, never the window

`message.model` never carries the `[1m]` variant, and for some models that variant decides the window. The
variant does appear in `cost-state` entries, but the CLI writes those at the end of a session, and a running
session is exactly the one the badge is for.

Every window below was measured with `claude -p --model <spec> --output-format json`, reading
`modelUsage.<model>.contextWindow` (the requested model's key: a `claude-haiku-4-5` side call sits beside
it), CLI 2.1.270, against an isolated home. No value comes from a catalog.
Pi's catalog lists Sonnet 4.5 and Opus 4.6 at 1M, which is their `[1m]` value and not what the CLI gives the
bare spec.

| Model | Bare spec | `[1m]` |
|---|---|---|
| `claude-opus-5` (`opus[1m]` measured), `claude-sonnet-5` (`sonnet[1m]` measured) | 1 000 000 | 1 000 000 |
| `claude-fable-5`, `claude-fable-5-1`, `claude-fable-5-2`, `claude-opus-4-8`, `claude-opus-4-7` | 1 000 000 | — |
| `claude-opus-4-6`, `claude-sonnet-4-5` | 200 000 | 1 000 000 |
| `claude-sonnet-4-6` | 200 000 | refused on the measuring account (429 "Usage credits required for 1M context"); the CLI names it 1M |
| `claude-opus-4-5`, `claude-haiku-4-5` | 200 000 | — |
| `claude-haiku-5-5` (CLI 2.1.357) | 1 000 000 | 1 000 000 |

The aliases resolved to `opus` → `claude-opus-5`, `sonnet` → `claude-sonnet-5`, `haiku` → `claude-haiku-4-5` (since CLI 2.1.357 `claude-haiku-5-5`, which the table's alias follows),
`fable` → `claude-fable-5-2`. `default` names no model and counts as no spec.

**Since #931 the CLI says it itself.** Measured on CLI 2.1.357 with Haiku, hooks registered from a `--settings` file: `PreToolUse`,
`PostToolUse` and `Stop` carry `model` and `context_window.context_window_size`, `UserPromptSubmit` carries neither. The size is the
model's full window: with `--autocompact 100000` it was still 1 000 000, so it does not tell where the CLI will compact. The binding hook
every terminal session has already listens to `Stop`, so nothing was added to the turn. The core hands the payload to the
descriptor's `readContextReport` (`src/app/context-report.js`), keeps the answer per session in `session_meta.reportedWindow`, and
gives it back on the row as `reportedWindow` (`src/index/context-window.js`). The time it came is kept too, because a report only
speaks for the turn it ended:

- **It came at the session's last entry** (up to 5 s before it: the CLI writes its end-of-turn lines after the hook): it decides. Only a
  `/model` spec in the transcript that names a larger window stays above it, because it may have been typed right after the turn.
- **It is older**: a turn is running, or the session was resumed or continued without a report, perhaps on another variant. A `/model`
  spec in the transcript decides as in rule 1 below, and else the larger window of report and inference wins (E12).
- **The last turn did not fit in it, or ran on another model**: it is not used.

Two things follow. A `/model …[1m]` in the transcript of a session that was later resumed without it keeps the badge late. And where an old
bare `/model` spec contradicts the report, the spec counts while a turn runs, as it did before. An older CLI and a session that has finished no turn since have none and are resolved as below; so is
a session driven over a pipe once it has stopped. A resume still picks its model by the inference.

`src/backends/claude/model-windows.js` holds the table and `resolveClaudeWindow`:

1. **A `/model <spec>` in the transcript decides the model at once**, even before the new model has run a
   turn. The CLI applies a switch as soon as it is written (a held-back one after the running turn ends, see
   below): right after `/model claude-sonnet-4-5` its status line read
   23 % of 200 000. An alias only names a family, though: a turn inside that family keeps its own id. A spec
   that yields no window (an unknown alias such as `opusplan`) falls back to the turn's model. A `/model`
   without an argument clears the recorded spec, because the picker's choice is not spelled out in the
   transcript. **The spec also expires once a later turn with input runs on a model it does not name**, by id
   or by its family's alias (#622). A sidechain entry in the main transcript is a subagent's request and does
   not expire it; none of the measured transcripts had one, so that exception is defensive. The switch
   is applied at once, so such a turn means the model changed after it, for example through a resume with
   another `--model`, and a spec kept past it would go on picking its own model's window for every turn that
   follows. Two of 331 measured transcripts changed model between turns with no `/model` in them.
   **The command comes in two forms**, both read, measured on CLI 2.1.272. At an idle prompt it is a user
   message of command markup, as before. Typed while a turn runs, it is a `system` entry
   (`subtype: 'local_command'`) carrying the same markup — reader v8 did not see that form at all. When that
   entry is written depends on the queue: with nothing queued it was held back until the turn ended, and with
   a prompt queued behind the turn it was written at once, BETWEEN the first and the last entry of the
   request that was still streaming. Either way the CLI first asks to confirm a switch in a conversation that
   has a cache ("Switch model? … Yes, switch / No, go back"), and nothing is written until the user says yes.
   **Nothing inside the turn the switch was typed in expires it** (reader v10). A spec set while a turn is
   open — opened by a prompt, a slash command or a request, closed by the CLI's `turn_duration` entry —
   waits for that turn's end, or for the next prompt or command where no `turn_duration` was written (an
   interrupted turn writes none). That covers the running request
   finishing on the old model, its first entry landing after the switch (a long thinking block), and any
   further request of the same turn. The queued prompt then ran on the new model.
2. **The variant comes from every spec naming that model, and the larger window wins** (E12). The specs are
   the transcript's and the configured ones: the stored launch `model` option (it reaches the CLI as
   `--model`), `ANTHROPIC_MODEL`, and the settings files (project-local, project, user). The CLI applies them
   in that order, and measured with both set it ran the turn on the `--model` value. The app still does not
   take the first one, because it reads configuration as it is now, not as it was at launch, and a bare spec
   may be stale: a `/model <id>` typed before a later `[1m]` launch, a bare alias higher in the cascade, a
   switch another session wrote into the global user settings. Each of those used to read a 1M session
   against 200k. Taking the larger window can only make a badge late, the same trade as rule 4's unknown
   model. The order still breaks a tie, and that is what `source` reports.
   **A configured alias that names the model only by its family steps aside when a configured spec naming the
   model by its exact id outranks it** (#621). An alias names a whole family because it can be remapped inside
   it, so `opus[1m]` as a user default used to count for a session its launch or project settings pinned to
   `claude-opus-4-6`, although the alias resolves to `claude-opus-5` today. If that session ran at 200k, its
   fill read against 1M and its badge never showed. Here rank decides, not staleness: the CLI took the pin
   above the alias. An alias ABOVE the pin still counts, because the CLI applied it, and a turn on the pinned
   model under it means the alias was remapped there. An alias with no exact spec above it still counts, and a
   transcript spec pushes no alias aside. Each of those can only make a badge late.
3. **Floor:** a turn above 200 000 tokens cannot have run in a 200 000 window, so an inferred 200k becomes
   1M. The floor is not applied when the 200k comes from the CLI's own switch: a transcript spec that names
   the model outright, by id or by an alias resolving to exactly that id. A transcript alias that only
   shares the turn's family is inferred like a configured spec, and the floor applies to it.
4. **Unknowns:** an unknown `claude-*` model counts as 1M. That errs toward a late badge and never a false
   one. A model from another provider (a template pointing the CLI elsewhere) has no window.

What the hook is asked with matches the launch. `projects-view` passes the user's per-backend variables
(`backendEnv`), resolved the way `spawn.js` resolves them and keyed on a template's base backend. It also
passes the stored launch options in the cascade the launch dialog uses: global, project (through
`settingsOwnerPath`), a legacy template-id entry, then the template record. Without the variables an
`ANTHROPIC_MODEL=…[1m]` set in Switchboard read a 1M session against 200k, which would have been a false
badge again.

## Where the CLI compacts (#957)

Claude Code compacts before the window is full, on 1M models at about 367 000 tokens by default. The fill keeps the model's
**full window** as its base in every kind of session; the compaction point is an addition beside it, `compactAtTokens` on the
fill.

Measured on CLI 2.1.357 with `get_context_usage` over the pipe. The last column is what the app derives:

| Model, launch | `maxTokens` | `autoCompactThreshold` | `autocompactSource` | Full window |
|---|---|---|---|---|
| Haiku 5.5, `--autocompact 100k` / `150000` / `200` / `200k` | 100 000 / 150 000 / 200 000 / 200 000 | 33 000 less | `settings` | 1 000 000 |
| Haiku 5.5, nothing or `auto`, before the first turn | 1 000 000, `autoWindowAhead` 400 000 | 967 000 | `model-default` | 1 000 000 |
| the same after the first turn | 400 000, `autoWindow` 400 000 | 367 000 | `experiment` | 1 000 000 |
| Haiku 4.5, `--autocompact 500k` | 200 000 | 167 000 | `settings` | 200 000 |
| Haiku 4.5, nothing | 200 000 | 167 000 | `auto` | 200 000 |

- **`maxTokens` is the auto-compact window, not the model's.** Reading it as the window made one conversation show another
  percentage over the pipe than in a terminal, and jump when it stopped. The answer names the full window nowhere, so
  `fullWindow` in `src/backends/claude-native/rpc-protocol.js` takes it from the measured table, except where no size is in force.
- **The CLI compacts 33 000 tokens before `min(size, window)`.** That is its own figure; a compaction was not triggered to check it.
- **`autoWindowAhead` announces the smaller size** before the first turn, so the point does not move with that turn.

Where the point comes from:

- **A running session over a pipe:** the CLI's answer, a default size included.
- **Any other Claude session:** the launch option "Auto-compact window" through the descriptor hook
  `compactionPoint({ launchOptions, windowTokens })`. A running terminal session is asked with the options it was started
  with (`_launchOptions` on its entry), a stopped one with the stored ones, which its next start will use.
- **Without a fixed size there is none.** The app does not assume the CLI's default, because it changes between versions.
- Codex, Pi, Hermes and agy answer `null`: no launch option of theirs fixes a size.

Where it shows: the tooltip of the row's detail line, the reason of the badge, a line on the meter and a sentence in the
session sidebar's Context group and in the session line's tooltip, and "Compacts at …" in the Flow tab's toolbar. In the
breakdown, "Free space" ends at the point and "Past the compaction point" is the rest of the window.

**Handoff Recommended follows it** (owner, 2026-12-23): `contextRoomPercent` measures the way to the point where it is known.
On the full window the recommendation would come after the CLI has compacted. It therefore comes earlier in these sessions:
at 80 % and a point of 367 000, from about 292 000 tokens on, a fill of 29 %.

Limits:

- A session over a pipe without a fixed size loses the point when it stops, because only the running CLI names it; its badge
  is then judged against the window again.
- A terminal session without a fixed size never has a point, although its CLI compacts at the default.
- A terminal session with a fixed size has one even where auto-compact is switched off in Claude's own configuration, which
  the app does not read. Over a pipe the CLI says so and no point is shown.
- A model of another provider (a template) is in no table, so over a pipe a fixed size still stands in for its window.

## Around the badge

- **Metrics text:** a sidebar row shows "N turns · X cache · Y active" when it has a badge, or when it has a
  measured fill and the fill text is on. A fill from before a compaction reads "N % context before compaction"
  and explains itself in the line's tooltip (#698).
- **Handoff dialog:** it leaves out the "Recommendation" row for a session without a fill, instead of
  calling a session nobody can measure "Healthy".
- **Grid card:** a card built while its session was healthy grows the health chip on the next status update.
  Before, it only tinted the card. A settings change updates the grid at once.
- **Settings:** `contextFillHandoffPercent` and `showContextFill` are global only, under Projects & sidebar →
  Session health. See `docs/settings-reference.md`.

## Which lines count as a user turn (#706)

Two of the old thresholds count the user: `userMessageCount` (the "N turns" of the metrics text) and
`largestUserPromptWords`. In Claude's reader they count only what the user wrote. The reader asks
`isUsersPrompt`, the same function that decides which line the conversation view pins as the prompt, so the
rule is written once: see [Which line is the user's (#709)](32-claude-native.md#which-line-is-the-users-709)
in spec 32. Since #951 an interruption known only by its text and the output of a `!` command do not count either
([spec 54](54-search-index.md), "A turn"), so the number can be a little lower than before.

Before #706 every `user` line counted. Measured over 293 transcripts of one real store (CLI 2.1.x):

| | Before | After |
|---|---|---|
| Lines counted as user turns | 84 529 | 4 504 |
| Sessions at or above the 30-turn threshold | 261 | 27 |
| Sessions at or above the 2 000-word prompt threshold | 86 | 0 |

Most of the difference was tool results (77 091 lines), which Claude writes in the user's role. They carry no
text, so they inflated the count and never the largest prompt. The largest prompt came from injected text: a
skill's text or a subagent's report (`isMeta`, up to 25 998 words), a background task's end
(`origin.kind: task-notification`, up to 4 822 words, and not `isMeta`) and a compaction summary.

A slash command the user typed still counts, `/model` and `/clear` included: 212 of the 4 504, at most four
in one session. It counted before as well. Its printed output does not count any more.

Other backends count with their own rules; this section is about Claude's reader. Its
`PARSER_SCHEMA_VERSION` went to 13, so stored Claude rows are read again.

**Codex (#713)** counts the same way now. Its parser already recognised the context Codex writes under the
user's role, and kept it out of the title and the search body, but still counted it. It now skips it, and
it knows four more injected kinds, each at the start of the text: `<turn_aborted>` (a stopped turn),
`<skill>`, `<subagent_notification>` and `<recommended_plugins>`. `<image …>` is not one of them, since it
wraps a picture the user attached. Measured over 30 sessions of one real Codex store, the user turns went
from 307 to 258. The 30-turn and 2 000-word thresholds cross for the same sessions as before (2 and 1).
Codex's `PARSER_SCHEMA_VERSION` went to 8. The four new kinds also leave the title and the search body, as
the older injected context always did. For `<subagent_notification>` that means a word only the subagent's
result used no longer finds the session that received it.

What reads the count, and what was decided for each:
- **The badge thresholds stay** (`session-health.js`). The 2 000-word prompt reason now fires for no session
  of the measured store. It is kept anyway: since #620 the context fill is the signal the badge rests on, and
  a prompt of that size is still worth naming when it happens.
- **The card's turn colours stay** at 21 and 30 (`session-card-details.js`), now counting prompts.
- **Spring cleaning's "abandoned short" rule moved to the entry count** (`session-cleanup.js`). It skipped a
  session with five user turns or more, and that count carried the tool work. Counting prompts only, a session
  of two prompts and ten tool calls would have been offered for archiving. The rule now asks for fewer than 10
  transcript entries instead of fewer than 50. Over 290 sessions of the same store it selects the same 15 as
  before; at 50 it would have been 23.

## How old the fill is (#963)

`session_cache.lastInputAt` is the time of the usage record behind `lastInputTokens`, written by the readers of Claude, Codex and Pi. The badge does
not use it. The agent's `contextStatus` does (spec 56), through `contextFiguresOf` in `src/index/projects-view.js`, which is the badge's
own calculation with each value `null` where it is not known.

## Cost

The hook runs once per row of every sidebar payload. The first version spread `process.env` on every call
and cost 299 ms against 10 ms for 2 000 rows. It now reads the one variable it needs, memoises the settings
cascade per project (dated by its oldest file read, five-second TTL), and Pi checks its catalog's TTL before
resolving its directory: 18.6 ms with the fill against 9.9 ms without, on the same 2 000 rows.

Re-measured after E12 and #621 made the Claude resolver parse every configured spec and build a candidate
list per row, with a harness closer to a real sidebar: 2 000 Claude rows over 200 registered, existing
project directories, a third of them with a settings file naming a model, a stored launch model and a
per-backend `ANTHROPIC_MODEL`. Median of 25 builds: 40–44 ms with the fill against 30–32 ms without, and
39–41 ms with the resolver as it was before E12 — the change is inside the run-to-run noise. The first build
of a process, which reads every settings file, took 138–160 ms either way. The absolute numbers are not
comparable with the first measurement, which ran over fake rows without directories.

## What this takes away

- A long session with room left in its window no longer gets Handoff Recommended. Anyone reading the badge
  as "this session is old" sees it less often; Marathon Risk still says that.
- Hermes and agy sessions lose their health badge and their metrics text in the sidebar.
- A Claude session's turn count drops to the prompts the user wrote (#706), so far fewer sessions cross the
  turn and prompt-size thresholds, and Growing and Marathon Risk appear less often. The same goes for the grid
  card's amber and red turn colours. The old count mostly measured tool calls, and anyone who read "N turns"
  that way loses that reading. Spring cleaning's selection was adjusted so it stays the same (see above).
- Their health chip was also a click route into the handoff dialog. The sidebar row's handoff button and the
  command palette still offer it (E7), but a Hermes or agy grid card now has no handoff control of its own.

## Not taken

- **Reading the CLI's status line.** Claude's status-line input carries `context_window_size` and
  `used_percentage` for a running session, `[1m]` and `/model` included — the CLI's own answer. It was
  rejected (E8): a settings scope has one `statusLine`, so the app would have to write a command into a
  CLI-owned settings file and chain the user's own status line through it, with a dev-build guard like the
  attention hook's. Deriving the window writes nothing, and is exact for every model with no opt-in 1M.
- **Estimating Hermes' fill from its cumulative totals** (E6). The difference between two readings of the
  session totals averages every API call in between; with several tool calls per turn it reads too low, so
  Hermes gets no fill rather than a wrong one.
- **Other rules for a family alias** (#621). Counting an alias only for the model it resolves to today
  breaks the remap it names a family for: a 1M session under `opus[1m]` remapped to `claude-opus-4-6`, with
  nothing pinned, would read against 200k. Setting an alias aside for an exact spec ANYWHERE, rank ignored,
  gave two false badges: an alias above the pin that the CLI applied, and a `/model <id>` in the transcript,
  where the floor does not help either. Reading `ANTHROPIC_DEFAULT_*_MODEL` would answer the remap directly;
  it stays a known gap below, because the variable can also live in a settings file's `env` block, which
  the app does not read for `ANTHROPIC_MODEL` either.

## Known gaps

Each gap below reads a 1M session against 200k, so a turn between 160k and 200k can raise a FALSE badge —
the failure #620 was filed about, narrowed to these cases. Since #931 none of them applies between the turns of a session whose CLI
reported its window at the end of the last one:

- **A Claude model whose 1M window is opt-in** (Sonnet 4.5/4.6, Opus 4.6) reads as 200k when `[1m]` is named
  nowhere the app can see. A one-off Configure override is not stored, and a `$VAR` reference to one of
  Switchboard's saved variables is not followed. The floor catches the case once a turn passes 200k.
- **Configuration is read as it is NOW, not as it was at launch.** Since E12 a bare spec can no longer take
  away a `[1m]` that any other place still names. What is left: when the only `[1m]` was in Claude's user
  settings, which are global, a `/model` switch typed in another session overwrites it for every session;
  and a stored launch option changed after a session started applies to it too. That includes a bare pin
  added above an alias the session really ran under (#621): rule 2 then sets the alias aside, and with a
  `/model <id>` in the transcript the floor does not apply either, so the false badge is not limited to 160k–200k.
- **`ANTHROPIC_DEFAULT_*_MODEL`** is not read. The family rule covers a remap to another model of the same
  family, as long as no exact spec outranks the alias (#621); a remap to another family would not be seen.
  The remap itself was measured (CLI 2.1.272): with `ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-4-6`,
  `--model opus[1m]` ran as `claude-opus-4-6[1m]` at 1 000 000 and `--model opus` as `claude-opus-4-6` at
  200 000, so an alias's `[1m]` does travel with the remap, which is what the family rule assumes.

The rest err the other way, remove the fill, or are cosmetic:

- **Model ids in a cloud-provider form** (`us.anthropic.claude-…`) are not `claude-*` ids, so they get no
  window and no badge.
- **Old `claude-3-*` ids read as 1M** under the unknown-model rule, so their badge comes late.
- **A `[1m]` that no longer applies still counts** (E12). A session launched with `claude-sonnet-4-5[1m]` that
  then typed `/model claude-sonnet-4-5` runs at 200k, but the stored launch option still names the 1M
  variant, so the fill reads against 1M and the badge comes late.
- **A family alias with `[1m]` still counts where no exact spec outranks it** (#621). A `/model claude-opus-4-6`
  in the transcript beside a launch option `opus[1m]`, or `opus[1m]` ranked above a bare `claude-opus-4-6`,
  reads a session that runs at 200k against 1M, and the badge comes late or not at all.
- **The percent is rounded before the compare**, so 79.5 % already counts as 80.
- **The `/model` picker's transcript form was not measured.** The reader treats any `/model` without an
  argument as clearing the spec.
- **Hermes and agy** could get a fill if their stores ever expose per-turn input; both hooks decline today.
- **Claude, Codex and Pi mark a fill from before a compaction** (#698, #703). Hermes and agy have no fill to
  mark.
- The settings caches expire after five seconds, so a changed settings file shows on the next payload after
  that.
