'use strict';
// Three made-up catalog entries in the shape of `src/shared/mcp-addon-catalog.js`. The shipped catalog is empty (#977),
// so what reads an entry is tested with these.

const pyTool = (pkg) => [
  { runtime: 'uv', install: ['uv', 'tool', 'install', pkg], uninstall: ['uv', 'tool', 'uninstall', pkg] },
  { runtime: 'pipx', install: ['pipx', 'install', pkg], uninstall: ['pipx', 'uninstall', pkg] },
];

const entry = (id, name, summary) => ({
  id, name, summary,
  source: `https://example.invalid/${id}-mcp`,
  licence: `${name} example licence`,
  runtimes: pyTool(`${id}-mcp`),
  stdio: { command: `${id}-mcp`, args: [] },
});

module.exports = [
  entry('demo-code', 'Demo Code', 'An example server about code.'),
  entry('demo-docs', 'Demo Docs', 'An example server about documents.'),
  entry('demo-data', 'Demo Data', 'An example server about tables.'),
];
