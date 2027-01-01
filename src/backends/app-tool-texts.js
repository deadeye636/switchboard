'use strict';

// The words of the toggles that offer the app's OWN MCP tool groups (diff, discovery, review, tasks, browser, ssh, context, docs) to an
// agent. The text is the same for every backend but a few clauses (how the tools reach the CLI, whose
// approval still applies), so it is written ONCE here and each backend folder passes its own clauses in.
// This module branches on no backend id: a difference a backend needs is an argument (CLAUDE.md reflex 5).
// The prose itself names the reviewer and task modes of the targets (Claude's plan mode, Pi's approval gate, Codex' sandbox),
// as every copy did before; it describes what the OTHER agent runs in, not this backend. Each function answers `{ description, more }` for the descriptor to spread into its
// field: `description` is the one short line the settings page shows, `more` the rest as plain text (#919 T9b).
//
// The consent sentences (what leaves the machine, which vendor sees it, what is not a sandbox) are kept
// whole in `more` on purpose: shortening them is how a warning gets lost.

const { APP_TOOL_GROUPS, APP_TOOL_CONSENT } = require('../shared/backend-modes');

const OFFER = 'It is an offer: the agent has to choose the tool';
// The body of a group whose text is the same on every backend: the global page's own.
const bodyOf = (id) => APP_TOOL_GROUPS.find(g => g.id === id).more;

/**
 * diffTool. `via`: how the tools reach the CLI. `approval`: the CLI's own approval step, as a clause. `announced`: whether the
 * app can tell a running session of this CLI that a decision came late (#912).
 */
function diffTool({ via, approval, announced = false }) {
  return {
    description: 'Offers Switchboard\'s diff-review tool to the agent.',
    more: `The tool reaches the agent through ${via}. It is an offer, not a redirect: the agent has to choose the tool, ${approval}, and Switchboard never edits your files — an accepted change is applied by the agent's own tool. When you take longer than about 45 seconds the agent goes on without your decision and asks for it later. ${announced ? 'Switchboard then sends the agent a short message once you have decided, which starts a turn and costs tokens. An older version of the CLI may not take it; tell the agent yourself then.' : 'Switchboard cannot reach a running session of this CLI, so tell the agent once you have decided.'} A diff left open for 10 minutes counts as not decided.`,
  };
}

/** discoveryTools. `vendorNote`: how the cross-vendor reach reads for this CLI's vendor. */
function discoveryTools({ via, approval, vendorNote = 'a conversation of one vendor can reach another vendor\'s model' }) {
  return {
    description: 'Offers read-only tools to list, search and read this project\'s sessions and handoff packets.',
    more: `${APP_TOOL_CONSENT.discoveryWhat} They reach the agent through ${via}. ${APP_TOOL_CONSENT.discoveryReach}${vendorNote}. ${OFFER}, ${approval}, and nothing is written.`,
  };
}

/** reviewTools. `requires`: an optional sentence naming a CLI version the tools need. */
function reviewTools({ approval, requires = '' }) {
  return {
    description: 'Lets the agent ask another backend\'s agent for a read-only review.',
    more: `The tools are startReview, reviewResult and cancelReview. When the agent uses them, Switchboard starts a session of that backend in this folder, as a row in the sidebar under this one, sends it the agent's prompt, and gives the answer back. ${APP_TOOL_CONSENT.otherVendor} The other agent runs read-only (Claude's plan mode, Pi's approval gate, Codex' read-only sandbox; Switchboard refuses every action it asks about), one review at a time, for at most 10 minutes. Claude and Pi enforce read-only by those modes, not by a sandbox. Codex uses its sandbox, but a command your own Codex rules always allow, and a tool of an MCP server that says it only reads, still run outside it and can change files. On Windows, Codex needs its sandbox set up, or the reviewer can hardly read anything. ${requires ? requires + ' ' : ''}${OFFER}, and ${approval}.`,
  };
}

/** taskTools. `approval`: the CLI's own approval step, as a clause. */
function taskTools({ approval }) {
  return {
    description: 'Lets the agent hand a file-changing task to another backend\'s agent in its own worktree.',
    more: `The tools are startTask, taskResult and cancelTask. When the agent uses them, Switchboard makes a git worktree of this project on a branch of its own (in Switchboard's data folder, outside the project), starts a session of that backend there, as a row in the sidebar under this one, sends it the agent's prompt, and gives its summary and the branch back. ${APP_TOOL_CONSENT.otherVendor} Nothing is merged into the project. The other agent starts in a mode that asks before edits and commands (Claude's default mode, Pi's approval gate, Codex' strictest approval policy), and each question waits for you on its row: unanswered after 10 minutes, it is refused and the task ends. ${APP_TOOL_CONSENT.taskNotSandbox} It starts only in a project the target backend already trusts. One task at a time, for at most 30 minutes. ${OFFER}, and ${approval}.`,
  };
}

/** browserTools (#952, spec 52). `approval`: the CLI's own approval step, as a clause. */
function browserTools({ approval }) {
  return {
    description: 'Gives the agent a browser inside Switchboard that you can watch.',
    more: `${bodyOf('browserTools')} ${OFFER}, and ${approval}.`,
  };
}

/** sshTools (#954, spec 53). `approval`: the CLI's own approval step, as a clause. */
function sshTools({ approval }) {
  return {
    description: 'Lets the agent use the SSH hosts you set up for the project.',
    more: `${bodyOf('sshTools')} ${OFFER}, and ${approval}.`,
  };
}

/**
 * contextTools (#963, #1008, spec 56). `approval`: the CLI's own approval step, as a clause. `limits`: whether the app reads this CLI's
 * usage limits; `limitsOnly`: whether that is all it can answer, because the context of this CLI cannot be read.
 */
function contextTools({ approval, limits = true, limitsOnly = false }) {
  const only = limitsOnly ? ' Here only usageLimits is offered, because Switchboard cannot read how full this CLI\'s context is.'
    : limits ? '' : ' Here usageLimits is not offered, because Switchboard does not read the limits of this CLI.';
  return {
    description: limitsOnly ? 'Lets the agent see how much of your usage limits is left.'
      : `Lets the agent see ${limits ? 'its context and your usage limits,' : 'how full its own context is'} and ask for a compaction.`,
    more: `${bodyOf('contextTools')}${only} ${OFFER}, and ${approval}.`,
  };
}

/** docsTools (#973, spec 59). `approval`: the CLI's own approval step, as a clause. */
function docsTools({ approval }) {
  return {
    description: 'Lets the agent search and read this project\'s documentation by section.',
    more: `${bodyOf('docsTools')} ${OFFER}, and ${approval}.`,
  };
}

/**
 * The whole `runEndMessages` field (#941), for the backends driven over a pipe: only such a session has a queue the app's
 * message can wait in, so a terminal backend does not declare it. Its value is read by `src/app/terminal/spawn.js`.
 */
function runEndMessagesField() {
  return {
    id: 'runEndMessages', label: 'Tell the agent when its review or task ends', type: 'toggle', default: false, appliesAt: 'spawn',
    description: 'Sends the agent a message from Switchboard when a review or task it started ends.',
    more: 'Without it, the agent learns that its review or task ended only by asking reviewResult or taskResult. With it, Switchboard sends the agent one short message naming the run, its kind and how it ended, and the agent fetches the result itself. An idle agent starts a turn on it, which costs tokens you did not ask for; a busy one gets it after its running turn. The message waits while you have stopped the session (until you send something) and while you are typing in its input, and none is sent when the agent already fetched the final result, when it has ended or when the app is quitting. The conversation shows the message as sent by Switchboard. It needs the review or task tools.',
  };
}

/**
 * The two fields that release what a calling session may pick when it starts a review or task on THIS backend (#940),
 * `callerModels` and `callerEfforts`, and the `childChoices` declaration that names them. `effortOption` is the backend's
 * own effort field (`effort`, `thinking`), `effortWord` how its settings call it, `fixed` what its profiles hold. Read by the child runner, never at
 * this backend's own launch, hence `appliesAt: 'child'` and `perSession: false`.
 */
function callerChoiceFields({ effortOption, effortWord, modelNote = '', effortNote = '', fixed = 'permission mode and the approval gate' }) {
  const fields = [
    { id: 'callerModels', label: 'Models a calling agent may choose', type: 'lines', default: '', appliesAt: 'child', perSession: false,
      description: 'Models another session may ask for when it starts a review or task here, one per line.',
      more: `Empty means a calling agent cannot choose a model, and the review or task runs on the Model set here, as before. Write each model the way the Model field takes it${modelNote ? `; ${modelNote}` : ''}. A value that is not listed, or that this backend does not offer, is refused and no session starts. A chosen model that does not take the effort level set here is refused unless the agent also names a released level.` },
    { id: 'callerEfforts', label: `${effortWord} levels a calling agent may choose`, type: 'lines', default: '', appliesAt: 'child', perSession: false,
      description: `${effortWord} levels another session may ask for when it starts a review or task here, one per line.`,
      more: `Empty means a calling agent cannot choose one. Write the levels the ${effortWord} field offers.${effortNote ? ` ${effortNote}` : ''} A level that is not listed, or that the chosen model does not take, is refused and no session starts. The ${fixed} of a review or task stay fixed either way.` },
  ];
  return { fields, childChoices: { model: { option: 'model', releasedBy: 'callerModels' }, effort: { option: effortOption, releasedBy: 'callerEfforts' } } };
}

module.exports = { diffTool, discoveryTools, reviewTools, taskTools, browserTools, sshTools, contextTools, docsTools, runEndMessagesField, callerChoiceFields };
