'use strict';
// Running the installed `ssh` and `scp` (#954, spec 53): which program, with what config, and how a run ends. Knows no session and
// asks nobody. What it rests on was measured (spec 53, "Measured").
//
// AN OWN HOST gets a config file written for the one run, with a block per host on the way: options on the command line do not reach the
// connection to a jump host. The user's ~/.ssh/config is not read for it, because identity files of two configs add up and the
// server would be offered more than the picked key.
// A CONFIG HOST runs over the user's own config; the options that matter are given on the command line, where they win. What that config
// says about a jump host stays its own.
//
// Nothing can ask: BatchMode, no terminal, no standard input. The working directory is never the project (a program in it could be found
// before the real one).
//
// ctx: dataDir, settings() -> { sshPath, sshAgent }, home, env(), platform, spawn, log. Electron-free, db-free.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONNECT_SECONDS = 15;
const KEEP_HEAD = 20000;
const KEEP_TAIL = 20000;
const TARGET = 'sb-host';

/** The first and the last part of a stream, and how much there was. */
function createKeeper() {
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let total = 0;
  return {
    push(chunk) {
      total += chunk.length;
      const room = KEEP_HEAD - head.length;
      if (room > 0) { head = Buffer.concat([head, chunk.subarray(0, room)]); chunk = chunk.subarray(room); }
      if (chunk.length) { tail = Buffer.concat([tail, chunk]); if (tail.length > KEEP_TAIL) tail = tail.subarray(tail.length - KEEP_TAIL); }
    },
    text() {
      const left = total - head.length - tail.length;
      return head.toString('utf8') + (left > 0 ? `\n[cut: ${left} bytes]\n` : '') + tail.toString('utf8');
    },
    cut: () => total > head.length + tail.length,
  };
}

// Written straight to the error output when a connection drops during a command: `-E` does not catch it (measured).
const CUT = /^(?:Connection to (\S+) closed by remote host\.|Read from remote host (\S+):.*)$/m;

/** What `ssh` itself says when it fails, as a sentence. `null` = not one we know. Its own text names the address, so it never goes to an agent. */
function failureOf(stderr) {
  const s = String(stderr || '');
  if (/REVOKED HOST KEY|marked as revoked/i.test(s)) return { kind: 'changed', text: 'The key of this host is marked as revoked, so the connection was refused.' };
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(s)) return { kind: 'changed', text: 'The host answered with another key than the known one. Somebody may be in between, so the connection was refused.' };
  if (CUT.test(s)) return { kind: 'cut', text: 'The connection ended while the command was running.' };
  if (/host key is known for|Host key verification failed/i.test(s)) return { kind: 'unknown', text: 'The key of this host is not confirmed.' };
  if (/Permission denied \(|Permission denied, please|Too many authentication failures|Bad permissions|agent refused operation|sign_and_send_pubkey/i.test(s)) return { kind: 'denied', text: 'The host did not accept the key. The password manager may be locked, or the key may not be set up on the host.' };
  if (/Could not resolve hostname/i.test(s)) return { kind: 'offline', text: 'The address of the host was not found.' };
  if (/timed out|Connection refused|No route to host|Network is unreachable|Connection reset|closed by remote host|kex_exchange_identification/i.test(s)) return { kind: 'offline', text: 'The host could not be reached.' };
  return null;
}

function createSshExec(ctx) {
  const log = ctx.log || { debug() {}, warn() {} };
  const win = ctx.platform === 'win32';
  const dir = path.join(ctx.dataDir, 'ssh');
  const known = path.join(dir, 'known_hosts');
  const userSsh = path.join(ctx.home, '.ssh');

  /** The program. On Windows the system's own comes first: the one of Git cannot reach a password manager's agent (measured). */
  function program(name) {
    const set = String(ctx.settings().sshPath || '').trim();
    const file = win ? `${name}.exe` : name;
    if (set && path.isAbsolute(set)) return path.join(path.dirname(set), file);
    const places = win
      ? [path.join(ctx.env().SystemRoot || ctx.env().windir || 'C:\\Windows', 'System32', 'OpenSSH')]
      : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/bin'];
    for (const p of [...places, ...String(ctx.env().PATH || ctx.env().Path || '').split(path.delimiter).filter((x) => path.isAbsolute(x) && !/^[\\/]{2}/.test(x))]) {
      const full = path.join(p, file);
      try { if (fs.statSync(full).isFile()) return full; } catch { /* the next place */ }
    }
    return null;
  }

  function environment() {
    const env = { ...ctx.env() };
    delete env.SSH_ASKPASS;
    delete env.SSH_ASKPASS_REQUIRE;
    // Started from a Git shell, the variable names a socket the system's ssh cannot open; without it ssh uses the pipe.
    if (win && env.SSH_AUTH_SOCK && !/^[\\/]{2}\.[\\/]pipe[\\/]/i.test(env.SSH_AUTH_SOCK)) delete env.SSH_AUTH_SOCK;
    const agent = String(ctx.settings().sshAgent || '').trim();
    if (agent) env.SSH_AUTH_SOCK = agent;
    return env;
  }

  // A path in a config value: quoted, forward slashes, and `%` doubled because ssh expands tokens.
  const quoted = (p) => `"${p.replace(/\\/g, '/').replace(/%/g, '%%')}"`;
  const ensureDir = () => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  function common({ strict = 'yes', knownFiles = [known, path.join(userSsh, 'known_hosts')] }) {
    return [
      ['BatchMode', 'yes'], ['StrictHostKeyChecking', strict], ['UserKnownHostsFile', knownFiles.map(quoted).join(' ')], ['HashKnownHosts', 'no'],
      ['UpdateHostKeys', 'no'], ['ConnectTimeout', String(CONNECT_SECONDS)], ['ServerAliveInterval', '15'], ['ServerAliveCountMax', '4'], ['LogLevel', 'ERROR'],
      ['ForwardAgent', 'no'], ['ForwardX11', 'no'], ['ClearAllForwardings', 'yes'], ['PermitLocalCommand', 'no'], ['ControlMaster', 'no'], ['ControlPath', 'none'],
      ['RequestTTY', 'no'], ['RemoteCommand', 'none'],
    ];
  }

  /**
   * The arguments that lead to a host, up to and without its name, and the file to remove afterwards.
   * `chain`: the host, then its jump host, and so on. `probe`: only ask for the host's key, sign in nowhere at the end.
   */
  function route(chain, { strict, knownFiles, probe = false } = {}) {
    const [host] = chain;
    const options = common({ strict, knownFiles });
    ensureDir();
    // What ssh says itself goes to a file (`-E`), so it is told apart from what the command writes to its error output.
    const ownLog = path.join(dir, `run-${crypto.randomBytes(6).toString('hex')}.log`);
    const temp = [ownLog];
    const dispose = () => { for (const f of temp) { try { fs.unlinkSync(f); } catch { /* gone, or never written */ } } };
    if (host.kind === 'config') {
      const file = path.join(userSsh, 'config');
      const args = ['-F', file];
      for (const [k, v] of [...options, ...(probe ? [['PreferredAuthentications', 'none']] : [])]) args.push('-o', `${k}=${v}`);
      return { args, name: host.alias, ownLog, dispose };
    }
    const lines = [];
    const file = path.join(dir, `run-${crypto.randomBytes(6).toString('hex')}.conf`);
    chain.forEach((h, i) => {
      let identity = h.key.path;
      if (h.key.type === 'agent') {
        identity = path.join(dir, `${h.id}-${crypto.randomBytes(4).toString('hex')}.pub`);
        fs.writeFileSync(identity, `${h.key.publicKey}\n`, { mode: 0o600 });
        temp.push(identity);
      }
      lines.push(`Host ${i ? `sb-jump${i}` : TARGET}`, `  HostName ${h.address.replace(/%/g, '%%')}`, `  Port ${h.port}`, `  User ${h.user}`, `  IdentityFile ${quoted(identity)}`, '  IdentitiesOnly yes');
      // Written out instead of `ProxyJump`: that puts the config's path into a command unquoted, so a space in it breaks it (measured).
      lines.push(i + 1 < chain.length ? `  ProxyCommand ${quoted(program('ssh') || 'ssh')} -F ${quoted(file)} -E ${quoted(ownLog)} -W [%h]:%p sb-jump${i + 1}` : '  ProxyCommand none');
      if (probe && i === 0) lines.push('  PreferredAuthentications none');
      else lines.push('  PreferredAuthentications publickey');
    });
    lines.push('Host *', ...options.map(([k, v]) => `  ${k} ${v}`));
    fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    temp.push(file);
    return { args: ['-F', file], name: TARGET, ownLog, dispose };
  }

  /** Start a program and collect what it says. `end()` ends it with everything it started: `scp` leaves its `ssh` behind otherwise. */
  function start(file, args, { maxMs, ownLog, address, onEnd } = {}) {
    ensureDir();
    const out = createKeeper();
    const err = createKeeper();
    const run = { done: null, result: null, end: null };
    let why = '';
    const child = ctx.spawn(file, args, { cwd: dir, env: environment(), windowsHide: true, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    run.end = (reason) => {
      if (run.result || why) return;
      why = reason || 'stopped';
      try {
        if (win) ctx.spawn(path.join(ctx.env().SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
        else process.kill(-child.pid, 'SIGKILL');
      } catch { try { child.kill(); } catch { /* gone */ } }
    };
    const timer = maxMs ? setTimeout(() => run.end('time'), maxMs) : null;
    if (timer && timer.unref) timer.unref();
    run.peek = () => ({ out: out.text(), err: err.text(), cut: out.cut() || err.cut() });
    run.done = new Promise((resolve) => {
      const settle = (code, failed) => {
        if (run.result) return;
        if (timer) clearTimeout(timer);
        let own = '';
        if (ownLog) { try { own = fs.readFileSync(ownLog, 'utf8').slice(0, KEEP_HEAD).trim(); } catch { /* ssh had nothing to say */ } }
        const said = run.peek();
        if (code === 0xFFFFFFFF) code = 255; // how the ssh of Windows ends when a connection drops
        // A command may run an ssh of its own, so the line counts only when it names this host, where that is known.
        const cut = code === 255 && CUT.exec(said.err.replace(/\r/g, ''));
        if (cut && (!address || (cut[1] || cut[2]).toLowerCase() === address.toLowerCase())) {
          own = `${own}\n${cut[0]}`.trim();
          said.err = said.err.replace(/\r/g, '').replace(cut[0], '').trim();
        }
        run.result = { code, failed: failed || '', ended: why, own, ...said };
        if (onEnd) onEnd(run.result);
        resolve(run.result);
      };
      child.on('error', (e) => { log.warn(`[ssh] could not start: ${e && e.code}`); settle(null, 'start'); });
      child.on('close', (code) => settle(code));
    });
    return run;
  }

  function ssh(chain, command, { maxMs, ...options } = {}) {
    const file = program('ssh');
    if (!file) return null;
    const r = route(chain, options);
    return start(file, [...r.args, '-E', r.ownLog, '--', r.name, ...(command === undefined ? [] : [command])], { maxMs, ownLog: r.ownLog, address: chain[0].address, onEnd: r.dispose });
  }

  const said = (r) => `${r.own}\n${r.err}`;

  // `scp` reads a remote name to download as a pattern.
  const literal = (p) => p.replace(/[\\*?[\]]/g, '\\$&');

  /** `direction`: 'up' (local file to remote) or 'down'. */
  function copy(chain, direction, local, remote, { maxMs } = {}) {
    const file = program('scp');
    const via = program('ssh');
    if (!file || !via) return null;
    const r = route(chain, {});
    const there = `${r.name}:${direction === 'down' ? literal(remote) : remote}`;
    const here = win ? local.replace(/\\/g, '/') : local;
    // `-s`: always the SFTP protocol. The old one, the default before OpenSSH 9, runs the remote path through the host's shell.
    return start(file, ['-s', '-S', via, ...r.args, '-q', '--', ...(direction === 'up' ? [here, there] : [there, here])], { maxMs, ownLog: r.ownLog, onEnd: r.dispose });
  }

  /** The key a host shows, asked for without signing in there. -> { line, fingerprint } | { failure } */
  async function hostKey(chain, onRun = () => {}) {
    ensureDir();
    const seen = path.join(dir, `seen-${crypto.randomBytes(6).toString('hex')}`);
    try {
      const run = ssh(chain, undefined, { probe: true, strict: 'accept-new', knownFiles: [seen, known, path.join(userSsh, 'known_hosts')], maxMs: (CONNECT_SECONDS + 10) * 1000 });
      if (!run) return { failure: { kind: 'missing', text: 'No ssh program was found.' } };
      onRun(run);
      const r = await run.done;
      let line = '';
      try { line = fs.readFileSync(seen, 'utf8').split(/\r?\n/).filter(Boolean).pop() || ''; } catch { /* nothing was shown */ }
      if (!line) return { failure: failureOf(said(r)) || { kind: 'offline', text: 'The host could not be reached.' } };
      const blob = Buffer.from(line.split(' ')[2] || '', 'base64');
      return { line, type: line.split(' ')[1], fingerprint: `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}` };
    } finally { try { fs.unlinkSync(seen); } catch { /* never written */ } }
  }

  /** Remember a key the user confirmed. Appended: the file is the app's own, and ssh only reads it. */
  function remember(line) {
    ensureDir();
    fs.appendFileSync(known, `${line}\n`, { mode: 0o600 });
  }

  /** Is the key of the host the known one? Signs in nowhere. -> { ok } | { failure } */
  async function checkKey(chain, onRun = () => {}) {
    const run = ssh(chain, undefined, { probe: true, maxMs: (CONNECT_SECONDS + 10) * 1000 });
    if (!run) return { failure: { kind: 'missing', text: 'No ssh program was found. Install OpenSSH or name it in the settings.' } };
    onRun(run);
    const r = await run.done;
    const f = failureOf(said(r));
    if (f && f.kind === 'denied') return { ok: true }; // it came as far as the sign-in
    if (f) return { failure: f };
    return r.code === 0 ? { ok: true } : { failure: { kind: 'offline', text: 'The host could not be reached.' } };
  }

  /** The keys the SSH agent holds. -> { ok, keys: [{ publicKey, comment }] } | { ok: false, error } */
  async function agentKeys() {
    const file = program('ssh-add');
    if (!file) return { ok: false, error: 'No ssh-add program was found.' };
    const r = await start(file, ['-L'], { maxMs: 20000 }).done;
    if (r.code === 1) return { ok: true, keys: [] };
    if (r.code !== 0) return { ok: false, error: r.ended === 'time' ? 'The SSH agent did not answer. The password manager may be waiting for you.' : 'No SSH agent answers. Switch it on in your password manager.' };
    const keys = r.out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2 && /^[A-Za-z0-9+/=]+$/.test(p[1]))
      .map((p) => ({ publicKey: `${p[0]} ${p[1]}`, comment: p.slice(2).join(' ') }));
    return { ok: true, keys };
  }

  /** The names in the user's config that stand for one host. Its own file only: one of an included file has to be typed. */
  function configNames() {
    let s = '';
    try { s = fs.readFileSync(path.join(userSsh, 'config'), 'utf8').slice(0, 512 * 1024); } catch { return []; }
    const names = [];
    for (const l of s.split(/\r?\n/)) {
      const m = /^\s*Host(?:\s*=\s*|\s+)(.+)$/i.exec(l);
      if (m) for (const n of m[1].split(/\s+/)) if (/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(n) && !names.includes(n)) names.push(n);
    }
    return names.slice(0, 500);
  }

  /** Files a run left behind when the app was killed. Old ones only: another instance may be running right now. */
  function sweep() {
    try { for (const f of fs.readdirSync(dir)) if (/^(run-[0-9a-f]+\.(conf|log)|seen-[0-9a-f]+|(h-[0-9a-f]+)?-[0-9a-f]+\.pub)$/.test(f) && Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 3600000) fs.unlinkSync(path.join(dir, f)); } catch { /* no folder yet */ }
  }

  return { ssh, copy, hostKey, remember, checkKey, agentKeys, configNames, sweep, program, userSsh, appData: ctx.dataDir, settings: () => { const { sshPath = '', sshAgent = '' } = ctx.settings(); return { sshPath, sshAgent }; } };
}

module.exports = { createSshExec, createKeeper, failureOf };
