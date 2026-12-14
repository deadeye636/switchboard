// Codex' terminal owns slash commands; app-server receives turns, not TUI keystrokes (#915).
// Only commands with an action in the conversation view are offered here. Everything else beginning
// with `/` is refused before it can become a model prompt.
'use strict';

const COMMANDS = [
  { name: 'skills', description: 'Choose a skill for this session', op: 'skills' },
  { name: 'mcp', description: 'Show this session\'s MCP servers', op: 'servers' },
  { name: 'model', description: 'Choose a model and reasoning effort', op: 'model' },
  { name: 'plan', description: 'Switch this session to Plan mode', action: 'plan' },
  { name: 'compact', description: 'Compact this conversation now', action: 'compact' },
  { name: 'new', description: 'Start a Codex conversation in this project', action: 'newSession' },
  // The TUI's `/clear` starts a new conversation; a GUI tab keeps its conversation, so it opens a new one beside it.
  { name: 'clear', description: 'Start a new Codex conversation in this project', action: 'newSession' },
  { name: 'fork', description: 'Fork this conversation', action: 'forkSession' },
  { name: 'rename', description: 'Rename this session', action: 'rename' },
  { name: 'copy', description: 'Copy the agent\'s last reply', op: 'lastReply' },
  { name: 'apps', description: 'Browse apps in Settings', action: 'apps' },
  { name: 'plugins', description: 'Browse plugins in Settings', action: 'plugins' },
  { name: 'mention', description: 'Choose a project file', action: 'mention' },
  { name: 'status', description: 'Show session status', op: 'status' },
  { name: 'pwd', description: 'Show this session\'s working directory', op: 'cwd' },
  { name: 'quit', description: 'Stop this session', action: 'stopSession' },
  { name: 'help', description: 'List available GUI commands', op: 'help' },
];

const byName = new Map(COMMANDS.map(command => [command.name, command]));
byName.set('cwd', byName.get('pwd'));
byName.set('exit', byName.get('quit'));

// The commands whose argument means something in the GUI. Every other argument is refused, not dropped.
const TAKES_ARGUMENT = new Set(['plan', 'model', 'rename']);

function commandsNow() {
  return COMMANDS.map(({ name, description }) => ({ name, description, kind: 'command', arguments: name === 'model' }));
}

function appCommandOp(text) {
  const source = String(text == null ? '' : text);
  const token = /^\s*(\S*)/.exec(source)[1];
  // A prompt that starts with an absolute path (`/etc/hosts is wrong`) is text, not a command.
  if (token.length > 1 && token.slice(1).includes('/')) return null;
  const match = /^\s*\/([^\s/]+)([\s\S]*)$/.exec(source);
  if (!match) return /^\s*\//.test(source)
    ? { error: 'Choose a supported slash command from the list.' } : null;
  const name = match[1].toLowerCase();
  const command = byName.get(name);
  if (!command) return { error: `/${name} is not available in Codex (GUI). Open this session in Terminal to use Codex terminal commands.` };
  const argument = match[2].trim();
  if (argument && !TAKES_ARGUMENT.has(command.name)) return { error: `/${name} does not take arguments in Codex (GUI).` };
  if (argument && command.name === 'plan') return { action: 'plan', prompt: argument };
  if (argument && command.name === 'model') return { op: 'model', argument };
  if (command.action) return argument ? { action: command.action, argument } : { action: command.action };
  return { op: command.op };
}

module.exports = { commandsNow, appCommandOp };
