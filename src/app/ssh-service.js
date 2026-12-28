'use strict';
// SSH for a session's agent (#954, spec 53): one object per tool registration, over the host list (`ssh-hosts.js`), the programs
// (`ssh-exec.js`) and the question (`consent.js`). Also the settings pages' doors.
//
// Every action is a JOB: the questions, the host's key and the run itself, one after the other. The tool call waits for it, but not
// longer than a tool call may take; after that it answers with an id and the agent asks again (E9). So a question that waits for the
// user and a long command look the same to the agent.
//
// The question of a settings page's Test is drawn in the settings window, so settings.html loads project-access-ask.js.
//
// ctx: hosts, exec, consent, record(sessionId, kind, label, detail), isForeignNetworkFile(path), pickFolder(window), windowOf(sender), log.
// Electron-free, db-free, names no backend.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isInside, isAtOrInside, realPathish } = require('./path-containment');
const { failureOf } = require('./ssh-exec');

const ANSWER_MS = 45000;
const RUN_MS = 10 * 60 * 1000;
const MAX_JOBS = 3; // running at once in one session
const KEEP_JOBS = 20;
const MAX_COMMAND = 8000;
const KEY_CHECK_MS = 10 * 60 * 1000; // a host's key is asked about ahead of a run once in this time; ssh itself checks it on every one
const TITLE = 'SSH hosts';

const NO_HOST = 'There is no such SSH host for this project. sshHosts lists the ones there are.';

/** A sentence for the model. */
class SshError extends Error {}

// What the user is asked to allow must read as what will run: a character that is not seen, or that turns the reading direction, is spelled out.
const HIDDEN = /(?![\n ])[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const visible = (s) => s.replace(HIDDEN, (c) => { const n = c.codePointAt(0).toString(16); return n.length > 4 ? `\\u{${n}}` : `\\u${n.padStart(4, '0')}`; });
/** The same, with a word ahead when the box has to be scrolled to read all of it. */
function shownWhole(s) {
  const text = visible(s);
  const lines = text.split('\n').length;
  return lines > 8 || text.length > 500 ? `(${lines} ${lines === 1 ? 'line' : 'lines'}, ${text.length} characters. Scroll to read all of it.)\n${text}` : text;
}

const ASKED = { once: 'allowed once', allowed: 'allowed', always: 'always allowed', deny: 'denied', 'no-answer': 'not answered' };

function createSshService(ctx) {
  const { hosts, exec } = ctx;
  const log = ctx.log || { info() {}, warn() {} };
  const answerMs = ctx.answerMs || ANSWER_MS;

  const checked = new Map(); // the way to a host -> when its key was last found to be the known one
  const wayOf = (chain) => JSON.stringify(chain.map((h) => [h.id, h.kind, h.alias, h.address, h.port, h.user, h.key]));

  /** The host and the jump hosts on the way to it. */
  function chainOf(host) {
    const chain = [host];
    while (chain.at(-1).jump && chain.length < 10) {
      const next = hosts.byId(chain.at(-1).jump);
      if (!next || next.kind !== 'own') throw new SshError(`The jump host of "${host.name}" is not in the list any more.`);
      chain.push(next);
    }
    return chain;
  }

  function forSession({ tag, projectPath, sessionId, getWindow }) {
    const consent = ctx.consent.forSession({ getWindow, tag: `ssh ${tag}` });
    const jobs = new Map();
    let released = false;

    async function question(j, host, q) {
      j.asking = true;
      const r = await consent.ask({ title: TITLE, ...q });
      j.asking = false;
      if (ASKED[r.answer] && !r.seen) {
        r.seen = true;
        const scope = r.answer === 'always' ? ` (${r.scope === 'global' ? 'all projects' : 'this project'})` : '';
        ctx.record(sessionId(), 'ssh-permission', `SSH asked: ${ASKED[r.answer]}${scope}`, host.name);
      }
      if (r.ok) return;
      if (r.answer === 'no-answer') throw new SshError('The user did not answer. Nothing was done.');
      if (r.answer === 'no-window') throw new SshError('No window is open in which the user could be asked. Nothing was done.');
      if (r.answer === 'deny' || r.answer === 'denied-earlier') throw new SshError(q.every ? 'The user did not allow this.' : `The user did not allow "${host.name}" for this session. Do not ask for it again.`);
      throw new SshError('Nothing was done.');
    }

    /** The host itself: may this project use it, and for one that asks each time, may this happen. */
    async function permission(j, chain, what, shown) {
      const [host] = chain;
      if (host.askEvery) {
        await question(j, host, { every: true, subject: crypto.randomUUID(), message: `Let this session's agent ${what} on ${host.name}${host.production ? ' (production)' : ''}?\n\n${shownWhole(shown)}` });
        return;
      }
      const isAllowed = () => { const now = hosts.byId(host.id); return !!now && hosts.isAllowed(now, projectPath); };
      if (isAllowed()) return;
      const always = (scope, label, where) => ({ scope, label, write: () => hosts.setAllowed({ projectPath: where, id: host.id }) });
      await question(j, host, {
        subject: wayOf(chain), // an answer is about where the host leads now
        message: `Let this session's agent use the SSH host ${host.name}?`,
        detail: 'It can then run any command there and copy files, without asking again. What the host answers goes to the agent.',
        always: [always('project', 'Always allow in this project', projectPath), ...(host.projects === 'all' ? [always('global', 'Always allow everywhere', null)] : [])],
        recheck: isAllowed,
      });
    }

    /** Every host on the way is known by its key, from the far jump host to the target. */
    async function trusted(j, chain) {
      const onRun = (run) => { j.run = run; if (released) run.end('session'); };
      if (Date.now() - (checked.get(wayOf(chain)) || -Infinity) < KEY_CHECK_MS) return;
      for (let i = chain.length - 1; i >= 0; i--) {
        const part = chain.slice(i);
        const [host] = part;
        const name = i ? `The jump host of ${chain[0].name}` : host.name; // the agent may not know a jump host by name
        const known = await exec.checkKey(part, onRun);
        if (known.ok) continue;
        if (known.failure.kind !== 'unknown') throw new SshError(`${name}: ${known.failure.text}`);
        const key = await exec.hostKey(part, onRun);
        if (key.failure) throw new SshError(`${name}: ${key.failure.text}`);
        j.run = null;
        await question(j, host, {
          every: true, okLabel: 'Trust this key', subject: crypto.randomUUID(),
          message: `The host ${host.name} is not known yet. Is this its key?\n\n${key.type}\n${key.fingerprint}`,
          detail: '\n\nCompare it with what the host\'s owner tells you. A later change of the key is always refused.',
        });
        exec.remember(key.line);
      }
      checked.set(wayOf(chain), Date.now());
    }

    function hostNamed(name) {
      const host = hosts.find(projectPath, name);
      if (!host) throw new SshError(NO_HOST);
      return host;
    }

    /** A local file the agent may copy: in the project or a folder the user added, and never the user's keys. -> its real path, which is also the one handed to `scp`. */
    function localFile(given, writing) {
      const p = typeof given === 'string' ? given.trim() : '';
      if (!p || /[\0\r\n]/.test(p)) throw new SshError('The local path is missing.');
      const named = path.resolve(projectPath, p);
      if (ctx.isForeignNetworkFile(named)) throw new SshError('That local path is on a network drive no project is on.');
      // Windows opens `.git::$INDEX_ALLOCATION` as `.git`; after the drive a colon is never part of an ordinary name.
      // It also drops a dot or a space at the end of a name, so `a.txt.` would replace `a.txt` unasked.
      if (process.platform === 'win32' && (named.slice(2).includes(':') || named.split('\\').some((part) => /[. ]$/.test(part)))) throw new SshError('That local path is no ordinary file.');
      let stat = null;
      try { stat = fs.lstatSync(named); } catch { /* it is not there */ }
      const full = realPathish(named);
      if (ctx.isForeignNetworkFile(full)) throw new SshError('That local path is on a network drive no project is on.');
      const places = [projectPath, ...hosts.folders(projectPath)];
      if (!places.some((place) => isInside(full, place))) throw new SshError('That local path is outside the project. The user can add a folder in the project\'s settings, under SSH hosts.');
      if (isAtOrInside(full, exec.userSsh)) throw new SshError('Files of the user\'s SSH folder are never copied.');
      if (isAtOrInside(full, exec.appData) && !isInside(projectPath, exec.appData)) throw new SshError('Switchboard\'s own files are never copied.');
      if (!writing) {
        if (!stat) throw new SshError('That local file does not exist.');
        if (!fs.statSync(full).isFile()) throw new SshError('Only single files can be copied.');
        return full;
      }
      if (full.split(/[\\/]/).some((part) => part.toLowerCase().replace(/[. ]+$/, '') === '.git')) throw new SshError('Nothing is written into .git.');
      if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw new SshError('That local path is no ordinary file.');
      if (!fs.existsSync(path.dirname(full))) throw new SshError('The local folder does not exist.');
      return { full, exists: !!stat };
    }

    function remoteFile(given) {
      const p = typeof given === 'string' ? given.trim() : '';
      if (!p || /[\0\r\n]/.test(p) || p.length > 4096) throw new SshError('The remote path is missing.');
      return p;
    }

    function failed(host, r) {
      if (r.failed) return `${host.name}: ssh could not be started.`;
      if (r.ended === 'time') return `${host.name}: ended after ${RUN_MS / 60000} minutes. What was started may still run on the host.`;
      if (r.ended) return `${host.name}: ended. What was started may still run on the host.`;
      return null;
    }

    /** Start a job and wait for it as long as a call may take. `work(job)` answers the text for the agent. */
    async function job(host, label, work) {
      if (released) throw new SshError('The session has ended.');
      if ([...jobs.values()].filter((j) => !j.answer).length >= MAX_JOBS) throw new SshError(`At most ${MAX_JOBS} SSH calls run at once in a session. Wait for one with sshResult.`);
      const j = { id: `s-${crypto.randomBytes(4).toString('hex')}`, host: host.name, asking: false, running: false, run: null, answer: null };
      jobs.set(j.id, j);
      for (const old of [...jobs.values()].filter((x) => x.answer).slice(0, -KEEP_JOBS)) jobs.delete(old.id);
      const note = (result) => { try { ctx.record(sessionId(), 'ssh-run', `SSH ${host.name}: ${label}, ${result}`, ''); } catch { /* the record is no reason to fail */ } };
      j.done = (async () => {
        try {
          const { text, result } = await work(j);
          j.answer = { ok: true, text };
          note(result);
        } catch (err) {
          if (!(err instanceof SshError)) log.warn(`[ssh] ${label} failed: ${err && err.name} ${(err && err.code) || ''}`);
          j.answer = { ok: false, text: err instanceof SshError ? err.message : 'That did not work.' };
          if (j.running) note('failed');
        }
        j.run = null;
      })();
      return answerOf(j, answerMs);
    }

    async function answerOf(j, ms) {
      let timer;
      await Promise.race([j.done, new Promise((r) => { timer = setTimeout(r, ms); })]);
      clearTimeout(timer);
      if (j.answer) return j.answer;
      const so = j.running && j.run ? j.run.peek().out.slice(-2000) : '';
      return { ok: true, pending: j.id, text: `${j.asking ? 'Waiting for the user to answer a question.' : j.running ? `Still running on ${j.host}.` : `Connecting to ${j.host}.`} Ask with sshResult and the id ${j.id}.${so ? `\n\nSo far:\n${so}` : ''}` };
    }

    async function begin(j, host, what, shown) {
      const chain = chainOf(host);
      await permission(j, chain, what, shown);
      await trusted(j, chain);
      if (released) throw new SshError('The session has ended.');
      j.running = true;
      return chain;
    }

    async function follow(j, run) {
      if (!run) throw new SshError('No ssh program was found.');
      j.run = run;
      const r = await run.done;
      if (released) throw new SshError('The session has ended.');
      return r;
    }

    /** What ssh itself failed with. The next call looks at the hosts' keys again: a jump host that refused can have hidden an unknown one. */
    function sshFailure(chain, text) {
      const f = failureOf(text);
      if (f) checked.delete(wayOf(chain));
      return f ? `${chain[0].name}: ${f.text}` : null;
    }

    return {
      hosts: () => hosts.forProject(projectPath).map((h) => ({ name: h.name, production: h.production, asksEveryTime: h.askEvery, allowed: !h.askEvery && hosts.isAllowed(h, projectPath) })),

      async run(name, command) {
        const host = hostNamed(name);
        if (typeof command !== 'string' || !command.trim()) throw new SshError('The command is missing.');
        if (command.length > MAX_COMMAND || command.includes('\0')) throw new SshError(`A command has at most ${MAX_COMMAND} characters. Upload a script instead.`);
        return job(host, 'command', async (j) => {
          const chain = await begin(j, host, 'run this', command);
          const r = await follow(j, exec.ssh(chain, command, { maxMs: RUN_MS }));
          // 255 is also what a command may answer; it was ssh only when ssh had something to say.
          const bad = failed(host, r) || (r.code === 255 && r.own && (sshFailure(chain, `${r.own}\n${r.err}`) || `${host.name}: the connection failed.`));
          if (bad) throw new SshError([bad, r.out && `Output so far:\n${r.out}`].filter(Boolean).join('\n\n'));
          return { result: `exit ${r.code}`, text: [`Exit code: ${r.code}`, r.out && `Output:\n${r.out}`, r.err && `Error output:\n${r.err}`].filter(Boolean).join('\n\n') };
        });
      },

      async copy(direction, name, local, remote, overwrite) {
        const host = hostNamed(name);
        const there = remoteFile(remote);
        const up = direction === 'up';
        const check = () => {
          if (up) return localFile(local, false);
          const to = localFile(local, true);
          if (to.exists && !overwrite) throw new SshError('That local file exists. Say overwrite to replace it.');
          return to.full;
        };
        check();
        return job(host, up ? 'upload' : 'download', async (j) => {
          const shown = up ? `${local}\nto ${there}` : `${there}\nto ${local}`;
          const chain = await begin(j, host, up ? 'upload this file' : 'download this file', shown);
          const here = check(); // again: the question can have taken a while
          const r = await follow(j, exec.copy(chain, direction, here, there, { maxMs: RUN_MS }));
          const bad = failed(host, r);
          if (bad) throw new SshError(bad);
          if (r.code !== 0) {
            if (/(unknown|illegal|invalid) option -- '?s/i.test(r.err)) throw new SshError('The scp of this computer is too old. Copying needs OpenSSH 8.7 or newer.');
            // Only scp's own lines: the ones of ssh name the address.
            const own = r.err.split(/\r?\n/).map((l) => /^(?:.*[\\/])?scp(?:\.exe)?: (.*)$/i.exec(l)).filter(Boolean).map((m) => m[1]).join(' ').slice(0, 500);
            throw new SshError(sshFailure(chain, `${r.own}\n${r.err}`) || `${host.name}: the file was not copied. ${own}`.trim());
          }
          return { result: 'done', text: up ? `Uploaded to ${there} on ${host.name}.` : `Downloaded to ${local}.` };
        });
      },

      async result(id, seconds) {
        const j = jobs.get(String(id || ''));
        if (!j) throw new SshError('There is no such SSH call in this session.');
        return answerOf(j, Math.min(Math.max(Number(seconds) || 0, 0) * 1000, answerMs));
      },

      release() {
        if (released) return;
        released = true;
        consent.release();
        for (const j of jobs.values()) if (j.run) j.run.end('session');
      },
    };
  }

  /** The settings page's Test: the same way in as an agent's, asked for in that window. */
  async function test(raw, window) {
    const { host, error } = require('./ssh-hosts').checkHost(raw);
    if (error) return { ok: false, error };
    const consent = ctx.consent.forSession({ getWindow: () => window, tag: 'ssh test' });
    try {
      const chain = chainOf(host);
      for (let i = chain.length - 1; i >= 0; i--) {
        const part = chain.slice(i);
        const known = await exec.checkKey(part);
        if (known.ok) continue;
        if (known.failure.kind !== 'unknown') return { ok: false, error: known.failure.text };
        const key = await exec.hostKey(part);
        if (key.failure) return { ok: false, error: key.failure.text };
        const r = await consent.ask({ every: true, okLabel: 'Trust this key', subject: crypto.randomUUID(), title: TITLE, message: `The host ${part[0].name} is not known yet. Is this its key?\n\n${key.type}\n${key.fingerprint}` });
        if (!r.ok) return { ok: false, error: 'The key was not confirmed.' };
        exec.remember(key.line);
      }
      const run = exec.ssh(chain, 'exit 0', { maxMs: 60000 });
      const r = run && await run.done;
      if (!r) return { ok: false, error: 'No ssh program was found.' };
      if (r.ended === 'time') return { ok: false, error: 'The host did not answer in time. The password manager may be waiting for you.' };
      if (r.code === 255) return { ok: false, error: (failureOf(`${r.own}\n${r.err}`) || {}).text || `The connection failed. ${r.own.split(/\r?\n/).pop()}`.trim() };
      return { ok: true };
    } catch (err) { return { ok: false, error: err instanceof SshError ? err.message : 'The connection failed.' }; } finally { consent.release(); }
  }

  function registerIpc(ipc) {
    const project = (a) => (a && typeof a.projectPath === 'string' && a.projectPath ? a.projectPath : null);
    ipc.handle('ssh-hosts-get', (_e, a) => {
      const p = project(a);
      return { ok: true, hosts: hosts.list().map((h) => ({ ...h, here: !p || hosts.forProject(p).some((x) => x.id === h.id), allowed: p ? hosts.isAllowed(h, p) : hosts.isAllowedEverywhere(h), everywhere: hosts.isAllowedEverywhere(h) })), folders: p ? hosts.folders(p) : [], program: p ? undefined : { ...exec.settings(), found: exec.program('ssh') || '' } };
    });
    ipc.handle('ssh-host-save', (_e, host) => hosts.save(host));
    ipc.handle('ssh-host-remove', (_e, id) => hosts.remove(id));
    ipc.handle('ssh-host-allow', (_e, a) => hosts.setAllowed({ projectPath: project(a), id: a && a.id, on: a && a.on }));
    ipc.handle('ssh-host-test', (e, host) => test(host, ctx.windowOf(e.sender)));
    ipc.handle('ssh-agent-keys', () => exec.agentKeys());
    ipc.handle('ssh-config-names', () => exec.configNames());
    ipc.handle('ssh-program-set', (_e, a) => hosts.setProgram(a));
    ipc.handle('ssh-folder-add', async (e, a) => {
      const folder = await ctx.pickFolder(ctx.windowOf(e.sender));
      return folder ? hosts.setFolder({ projectPath: project(a), folder, on: true }) : { ok: true, canceled: true };
    });
    ipc.handle('ssh-folder-remove', (_e, a) => hosts.setFolder({ projectPath: project(a), folder: a && a.folder, on: false }));
  }

  return { forSession, registerIpc };
}

module.exports = { createSshService, SshError, visible };
