# AGENTS.md

> **Authoritative project instructions, conventions, and rules are defined in [`CLAUDE.md`](CLAUDE.md).**
> Before executing any task, you MUST read `CLAUDE.md` and
> [`.claude/rules/agent-delegation.md`](.claude/rules/agent-delegation.md), then strictly follow all
> instructions and behavioral guidelines.

Cross-tool adapters mirror some of Claude's project resources:

- `.codex/agents/` exposes the subagent roles `test-runner` and `verifier` to Codex. The other roles exist only in
  `.claude/agents/`.
- `.agents/skills/` exposes the skill `release-notes` to Codex and points back to its authoritative workflow. The other
  skills exist only in `.claude/skills/`.

When changing an agent or skill that has an adapter, keep its Claude source and the adapter synchronized.
