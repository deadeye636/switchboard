// backends/codex/queue-message.js — one message into a terminal Codex that is running (#912).
//
// `codex queue --thread <id> --message <text>`, run beside the TUI with the same CODEX_HOME: an idle session starts a turn on
// it within seconds, a busy one when its turn has ended, and the TUI draws both (measured on 0.179.0, docs/backend-formats.md,
// "A message queued from outside"). An older Codex without the command exits non-zero, which is reported and nothing else.
//
// The text is an argument, so it stands in the process list while the command runs: say that something happened, not what.
'use strict';

const os = require('os');
const { execFile } = require('child_process');
const { closeStdin, cliComplaint } = require('../cli-probe');
const { codexExecCommand } = require('./models');

const TIMEOUT_MS = 20 * 1000;
// Refused once in the measurement while the app-server daemon was changing over, and never again.
const RETRY_MS = 5 * 1000;
const THREAD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function runQueue(launch, args, env, exec) {
  return new Promise((resolve) => {
    // Not a project as the working directory: a bare `node` must not be looked up in one first (CLAUDE.md reflex 10).
    closeStdin(exec(launch.command, [...launch.args, 'queue', ...args], {
      encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true, cwd: os.tmpdir(), env: env || process.env,
    }, (err, stdout, stderr) => {
      if (!err) { resolve({ ok: true }); return; }
      // Killed at the timeout, it may have queued the message already: a second try could say it twice.
      const timedOut = !!(err.killed || err.code === 'ETIMEDOUT');
      resolve({ ok: false, final: timedOut, reason: timedOut ? 'codex queue did not answer in time' : (cliComplaint(stderr) || 'codex queue failed') });
    }));
  });
}

/**
 * The descriptor's `messageRunningSession`.
 * @param {{ sessionId: string, text: string, env?: object, wanted?: () => boolean }} message
 * @returns {Promise<{ ok: boolean, reason?: string }>} never rejects
 */
async function queueMessage({ sessionId, text, env, wanted } = {}, { exec = execFile, resolveCommand = codexExecCommand, retryMs = RETRY_MS } = {}) {
  if (typeof sessionId !== 'string' || !THREAD_ID.test(sessionId)) return { ok: false, reason: 'the session has no Codex id yet' };
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'nothing to send' };
  const launch = resolveCommand();
  if (!launch) return { ok: false, reason: 'Codex was not found on PATH' };
  const args = ['--thread', sessionId, '--message', text];
  let res = await runQueue(launch, args, env, exec);
  if (!res.ok && !res.final) {
    await new Promise((r) => { setTimeout(r, retryMs); });
    if (typeof wanted === 'function' && !wanted()) return { ok: true };
    res = await runQueue(launch, args, env, exec);
  }
  return res.ok ? { ok: true } : { ok: false, reason: res.reason };
}

module.exports = { queueMessage };
