'use strict';
// How a call to the app's own browser and SSH tools reads in the session flow (#952, spec 52 "In the flow"; #954), once for every reader.
//
// The app's tools are the app's, so naming them here names no CLI. A reader brings its own format down to `(tool name,
// arguments)` and asks; `null` means "not one of these, word it yourself". Only the fields named per tool below are ever read:
// what was typed, a script and a query string (it can carry a token) reach neither the label nor the step's input.
// `args: null` = the call was seen but its arguments could not be read; it gets the general wording.

const PREFIX = 'mcp__switchboard__';
const text = (v, max = 120) => { const s = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''; return s.length > max ? `${s.slice(0, max)}…` : s; };

function address(v) {
  const s = text(v, 300);
  if (!s) return '';
  try { const u = new URL(s); if (/^https?:$/.test(u.protocol)) return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`; } catch { /* a bare host */ }
  return s.replace(/[?#].*$/, '').replace(/^[^/]*@/, '');
}

const WORDS = {
  browserOpen: (a) => ['open', address(a.url)],
  browserSnapshot: () => ['read the page'],
  browserClick: (a) => ['click', text(a.ref, 20)],
  browserType: (a) => ['type into', text(a.ref, 20)],
  browserPress: () => ['press a key'],
  browserWait: () => ['wait'],
  browserScreenshot: () => ['take a picture'],
  browserConsole: () => ['read the console'],
  browserNetwork: () => ['read the network list'],
  browserEval: () => ['run a script'],
  browserClose: () => ['end'],
  // The command and the file are what the reader of the flow wants to see (#954), so they are named.
  sshHosts: () => ['list the hosts'],
  sshRun: (a) => [`on ${text(a.host, 60) || 'a host'}:`, text(a.command, 300) || 'run a command'],
  sshUpload: (a) => [`on ${text(a.host, 60) || 'a host'}:`, 'upload', text(a.local), 'to', text(a.remote) || 'the host'],
  sshDownload: (a) => [`on ${text(a.host, 60) || 'a host'}:`, 'download', text(a.remote), 'to', text(a.local) || 'the project'],
  sshResult: () => ['ask for the result'],
};

/** -> { label, tool, input } | null */
function appToolStep(name, args) {
  if (typeof name !== 'string') return null;
  const at = name.lastIndexOf(PREFIX);
  const tool = at === 0 ? name.slice(PREFIX.length) : '';
  if (!/^(browser|ssh)[A-Z]\w*$/.test(tool)) return null;
  const words = Object.prototype.hasOwnProperty.call(WORDS, tool) ? WORDS[tool](args && typeof args === 'object' ? args : {}) : ['use'];
  const said = words.filter(Boolean).join(' ');
  return { label: `${tool.startsWith('ssh') ? 'SSH' : 'Browser'}: ${said}`, tool: PREFIX + tool, input: said };
}

module.exports = { appToolStep, PREFIX };
