# When to hand work to a subagent

No `paths:` on purpose — this applies to every task in the repo. The goal is to keep the main
session's context for decisions, not for file dumps, test logs, or unstructured discussions.

## The agents

**A subagent starts no agents of its own. That is our rule, not a limit of Claude Code:** it would let one start others,
three levels deep by default. Here whatever you spawn reports back to you, so what runs, and what it costs, is decided in
one place. The agents of this repository have no `Agent` in their `tools`; a built-in one such as `general-purpose` has it,
so its prompt has to say so (below).

- **Main session.** Talks to the user, settles decisions, designs, plans and edits, drives the app for the
  click test.
- **`backend-format-expert`** — CLI transcript grammars, SQLite stores, Protobuf. Read-only, with web research.
- **Workers:**
  - `implementer` — one step ID at a time.
  - `test-runner` — noisy runs; returns pass/fail, the count, and the decisive line per failure.
  - `verifier` — adversarial, read-only conformance check. Always on Opus.

## Delegate without asking

1. **Domain advice** — the main session designs and plans itself; ask `backend-format-expert` only for a
   CLI's transcript or store format.
2. **Broad search or analysis** — "where is X used", a sweep across more than a handful of files, a
   map of an area before a change. Use `Explore` or `caveman:cavecrew-investigator`. Ask for the
   conclusion with `file:line`, not the contents.
3. **Long runs with noisy output** — `npm test`, `node --test`, a build, a `backends:*` check, a log
   hunt. Use `test-runner`.
4. **Verification** — `verifier`, as required after every non-trivial change.

## Delegate only when the user says so

5. **A bounded build** — `implementer` or `general-purpose`. By default one builder at a time in the
   shared tree, so tests, verifier and click test see its diff directly. Use `isolation: "worktree"`
   when another session works in this checkout, two builders run at once, or the tree holds
   uncommitted changes that are not this step's — never a builder beside those edits, never two in
   one tree. A worktree step is committed to its branch, verified there, and brought back with
   `git cherry-pick --no-commit` after a read-only preflight: the step is one commit, and its files
   (both sides of a rename) are clean in the main tree and identical in `HEAD` and in the step's
   parent — see `.claude/agents/implementer.md`. When the preflight fails or git refuses,
   the main session touches nothing and hands back to the user. In both modes the step ends
   uncommitted in the main tree and is committed only after tests, verifier and click test confirm
   it (CLAUDE.md reflex 1). One go covers every step of the plan it was given for — not the next
   plan, and not steps added after it. A plan step for `implementer` has an ID `T<n>`, an acceptance
   criterion and the command that proves it, and becomes one commit. Ask at the go whether another
   session works in this checkout.

## Do it in the main session

- An edit to one to three files, a lookup whose target is known, iterative debugging in dialogue.
- Anything the click test depends on — the main session drives the app and reads the result
  (`docs/ai/driving-the-app.md`).
- Decisions. An agent reports; it does not settle an open point from an issue or a plan.

## Limits

- At most three concurrent subagents.
- **Circuit breaker:** an `implementer` that fails its tests after two consecutive fix attempts stops
  and reports `blocked` with `iteration_limit`. Do not resend the same step unchanged.
- **Model:** `backend-format-expert` and `implementer` run on Sonnet; rerun a step on Opus when it reports
  `complexity_high` or the blast radius is wide. `verifier` runs on Opus.

## What every prompt carries

The agent knows only its prompt. A missing line is a rule it will break.

- The goal, the scope, and what is already ruled out.
- The files or the issue number to start from, the step ID if there is one, and the rule file for the
  area (the table in `CLAUDE.md`).
- Decisions from the conversation that touch the task — they are in no issue.
- Navigation: Grep, Glob and Read for code; `searchDocs` and `readDocSection` for `docs/` and `.claude/rules/` when the
  session has them (the documentation tools, spec 59).
- **The shared-tree ban, verbatim:** no `git stash`, `git reset`, `git checkout --`, no branch
  switch; an older revision only through `git show <ref>:<path>`.
- **For a built-in agent, verbatim:** start no agents of your own.
- The expected output shape — the `output-contract` skill, or the verdict format of `test-runner` and
  `verifier`. Short, with `file:line`, no pasted source.

## Trust, but read

An agent's mistakes come back in the same confident tone as its findings. Before a finding drives an
edit, check the cited `file:line` yourself. Do not re-run the whole search.
