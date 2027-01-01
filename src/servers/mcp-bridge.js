/**
 * mcp-bridge.js — Per-session WebSocket MCP server for Switchboard.
 *
 * Each Claude CLI PTY gets its own MCP server so the CLI can send
 * openDiff / openFile / closeAllDiffTabs / getDiagnostics calls
 * to Switchboard's file panel instead of a VS Code extension.
 */

const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { noteWork } = require('../perf');
const { DIFF_TOOLS, OPEN_WAIT_MS, MAX_WAIT_SECONDS, createDiffReviews } = require('./diff-tools');
const { DISCOVERY_TOOLS, run: runDiscoveryTool } = require('./discovery-tools');
const { reviewTools, REVIEW_TOOL_NAMES, run: runReviewTool } = require('./review-tools');
const { taskTools, TASK_TOOL_NAMES, run: runTaskTool } = require('./task-tools');
const { BROWSER_TOOLS, BROWSER_TOOL_NAMES, run: runBrowserTool } = require('./browser-tools');
const { SSH_TOOLS, SSH_TOOL_NAMES, run: runSshTool } = require('./ssh-tools');
const { contextToolsFor, CONTEXT_TOOL_NAMES, run: runContextTool } = require('./context-tools');
const { CHECK_TOOLS, CHECK_TOOL_NAMES, run: runCheckTool } = require('./check-tools');
const { DOCS_TOOLS, DOCS_TOOL_NAMES, run: runDocsTool } = require('./docs-tools');

// Where Claude looks for IDE lock files. Follows the isolated home (#241): SWITCHBOARD_STORE_CLAUDE
// names the projects dir, the home is its parent. Resolved per call — the bridge is required at load,
// long before a lock is written. Without this a demo/sandbox run dropped its lock files into the user's
// real `~/.claude/ide`, where their real CLI sessions would find them.
function ideDir() {
  const store = process.env.SWITCHBOARD_STORE_CLAUDE;
  return store ? path.join(path.dirname(store), 'ide') : path.join(os.homedir(), '.claude', 'ide');
}

// sessionId → ServerEntry
const servers = new Map();

// The app-wide HTTP listener (src/servers/mcp-http.js) is lazy and lives in its own module to keep this
// one transport-free. It registers a closer here when it first binds, so `shutdownAll` can take it down
// with the per-session entries on app quit without this module requiring the HTTP one (no cycle).
let httpListenerCloser = null;
function setHttpListenerCloser(fn) { httpListenerCloser = typeof fn === 'function' ? fn : null; }

// May the bridge read the path a client names (#780)? A network path no project is on is an SMB connection
// to whoever named it, and the path here comes from the model. main.js sets the real answer at boot
// (`setPathGuard`); until then every network path is refused, so a bridge started first fails closed.
const { isForeignNetworkPath, FOREIGN_NETWORK_REASON } = require('../app/network-path');
const { isInside } = require('../app/path-containment');
let refusePath = (p) => isForeignNetworkPath(p, []) || isForeignNetworkPath(path.resolve(String(p || '')), []);
function setPathGuard(fn) { if (typeof fn === 'function') refusePath = fn; }

// ── Helpers ──────────────────────────────────────────────────────────

function ensureIdeDir() {
  fs.mkdirSync(ideDir(), { recursive: true });
}

// How long a pending openDiff waits for the renderer before the CLI's tools/call
// is released with a rejection — guards against a renderer reload/crash that would
// otherwise leave the call hanging until session end (issue #76).
const DIFF_TIMEOUT_MS = 10 * 60 * 1000;

/** Build the JSON-RPC 2.0 response envelope. */
function rpcResult(id, result) {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function rpcError(id, code, message) {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

// ── MCP Tool Schemas ─────────────────────────────────────────────────

const MCP_TOOLS = [
  {
    name: 'openDiff',
    description: 'Open a diff view for a file edit',
    inputSchema: {
      type: 'object',
      properties: {
        old_file_path: { type: 'string' },
        new_file_path: { type: 'string' },
        new_file_contents: { type: 'string' },
        tab_name: { type: 'string' },
      },
      required: ['old_file_path', 'new_file_path', 'new_file_contents', 'tab_name'],
    },
  },
  {
    name: 'openFile',
    description: 'Open a file in the editor',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        preview: { type: 'boolean' },
        startText: { type: 'string' },
        endText: { type: 'string' },
        selectToEndOfLine: { type: 'boolean' },
        makeFrontmost: { type: 'boolean' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'close_tab',
    description: 'Close a specific diff tab by name',
    inputSchema: {
      type: 'object',
      properties: { tab_name: { type: 'string' } },
      required: ['tab_name'],
    },
  },
  {
    name: 'closeAllDiffTabs',
    description: 'Close all open diff tabs',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'getDiagnostics',
    description: 'Get diagnostics for a file',
    inputSchema: {
      type: 'object',
      properties: { uri: { type: 'string' } },
    },
  },
];

// ── Tool groups ──────────────────────────────────────────────────────
//
// A group is a named set of tools a transport exposes. Claude's WebSocket path exposes exactly one —
// `ide`, the five tools above. An http registration may open the agent-facing `diff` group instead.
// Both name a tool `openDiff`, which is why dispatch (TOOL_HANDLERS, below) is by group, not by name.
// Nothing in a group names a backend.
const TOOL_GROUPS = {
  ide: MCP_TOOLS,
  diff: DIFF_TOOLS,
  discovery: DISCOVERY_TOOLS,
  browser: BROWSER_TOOLS,
  ssh: SSH_TOOLS,
  // What the session's backend can answer (spec 56).
  context: (entry) => contextToolsFor(entry.context),
  check: CHECK_TOOLS,
  docs: DOCS_TOOLS,
  // Built per registration: `startReview`'s `backend` enum is the runner's targets when the list is asked (spec 39).
  review: (entry) => {
    let targets = [];
    try { targets = typeof entry.review.targets === 'function' ? entry.review.targets() : []; } catch { targets = []; }
    return reviewTools(targets);
  },
  // Likewise for `startTask` (spec 41): the task runner's targets when the list is asked.
  tasks: (entry) => {
    let targets = [];
    try { targets = typeof entry.tasks.targets === 'function' ? entry.tasks.targets() : []; } catch { targets = []; }
    return taskTools(targets);
  },
};

// A group whose tools need a per-registration object is offered only when the registration carries it.
function groupOff(entry, group) {
  return (group === 'discovery' && !entry.discovery) || (group === 'review' && !entry.review)
    || (group === 'tasks' && !entry.tasks) || (group === 'browser' && !entry.browser)
    || (group === 'ssh' && !entry.ssh) || (group === 'context' && !entry.context)
    || (group === 'check' && !entry.check) || (group === 'docs' && !entry.docs);
}

// The tools an entry exposes, assembled from the groups its transport was opened with. A `ws` entry
// carries `['ide']`, so `[...MCP_TOOLS]` is rebuilt in the same order and the serialized `tools/list`
// reply is byte-for-byte what `{ tools: MCP_TOOLS }` produced before groups existed.
function toolsFor(entry) {
  const tools = [];
  for (const group of entry.groups) {
    // The `discovery` group is offered only when the registration carries its reader, `review` and `tasks` their runner.
    if (groupOff(entry, group)) continue;
    const groupTools = typeof TOOL_GROUPS[group] === 'function' ? TOOL_GROUPS[group](entry) : TOOL_GROUPS[group];
    if (groupTools) tools.push(...groupTools);
  }
  return tools;
}

// ── JSON-RPC Message Handler ─────────────────────────────────────────

function handleMessage(entry, raw, log) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    log.warn('[mcp] Received invalid JSON');
    return;
  }
  // A main-thread entry of its own, with synchronous file reads behind it (src/perf.js has the why).
  noteWork(`mcp:${(msg && msg.method) || 'reply'}`);

  const { id, method, params } = msg;

  // Notifications (no id) — fire-and-forget
  if (id === undefined || id === null) {
    // The client gave a request up (the user interrupted the turn): its answer would reach nobody, so a decision made
    // after this counts as not delivered (#912).
    if (method === 'notifications/cancelled' && typeof entry.dropRequest === 'function') entry.dropRequest(params && params.requestId);
    if (method === 'notifications/initialized') {
      log.info(`[mcp] session=${entry.sessionId} CLI initialized`);
    }
    return;
  }

  // Requests (have id) — must respond
  switch (method) {
    case 'initialize':
      return sendResult(entry, id, {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'Switchboard', version: '1.0.0' },
      });

    case 'tools/list':
      return sendResult(entry, id, { tools: toolsFor(entry) });

    case 'tools/call':
      return handleToolCall(entry, id, params, log);

    default:
      log.debug(`[mcp] session=${entry.sessionId} unhandled method: ${method}`);
      return sendError(entry, id, -32601, `Method not found: ${method}`);
  }
}

// `sendResult`/`sendError` build the JSON-RPC frame and hand it to the entry's reply callback — the
// one seam between the request handling and the transport that carried the request. Everything above
// and below here is transport-free; only `entry.reply` knows a WebSocket from an HTTP response.
// The reply's own answer is handed back: `false` says the client had hung up (an http entry knows that).
function sendResult(entry, id, result) {
  return entry.reply(rpcResult(id, result));
}

function sendError(entry, id, code, message) {
  entry.reply(rpcError(id, code, message));
}

/**
 * The window a notice is addressed to: the one that RENDERS this session (#393), resolved PER SEND.
 *
 * Two decisions live in this one line. The window is resolved rather than captured — a bridge outlives
 * any window reopen, and the captured one addressed a window that no longer existed: nothing appeared,
 * nothing errored, and every diff sat out its full timeout (#392). And it is the session's own window
 * rather than the main one, so a review opens where the user is looking and where the CLI that asked
 * for it is running.
 *
 * The second decision is what makes `rejectPendingDiffsForWindow` necessary: a diff can now live in a
 * window whose ordinary lifecycle — closed by hand, auto-closed when its last session leaves — ends
 * while the CLI's call is still open.
 */
function targetWindow(entry) {
  const win = typeof entry.getWindow === 'function' ? entry.getWindow(entry.sessionId) : null;
  return win && !win.isDestroyed() ? win : null;
}

/**
 * Send once the window can actually receive it.
 *
 * A window made by the same gesture that triggered this is still loading, and Electron drops a `send`
 * to a renderer that does not exist yet — silently. A restored window registers its sessions before it
 * finishes loading, so a CLI reconnecting at launch can open a diff into nothing and then wait out the
 * full timeout. Same fix as `open-view-in-window` in app/detach.js.
 */
function sendWhenReady(win, channel, ...args) {
  const deliver = () => {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args);
  };
  if (win.webContents.isLoading && win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', deliver);
  } else {
    deliver();
  }
}

// ── Tool Call Dispatch ───────────────────────────────────────────────

async function handleToolCall(entry, rpcId, params, log) {
  const toolName = params?.name;
  const args = params?.arguments || {};

  // An entry opened with the `diff` group gets that group's handlers; a name no group of the entry
  // carries falls through to the `ide` switch below (a `ws` entry never has another group).
  for (const group of entry.groups) {
    if (groupOff(entry, group)) continue;
    // Own properties only: a client's tool name like `constructor` must not reach what the table inherits.
    const table = Object.hasOwn(TOOL_HANDLERS, group) ? TOOL_HANDLERS[group] : null;
    const handler = table && typeof toolName === 'string' && Object.hasOwn(table, toolName) ? table[toolName] : null;
    if (typeof handler === 'function') return handler(entry, rpcId, args, log);
  }
  if (!entry.groups.includes('ide')) {
    return sendError(entry, rpcId, -32602, `Unknown tool: ${toolName}`);
  }

  switch (toolName) {
    case 'openDiff':
      return handleOpenDiff(entry, rpcId, args, log);
    case 'openFile':
      return handleOpenFile(entry, rpcId, args, log);
    case 'close_tab':
      return handleCloseTab(entry, rpcId, args, log);
    case 'closeAllDiffTabs':
      return handleCloseAllDiffTabs(entry, rpcId, log);
    case 'getDiagnostics':
      return handleGetDiagnostics(entry, rpcId);
    default:
      return sendError(entry, rpcId, -32602, `Unknown tool: ${toolName}`);
  }
}

async function handleOpenDiff(entry, rpcId, args, log) {
  const { old_file_path, new_file_contents, tab_name } = args;
  if (typeof old_file_path === 'string' && refusePath(old_file_path)) {
    log.info(`[mcp] session=${entry.sessionId} openDiff refused: a network path no project is on`);
    return sendError(entry, rpcId, -32602, FOREIGN_NETWORK_REASON);
  }

  // Read the current file from disk
  let oldContent = '';
  try {
    oldContent = fs.readFileSync(old_file_path, 'utf8');
  } catch {
    log.debug(`[mcp] Could not read ${old_file_path} — treating as new file`);
  }

  const result = await awaitDiff(entry, rpcId, log, {
    oldFilePath: old_file_path, oldContent, newContent: new_file_contents, tabName: tab_name,
  });

  // Send JSON-RPC response back to Claude CLI
  if (result.action === 'accept-edited') {
    // User accepted with edits — return FILE_SAVED + new content
    sendResult(entry, rpcId, {
      content: [
        { type: 'text', text: 'FILE_SAVED' },
        { type: 'text', text: result.content },
      ],
    });
  } else if (result.action === 'accept') {
    // User closed tab (accept as-is)
    sendResult(entry, rpcId, {
      content: [{ type: 'text', text: 'TAB_CLOSED' }],
    });
  } else {
    // User rejected
    sendResult(entry, rpcId, {
      content: [{ type: 'text', text: 'DIFF_REJECTED' }],
    });
  }
}

/**
 * Register a pending diff, send it to the window that renders the session, and wait for the answer
 * ({ action: 'accept' | 'accept-edited' | 'reject', content }). Shared by both openDiff dialects: they
 * differ in how a path is read and how the answer is worded, never in this lifecycle.
 */
async function awaitDiff(entry, rpcId, log, { oldFilePath, oldContent, newContent, tabName, diffId = crypto.randomUUID(), outlivesCall = false }) {
  // A registration may set a shorter cap (`entry.diffTimeoutMs`); unset keeps DIFF_TIMEOUT_MS.
  const timeoutMs = entry.diffTimeoutMs > 0 ? entry.diffTimeoutMs : DIFF_TIMEOUT_MS;

  // Create a promise that resolves when the user acts on the diff — or, if the
  // renderer never answers (reload/crash), when a timeout fires so the CLI's
  // tools/call doesn't hang until session end (issue #76).
  const diffPromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      const expired = entry.pendingDiffs.get(diffId);
      if (!expired) return;
      entry.pendingDiffs.delete(diffId);
      // The window showing it is told, or its buttons would go on offering an answer nobody takes.
      try { if (expired.win && !expired.win.isDestroyed()) expired.win.webContents.send('mcp-diff-expired', entry.sessionId, diffId); } catch { /* the window is going */ }
      log.warn(`[mcp] session=${entry.sessionId} diff ${diffId} timed out undecided`);
      resolve({ action: 'reject', reason: 'timeout' });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    // `win` is which window this diff's view was SENT to, and it is not the same question as
    // "which window renders the session": the session can move afterwards, and the view does not
    // follow it. Only the window actually showing the diff can answer for it, so that is the one
    // whose death has to reject the call.
    entry.pendingDiffs.set(diffId, { resolve, rpcId, tabName, timer, win: null });
  });

  // Send to renderer
  const diffWindow = targetWindow(entry);
  if (diffWindow) {
    const pending = entry.pendingDiffs.get(diffId);
    if (pending) pending.win = diffWindow;
    sendWhenReady(diffWindow, 'mcp-open-diff', entry.sessionId, diffId, {
      oldFilePath,
      oldContent,
      newContent,
      tabName,
      // The agent goes on while the user decides (#912), so what opens next must not answer this one.
      ...(outlivesCall ? { outlivesCall: true } : {}),
    });
  }

  // Await user action
  return diffPromise;
}

/**
 * The agent-facing `openDiff` (group `diff`). Same pending-diff lifecycle as Claude's, but the call answers PENDING when the
 * user takes longer than a model waits (#912, diff-tools.js), and with the stricter
 * path rules of spec 34: the path is the model's, with no IDE protocol vouching for it. The server
 * writes NOTHING (reflex 11 is about files a CLI reads; the agent applies an accepted result itself).
 */
async function handleAgentOpenDiff(entry, rpcId, args, log) {
  const { filePath, newContent, tabName } = args;
  if (typeof filePath !== 'string' || !filePath.trim() || typeof newContent !== 'string') {
    return sendError(entry, rpcId, -32602, 'openDiff needs a filePath and a newContent string');
  }
  if (!entry.projectPath) {
    return sendError(entry, rpcId, -32602, 'This session has no project to resolve the path against');
  }
  const resolved = path.resolve(entry.projectPath, filePath);
  // Lexical network check first: nothing is stat'ed or read on a path that is an SMB connection to a stranger.
  if (refusePath(filePath) || refusePath(resolved)) {
    log.info(`[mcp] session=${entry.sessionId} openDiff refused: a network path no project is on`);
    return sendError(entry, rpcId, -32602, FOREIGN_NETWORK_REASON);
  }
  // Real-path containment (reflex 13): a link out of the project is outside it.
  if (!isInside(resolved, entry.projectPath)) {
    log.info(`[mcp] session=${entry.sessionId} openDiff refused: a path outside the project`);
    return sendError(entry, rpcId, -32602, 'The path is outside the session project');
  }

  let oldContent = '';
  try {
    oldContent = fs.readFileSync(resolved, 'utf8');
  } catch {
    log.debug('[mcp] openDiff target not readable — treating as new file');
  }

  const reviews = entry.diffReviews;
  const review = reviews.open();
  awaitDiff(entry, rpcId, log, {
    diffId: review.id,
    outlivesCall: true,
    oldFilePath: resolved,
    oldContent,
    newContent,
    tabName: typeof tabName === 'string' && tabName ? tabName : path.basename(resolved),
  }).then((result) => reviews.settle(review, result), (err) => {
    log.warn(`[mcp] session=${entry.sessionId} the diff could not be shown: ${err && err.name}`);
    reviews.settle(review, { action: 'reject', reason: 'not shown' });
  });
  await answerReview(entry, rpcId, review, entry.diffWaitMs > 0 ? entry.diffWaitMs : OPEN_WAIT_MS);
}

/** Wait for the review up to `waitMs`, then answer with what it is now. */
async function answerReview(entry, rpcId, review, waitMs) {
  await entry.diffReviews.wait(review, waitMs);
  const text = entry.diffReviews.answer(review);
  const delivered = sendResult(entry, rpcId, { content: [{ type: 'text', text }] }) !== false;
  entry.diffReviews.answered(review, text, delivered);
}

/** The agent-facing `diffResult` (#912): only a review of this very registration, by the id `openDiff` answered. */
async function handleDiffResult(entry, rpcId, args) {
  const review = entry.diffReviews.get(args.id);
  if (!review) {
    sendResult(entry, rpcId, { isError: true, content: [{ type: 'text', text: 'No such diff review in this session.' }] });
    return;
  }
  const seconds = Number(args.waitSeconds);
  await answerReview(entry, rpcId, review, Number.isFinite(seconds) ? Math.min(MAX_WAIT_SECONDS, Math.max(0, seconds)) * 1000 : 0);
}

// Handlers per group, for groups whose tool names may collide with another group's. `ide` is not listed:
// its tools keep the switch in handleToolCall, untouched.
// The discovery handlers are thin: the pure `run` (discovery-tools.js) decides the result, this only sends it.
function discoveryHandler(toolName) {
  return async (entry, rpcId, args, log) => {
    sendResult(entry, rpcId, await runDiscoveryTool(toolName, args, { reader: entry.discovery, log }));
  };
}

// The review handlers likewise: the pure `run` (review-tools.js) asks the registration's runner.
function reviewHandler(toolName) {
  return async (entry, rpcId, args, log) => {
    sendResult(entry, rpcId, await runReviewTool(toolName, args, { runner: entry.review, log }));
  };
}

// And the task handlers: the pure `run` (task-tools.js) asks the registration's task runner.
function taskHandler(toolName) {
  return async (entry, rpcId, args, log) => {
    sendResult(entry, rpcId, await runTaskTool(toolName, args, { runner: entry.tasks, log }));
  };
}

// And the browser handlers (#952): the pure `run` (browser-tools.js) works the registration's own browser.
function browserHandler(toolName) {
  return async (entry, rpcId, args, log) => {
    sendResult(entry, rpcId, await runBrowserTool(toolName, args, { browser: entry.browser, log }));
  };
}

// And the SSH handlers (#954): the pure `run` (ssh-tools.js) asks the registration's own object.
function sshHandler(toolName) {
  return async (entry, rpcId, args, log) => {
    sendResult(entry, rpcId, await runSshTool(toolName, args, { ssh: entry.ssh, log }));
  };
}

// And the context handlers (#963): the pure `run` (context-tools.js) asks the registration's own object.
function contextHandler(toolName) {
  return async (entry, rpcId, args, log) => {
    sendResult(entry, rpcId, await runContextTool(toolName, args, { context: entry.context, log }));
  };
}

// And the handlers of a project check's session (#964): the pure `run` (check-tools.js) hands the lists to the run's object.
function checkHandler(toolName) {
  return async (entry, rpcId, args, log) => {
    sendResult(entry, rpcId, await runCheckTool(toolName, args, { check: entry.check, log }));
  };
}

// And the documentation handlers (#973): the pure `run` (docs-tools.js) asks the registration's own reader.
function docsHandler(toolName) {
  return async (entry, rpcId, args, log) => {
    sendResult(entry, rpcId, await runDocsTool(toolName, args, { docs: entry.docs, log }));
  };
}

const TOOL_HANDLERS = {
  diff: { openDiff: handleAgentOpenDiff, diffResult: handleDiffResult },
  discovery: Object.fromEntries(DISCOVERY_TOOLS.map((t) => [t.name, discoveryHandler(t.name)])),
  review: Object.fromEntries(REVIEW_TOOL_NAMES.map((name) => [name, reviewHandler(name)])),
  tasks: Object.fromEntries(TASK_TOOL_NAMES.map((name) => [name, taskHandler(name)])),
  browser: Object.fromEntries(BROWSER_TOOL_NAMES.map((name) => [name, browserHandler(name)])),
  ssh: Object.fromEntries(SSH_TOOL_NAMES.map((name) => [name, sshHandler(name)])),
  context: Object.fromEntries(CONTEXT_TOOL_NAMES.map((name) => [name, contextHandler(name)])),
  check: Object.fromEntries(CHECK_TOOL_NAMES.map((name) => [name, checkHandler(name)])),
  docs: Object.fromEntries(DOCS_TOOL_NAMES.map((name) => [name, docsHandler(name)])),
};

async function handleOpenFile(entry, rpcId, args, log) {
  const { filePath, preview, startText, endText } = args;
  if (typeof filePath === 'string' && refusePath(filePath)) {
    log.info(`[mcp] session=${entry.sessionId} openFile refused: a network path no project is on`);
    return sendError(entry, rpcId, -32602, FOREIGN_NETWORK_REASON);
  }

  let content = '';
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    log.debug(`[mcp] Could not read ${filePath}: ${err.message}`);
  }

  const fileWindow = targetWindow(entry);
  if (fileWindow) {
    sendWhenReady(fileWindow, 'mcp-open-file', entry.sessionId, {
      filePath,
      content,
      preview: preview ?? false,
      startText: startText || '',
      endText: endText || '',
    });
  }

  sendResult(entry, rpcId, {
    content: [{ type: 'text', text: 'ok' }],
  });
}

async function handleCloseTab(entry, rpcId, args, log) {
  const { tab_name } = args;
  log.debug(`[mcp] session=${entry.sessionId} close_tab: ${tab_name}`);

  // Find the pending diff by tab_name
  for (const [diffId, pending] of entry.pendingDiffs) {
    if (pending.tabName === tab_name) {
      entry.pendingDiffs.delete(diffId);
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve({ action: 'accept' });

      // Notify the window that is actually SHOWING it, which is not necessarily the one that renders
      // the session now — a session can move while its diff stays where it was opened.
      const closeWindow = (pending.win && !pending.win.isDestroyed()) ? pending.win : targetWindow(entry);
      if (closeWindow) {
        closeWindow.webContents.send('mcp-close-tab', entry.sessionId, diffId);
      }
      break;
    }
  }

  sendResult(entry, rpcId, {
    content: [{ type: 'text', text: 'ok' }],
  });
}

async function handleCloseAllDiffTabs(entry, rpcId, log) {
  log.debug(`[mcp] session=${entry.sessionId} closeAllDiffTabs`);

  // Resolve all pending diffs as TAB_CLOSED, collecting the windows they were shown in — several
  // diffs of one session can sit in different windows.
  const showing = new Set();
  for (const [, pending] of entry.pendingDiffs) {
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.win && !pending.win.isDestroyed()) showing.add(pending.win);
    pending.resolve({ action: 'accept' });
  }
  entry.pendingDiffs.clear();

  // The window rendering the session may hold none of them, and a window that held one may hold
  // nothing else — so tell both kinds. The renderer's own close is keyed by session, so a window with
  // nothing to close simply does nothing.
  const current = targetWindow(entry);
  if (current) showing.add(current);
  for (const win of showing) {
    win.webContents.send('mcp-close-all-diffs', entry.sessionId);
  }

  sendResult(entry, rpcId, {
    content: [{ type: 'text', text: 'ok' }],
  });
}

async function handleGetDiagnostics(entry, rpcId) {
  sendResult(entry, rpcId, {
    content: [{ type: 'text', text: '[]' }],
  });
}

// ── Public API ───────────────────────────────────────────────────────

/**
 * Start an MCP WebSocket server for a session.
 * @param getWindow a GETTER for the window its notices go to — never a window (see targetWindow).
 * @returns {{ port: number, authToken: string }}
 */
async function startMcpServer(sessionId, workspaceFolders, getWindow, log) {
  ensureIdeDir();

  const authToken = crypto.randomUUID();

  // Bind to an OS-assigned port (port: 0) and wait for 'listening' before reading
  // the actual port — this removes the old findFreePort probe/release/rebind TOCTOU
  // race and ensures we never advertise a port that isn't accepting yet (issue #76).
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    // Cap frame size: ws defaults to 100 MiB and every frame is JSON.parsed on
    // the broker (main) process. 8 MiB comfortably covers large diffs while a
    // same-user client can't spike RSS / block the event loop with giant frames.
    maxPayload: 8 * 1024 * 1024,
    handleProtocols: (protocols) => {
      if (protocols.has('mcp')) return 'mcp';
      return false;
    },
  });
  await new Promise((resolve, reject) => {
    const onListening = () => { wss.off('error', onError); resolve(); };
    const onError = (err) => { wss.off('listening', onListening); reject(err); };
    wss.once('listening', onListening);
    wss.once('error', onError);
  });
  const port = wss.address().port;

  const lockFilePath = path.join(ideDir(), `${port}.lock`);
  const lockData = JSON.stringify({
    pid: process.pid,
    workspaceFolders,
    ideName: 'Switchboard',
    transport: 'ws',
    runningInWindows: false,
    authToken,
  });
  // Create lockfile only readable by user (it contains the MCP auth token).
  // If the file already exists with wider permissions (from an older build
  // before this hardening), chmodSync tightens it before the new content is written.
  if (fs.existsSync(lockFilePath)) {
    try { fs.chmodSync(lockFilePath, 0o600); } catch {}
  }
  fs.writeFileSync(lockFilePath, lockData, { encoding: 'utf8', mode: 0o600 });

  const entry = {
    sessionId,
    wss,
    port,
    authToken,
    lockFilePath,
    getWindow,
    ws: null,
    kind: 'ws',
    groups: ['ide'],
    pendingDiffs: new Map(),
  };
  // The reply callback is the only place a kind differs. For a WebSocket entry it writes exactly what
  // `entry.ws.send` wrote before the seam existed — the same frame, behind the same OPEN-state guard,
  // reading `entry.ws` live so a reconnection is still answered on the current socket. A later HTTP
  // entry supplies its own reply; nothing else in this module asks which transport answered.
  entry.reply = (frame) => {
    if (entry.ws && entry.ws.readyState === 1) entry.ws.send(frame);
  };

  wss.on('connection', (ws, req) => {
    // Validate auth
    const headerAuth = req.headers['x-claude-code-ide-authorization'];
    if (headerAuth !== authToken) {
      log.warn(`[mcp] session=${sessionId} rejected connection: bad auth`);
      ws.close(4001, 'Unauthorized');
      return;
    }

    log.info(`[mcp] session=${sessionId} CLI connected on port ${port}`);

    // Close any previous connection
    if (entry.ws) {
      try { entry.ws.close(); } catch {}
    }
    entry.ws = ws;

    ws.on('message', (data) => {
      handleMessage(entry, data.toString(), log);
    });

    ws.on('close', () => {
      if (entry.ws === ws) entry.ws = null;
      log.debug(`[mcp] session=${sessionId} CLI disconnected`);
    });

    ws.on('error', (err) => {
      log.debug(`[mcp] session=${sessionId} ws error: ${err.message}`);
    });
  });

  wss.on('error', (err) => {
    log.error(`[mcp] session=${sessionId} server error: ${err.message}`);
  });

  servers.set(sessionId, entry);
  log.info(`[mcp] session=${sessionId} server started on port ${port}`);

  return { port, authToken };
}

// ── HTTP transport seam ──────────────────────────────────────────────
//
// The streamable-HTTP listener (src/servers/mcp-http.js) reuses THIS registry and request handling for
// an `http` entry, modelled on the `ws` one above. It owns the socket, the Bearer token and the reply
// shape (JSON body vs SSE); everything below here — the registry, `resolvePendingDiff`,
// `rejectPendingDiffsForWindow`, `rekeyMcpServer`, `shutdownMcpServer` — treats the two kinds alike.

/**
 * Create and register an `http` entry in the shared registry.
 *
 * It carries no socket, lock file or `wss`: the HTTP module supplies `entry.reply`, routing each frame
 * to the response that carried its request id. `getWindow` and `groups` work exactly as for a `ws` entry,
 * so `targetWindow`, the pending-diff lifecycle and `toolsFor` need no transport-specific branch.
 */
function createHttpEntry({ sessionId, getWindow, groups, projectPath, diffTimeoutMs, diffWaitMs, diffNoticeGraceMs, notifySession, discovery, review, tasks, browser, ssh, context, check, docs }) {
  const entry = {
    sessionId,
    kind: 'http',
    discovery: discovery || null,
    review: review || null,
    tasks: tasks || null,
    browser: browser || null,
    ssh: ssh || null,
    context: context || null,
    check: check || null,
    docs: docs || null,
    projectPath: projectPath || null,
    diffTimeoutMs: diffTimeoutMs > 0 ? diffTimeoutMs : 0,
    diffWaitMs: diffWaitMs > 0 ? diffWaitMs : 0,
    // What `openDiff` answered PENDING for, and the way to tell the session of a late decision (#912).
    diffReviews: createDiffReviews({ notify: notifySession || null, ...(diffNoticeGraceMs >= 0 ? { graceMs: diffNoticeGraceMs } : {}) }),
    groups: Array.isArray(groups) ? groups : [],
    getWindow,
    ws: null,
    pendingDiffs: new Map(),
    reply: () => {},
  };
  servers.set(sessionId, entry);
  return entry;
}

/**
 * Dispatch one raw JSON-RPC message through the shared handler.
 *
 * `async` so a caller can `await` it: `handleMessage` returns the `tools/call` promise, so a rejection
 * from a tool handler surfaces here instead of becoming an unhandled rejection — the HTTP module's
 * handler-wrap depends on that to answer an error without taking the listener down.
 */
async function dispatchMessage(entry, raw, log) {
  return handleMessage(entry, raw, log);
}

/** The tool manifest an entry exposes — used for an HTTP entry's `tools/list` and `server/discover`. */
function toolsForEntry(entry) {
  return toolsFor(entry);
}

/**
 * Shut down the MCP server for a session.
 *
 * Two things this owes whoever is still looking at a review of that session (#405).
 *
 * The answer is a REJECTION. It used to be `accept`, which said the user approved every edit still on
 * screen — nobody approved anything, the process ended. For a CLI that died with it the answer changes
 * nothing, but the same call also settles the diffs of a session whose PTY exited while the CLI lives
 * on, and "the session ended" is not "yes, write it".
 *
 * And the renderer has to be TOLD. Nothing else clears those surfaces: the entries stayed in the file
 * panel, the pager kept counting them, and answering one sent `mcpDiffResponse` into a bridge that had
 * already answered for it. Same two kinds of window as `closeAllDiffTabs` — the ones a diff was shown
 * in, plus the one rendering the session now, which may hold none of them.
 */
function shutdownMcpServer(sessionId, log) {
  const entry = servers.get(sessionId);
  if (!entry) return;

  if (entry.diffReviews) entry.diffReviews.close();
  // Resolve all pending diffs — rejected, and collect the windows showing them.
  const showing = new Set();
  let answered = 0;
  for (const [, pending] of entry.pendingDiffs) {
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.win && !pending.win.isDestroyed()) showing.add(pending.win);
    pending.resolve({ action: 'reject', reason: 'session ended' });
    answered++;
  }
  entry.pendingDiffs.clear();

  // Sent even when this bridge holds nothing: a review whose call already timed out is gone from
  // `pendingDiffs` while its card is still on screen, and that card can only be cleared from here.
  // The whole block is guarded, resolving the window included: this also runs on the way out of the
  // app, where every window is somewhere between alive and destroyed, and a throw here would take
  // the lock-file cleanup below with it.
  try {
    const current = targetWindow(entry);
    if (current) showing.add(current);
    for (const win of showing) {
      try { win.webContents.send('mcp-close-all-diffs', entry.sessionId); } catch {}
    }
  } catch {}
  if (answered && log) {
    log.info(`[mcp] session=${entry.sessionId} ended holding ${answered} unanswered review(s) — rejected and cleared`);
  }

  // Delete lock file
  try { fs.unlinkSync(entry.lockFilePath); } catch {}

  // The entry is gone from the registry NOW — a relaunch under the same id must not find this one —
  // but the socket outlives it by a turn. `handleOpenDiff` is still parked on the promise resolved
  // above; it writes its DIFF_REJECTED in a microtask, and closing here synchronously would take the
  // socket out from under the answer this function just decided to give. `sendResult` reads
  // `entry.ws`, not the registry, so the reply still finds its way out.
  servers.delete(sessionId);
  setImmediate(() => {
    if (entry.ws) {
      try { entry.ws.close(); } catch {}
    }
    try { entry.wss.close(); } catch {}
  });
}

/**
 * Shut down all MCP servers (app quit).
 *
 * The per-session entries first — each rejects its open diffs and tells the renderer (#405), for an
 * `http` entry exactly as for a `ws` one. Then the shared HTTP listener itself, if one was ever bound:
 * its session entries are already gone from the registry by the loop above, so this only closes the
 * socket and any open server→client streams.
 */
function shutdownAll(log) {
  for (const sessionId of servers.keys()) {
    shutdownMcpServer(sessionId, log);
  }
  if (httpListenerCloser) {
    try { httpListenerCloser(log); } catch {}
  }
}

/**
 * Resolve a pending diff from the renderer.
 * @param {string} action - 'accept' | 'accept-edited' | 'reject'
 * @param {string|null} editedContent - modified content (for accept-edited)
 */
function resolvePendingDiff(sessionId, diffId, action, editedContent) {
  const entry = servers.get(sessionId);
  if (!entry) return;

  const pending = entry.pendingDiffs.get(diffId);
  if (!pending) return;

  entry.pendingDiffs.delete(diffId);
  if (pending.timer) clearTimeout(pending.timer);
  pending.resolve({ action, content: editedContent });
}

/**
 * A window is going away — answer every diff it was showing (#393).
 *
 * This is the price of opening a review where the user is looking. While a diff could only live in the
 * main window, nothing had to do this: that window's only death was the app quitting, and quit resolves
 * everything on its way out. A window of its own dies for ordinary reasons — closed by hand, auto-closed
 * when its last session leaves — and the CLI's `tools/call` is still open on the other side.
 *
 * Rejecting is the honest answer: the user closed the window rather than deciding, and the ten-minute
 * timeout that would otherwise fire is not a decision either, just a long silence.
 *
 * Returns how many were answered, so the caller can log it rather than guess.
 */
/**
 * Is this window showing a review nobody has answered yet?
 *
 * Asked before a window is taken down on the app's own initiative — a window whose last session moved
 * away is auto-closed, and in grid mode it reports no views at all, so nothing else would notice the
 * diff standing in it. Answering the call afterwards is the safety net; not destroying the window out
 * from under an open review is the actual behaviour.
 */
function hasPendingDiffsForWindow(win) {
  if (!win) return false;
  for (const entry of servers.values()) {
    for (const pending of entry.pendingDiffs.values()) {
      if (pending.win === win) return true;
    }
  }
  return false;
}

function rejectPendingDiffsForWindow(win, log) {
  if (!win) return 0;
  let answered = 0;
  for (const entry of servers.values()) {
    for (const [diffId, pending] of entry.pendingDiffs) {
      if (pending.win !== win) continue;
      entry.pendingDiffs.delete(diffId);
      if (pending.timer) clearTimeout(pending.timer);
      pending.resolve({ action: 'reject', reason: 'window closed' });
      answered++;
    }
  }
  if (answered && log) {
    log.info(`[mcp] a window closed holding ${answered} unanswered diff(s) — rejected, so no CLI waits on it`);
  }
  return answered;
}

/**
 * Re-key a server entry when session ID changes (e.g. fork).
 */
function rekeyMcpServer(oldId, newId) {
  const entry = servers.get(oldId);
  if (!entry) return;

  servers.delete(oldId);
  entry.sessionId = newId;
  servers.set(newId, entry);
}

/**
 * Clean up stale lock files from previous Switchboard runs.
 */
function cleanStaleLockFiles(log) {
  try {
    ensureIdeDir();
    const files = fs.readdirSync(ideDir());
    for (const file of files) {
      if (!file.endsWith('.lock')) continue;
      const lockPath = path.join(ideDir(), file);
      try {
        const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        // Remove Switchboard-owned locks whose recorded process is no longer
        // alive (left behind by a crashed run). process.kill(pid, 0) sends no
        // signal — it just probes existence and throws ESRCH when the PID is dead.
        if (data.ideName === 'Switchboard' && typeof data.pid === 'number') {
          let alive = true;
          try { process.kill(data.pid, 0); } catch (e) { alive = (e.code === 'EPERM'); }
          if (!alive) {
            fs.unlinkSync(lockPath);
            if (log) log.info(`[mcp] Cleaned stale lock file: ${file} (pid ${data.pid} dead)`);
          }
        }
      } catch {
        // Not our lock file or can't parse — skip
      }
    }
  } catch {
    // IDE dir may not exist yet
  }
}

module.exports = {
  startMcpServer,
  shutdownMcpServer,
  shutdownAll,
  resolvePendingDiff,
  hasPendingDiffsForWindow,
  rejectPendingDiffsForWindow,
  rekeyMcpServer,
  cleanStaleLockFiles,
  setPathGuard,
  // HTTP transport seam (src/servers/mcp-http.js)
  createHttpEntry,
  dispatchMessage,
  toolsForEntry,
  setHttpListenerCloser,
};
