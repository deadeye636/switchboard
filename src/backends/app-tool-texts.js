'use strict';

// The words of the toggles that offer the app's OWN MCP tool groups (diff, discovery, review, tasks) to an
// agent. The text is the same for every backend but a few clauses (how the tools reach the CLI, whose
// approval still applies), so it is written ONCE here and each backend folder passes its own clauses in.
// This module branches on no backend id: a difference a backend needs is an argument (CLAUDE.md reflex 5).
// The prose itself names the reviewer and task modes of the targets (Claude's plan mode, Pi's approval gate),
// as every copy did before; it describes what the OTHER agent runs in, not this backend. Each function answers `{ description, more }` for the descriptor to spread into its
// field: `description` is the one short line the settings page shows, `more` the rest as plain text (#919 T9b).
//
// The consent sentences (what leaves the machine, which vendor sees it, what is not a sandbox) are kept
// whole in `more` on purpose: shortening them is how a warning gets lost.

const OFFER = 'It is an offer: the agent has to choose the tool';

/** diffTool. `via`: how the tools reach the CLI. `approval`: the CLI's own approval step, as a clause. */
function diffTool({ via, approval }) {
  return {
    description: 'Offers Switchboard\'s diff-review tool to the agent.',
    more: `The tool reaches the agent through ${via}. It is an offer, not a redirect: the agent has to choose the tool, ${approval}, and Switchboard never edits your files — an accepted change is applied by the agent's own tool.`,
  };
}

/** discoveryTools. `vendorNote`: how the cross-vendor reach reads for this CLI's vendor. */
function discoveryTools({ via, approval, vendorNote = 'a conversation of one vendor can reach another vendor\'s model' }) {
  return {
    description: 'Offers read-only tools to list and read this project\'s sessions and handoff packets.',
    more: `The tools list this project's sessions, read the last turns of one, and list and read its handoff packets. They reach the agent through ${via}. What an agent reads there may come from sessions of ANY backend in the same project, so ${vendorNote}. ${OFFER}, ${approval}, and nothing is written.`,
  };
}

/** reviewTools. `requires`: an optional sentence naming a CLI version the tools need. */
function reviewTools({ approval, requires = '' }) {
  return {
    description: 'Lets the agent ask another backend\'s agent for a read-only review.',
    more: `The tools are startReview, reviewResult and cancelReview. When the agent uses them, Switchboard starts a session of that backend in this folder, as a row in the sidebar under this one, sends it the agent's prompt, and gives the answer back. The prompt and any file of this project that the other agent reads go to that backend's vendor, and the run uses that backend's account and quota. The other agent runs read-only (Claude's plan mode, Pi's approval gate; Switchboard refuses every action it asks about), one review at a time, for at most 10 minutes. Read-only is enforced by those modes, not by a sandbox. ${requires ? requires + ' ' : ''}${OFFER}, and ${approval}.`,
  };
}

/** taskTools. `approval`: the CLI's own approval step, as a clause. */
function taskTools({ approval }) {
  return {
    description: 'Lets the agent hand a file-changing task to another backend\'s agent in its own worktree.',
    more: `The tools are startTask, taskResult and cancelTask. When the agent uses them, Switchboard makes a git worktree of this project on a branch of its own (in Switchboard's data folder, outside the project), starts a session of that backend there, as a row in the sidebar under this one, sends it the agent's prompt, and gives its summary and the branch back. The prompt and any file of this project that the other agent reads go to that backend's vendor, and the run uses that backend's account and quota. Nothing is merged into the project. The other agent starts in a mode that asks before edits and commands (Claude's default mode, Pi's approval gate), and each question waits for you on its row: unanswered after 10 minutes, it is refused and the task ends. The worktree and the questions are what Switchboard asks of that CLI, not a sandbox: its own allow rules can let an edit or a command through without a question, and a path outside the worktree is not blocked. It starts only in a project the target backend already trusts. One task at a time, for at most 30 minutes. ${OFFER}, and ${approval}.`,
  };
}

module.exports = { diffTool, discoveryTools, reviewTools, taskTools };
